import type { GazetteerFeature } from './direct/gazetteer'
import { distanceKm, type Heightfield, mercToLonLat } from './geo'
import type { AreaMeta, LabelVisibility, Landmark, LandmarkKind, Overlay } from './types'

// ---- selection metadata & unified URL hash codec -------------------------

export interface ParsedAreaHash {
  lat: number
  lon: number
  radius: number
  size: number
  name: string | null
  primaryKind: LandmarkKind | null
  hasExplicitKind: boolean
}

/**
 * Resolve a primary landmark kind from explicit metadata, falling back to the
 * legacy isPeak / named-area heuristic only when primaryKind is omitted.
 */
export function resolvePrimaryKind(opts: {
  primaryKind?: LandmarkKind | null
  isPeak?: boolean
  name: string | null
}): LandmarkKind | null {
  if (opts.primaryKind === 'summit' || opts.primaryKind === 'pass') return opts.primaryKind
  if (opts.primaryKind === null) return null
  if (opts.isPeak === false) return null
  if (opts.isPeak === true || opts.name != null) return 'summit'
  return null
}

/** Map GNIS / Photon search result types onto primary landmark kinds. */
export function searchTypeToPrimaryKind(type: string): LandmarkKind | null {
  const t = type.trim().toLowerCase()
  if (t === 'summit' || t === 'peak' || t === 'volcano') return 'summit'
  if (t === 'gap' || t === 'mountain_pass' || t === 'saddle') return 'pass'
  return null
}

/** Serialize an area selection into the URL hash fragment (without leading #). */
export function encodeAreaHash(opts: {
  lat: number
  lon: number
  radius: number
  size: number
  name: string | null
  primaryKind: LandmarkKind | null
}): string {
  const kind = opts.primaryKind ?? 'none'
  const base = `lat=${opts.lat.toFixed(5)}&lon=${opts.lon.toFixed(5)}&r=${opts.radius}&s=${opts.size}&kind=${kind}`
  return opts.name ? `${base}&name=${encodeURIComponent(opts.name)}` : base
}

/** Parse a URL hash fragment (with or without leading #). */
export function parseAreaHash(hash: string): ParsedAreaHash | null {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash
  const p = new URLSearchParams(raw)
  const lat = parseFloat(p.get('lat') ?? '')
  const lon = parseFloat(p.get('lon') ?? '')
  if (!isFinite(lat) || !isFinite(lon)) return null
  const radius = parseFloat(p.get('r') ?? '') || 4
  const size = parseInt(p.get('s') ?? '', 10) || 1024
  const name = p.get('name')
  const rawKind = p.get('kind')
  const hasExplicitKind = rawKind === 'summit' || rawKind === 'pass' || rawKind === 'none'
  const primaryKind: LandmarkKind | null =
    rawKind === 'summit'
      ? 'summit'
      : rawKind === 'pass'
        ? 'pass'
        : rawKind === 'none'
          ? null
          : name != null
            ? 'summit'
            : null
  return { lat, lon, radius, size, name, primaryKind, hasExplicitKind }
}

// ---- geographic bounds & clipped track proximity -------------------------

export function boundsOfArea(meta: AreaMeta): {
  minLat: number
  maxLat: number
  minLon: number
  maxLon: number
} {
  const [xmin, ymin, xmax, ymax] = meta.bbox3857
  const [minLon, minLat] = mercToLonLat(xmin, ymin)
  const [maxLon, maxLat] = mercToLonLat(xmax, ymax)
  return { minLat, maxLat, minLon, maxLon }
}

export interface ClippedEdge {
  ax: number
  az: number
  bx: number
  bz: number
  minX: number
  maxX: number
  minZ: number
  maxZ: number
}

/**
 * Liang-Barsky clip of a 2D segment against the square [-half, half]^2.
 * Returns null if the segment lies completely outside the square.
 */
export function clipSegmentToSquare(
  ax: number,
  az: number,
  bx: number,
  bz: number,
  half: number,
): [number, number, number, number] | null {
  const dx = bx - ax
  const dz = bz - az
  let t0 = 0
  let t1 = 1

  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) < 1e-12) return q >= 0
    const r = q / p
    if (p < 0) {
      if (r > t1) return false
      if (r > t0) t0 = r
    } else {
      if (r < t0) return false
      if (r < t1) t1 = r
    }
    return true
  }

  if (
    !clip(-dx, ax + half) ||
    !clip(dx, half - ax) ||
    !clip(-dz, az + half) ||
    !clip(dz, half - az)
  ) {
    return null
  }
  return [ax + dx * t0, az + dz * t0, ax + dx * t1, az + dz * t1]
}

/**
 * Project every edge of visible tracks into scene space and clip to the tile
 * square. Sparse edges crossing the tile with both endpoints outside survive;
 * breaks between separate segments and tracks are preserved.
 */
export function collectClippedTrackEdges(
  hf: Heightfield,
  overlays: readonly Overlay[],
): ClippedEdge[] {
  const edges: ClippedEdge[] = []
  const half = hf.half
  for (const ov of overlays) {
    if (ov.kind !== 'track' || !ov.visible) continue
    for (const seg of ov.segments) {
      if (seg.length < 2) continue
      let prev = hf.sceneFromLonLatUnclamped(seg[0][0], seg[0][1])
      for (let i = 1; i < seg.length; i++) {
        const cur = hf.sceneFromLonLatUnclamped(seg[i][0], seg[i][1])
        const clipped = clipSegmentToSquare(prev[0], prev[1], cur[0], cur[1], half)
        if (clipped) {
          const [ax, az, bx, bz] = clipped
          edges.push({
            ax,
            az,
            bx,
            bz,
            minX: ax < bx ? ax : bx,
            maxX: ax > bx ? ax : bx,
            minZ: az < bz ? az : bz,
            maxZ: az > bz ? az : bz,
          })
        }
        prev = cur
      }
    }
  }
  return edges
}

const MAX_TRACK_BOOST_M = 1500

export function minTrackDistanceM(
  px: number,
  pz: number,
  edges: readonly ClippedEdge[],
  maxRange = MAX_TRACK_BOOST_M,
): number {
  let best2 = maxRange * maxRange
  let hit = false
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i]
    if (
      px < e.minX - maxRange ||
      px > e.maxX + maxRange ||
      pz < e.minZ - maxRange ||
      pz > e.maxZ + maxRange
    ) {
      continue
    }
    const dx = e.bx - e.ax
    const dz = e.bz - e.az
    const len2 = dx * dx + dz * dz
    let t = 0
    if (len2 > 1e-12) {
      t = ((px - e.ax) * dx + (pz - e.az) * dz) / len2
      if (t < 0) t = 0
      else if (t > 1) t = 1
    }
    const cx = e.ax + dx * t - px
    const cz = e.az + dz * t - pz
    const d2 = cx * cx + cz * cz
    if (d2 <= best2) {
      best2 = d2
      hit = true
    }
  }
  return hit ? Math.sqrt(best2) : Infinity
}

export function trackProximityBoost(dTrackM: number): number {
  if (dTrackM <= 150) return 10_000
  if (dTrackM <= 600) return 8_000 - ((dTrackM - 150) / 450) * 6_000
  if (dTrackM <= 1500) return 2_000 - ((dTrackM - 600) / 900) * 1_500
  return 0
}

// ---- GNIS filtering, deduplication & topographic priority ----------------

const EXCLUDED_NAME = /\((not official|historical)\)/i
const PLURAL_COLLECTIVE =
  /\b(Peaks|Bells|Mountains|Knobs|Needles|Sisters|Brothers|Patriarchs|Domes|Spires|Crags|Buttes|Hills|Points)\b/i

function normName(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

function landmarkId(kind: LandmarkKind, name: string, lat: number, lon: number): string {
  return `${kind}:${name.toLowerCase()}:${lat.toFixed(5)}:${lon.toFixed(5)}`
}

interface ResolvedCandidate {
  name: string
  kind: LandmarkKind
  lon: number
  lat: number
  x: number
  z: number
  elev: number
  primary: boolean
}

function compareDedupePref(a: ResolvedCandidate, b: ResolvedCandidate): number {
  if (a.kind === 'summit') {
    const aPl = PLURAL_COLLECTIVE.test(a.name) ? 1 : 0
    const bPl = PLURAL_COLLECTIVE.test(b.name) ? 1 : 0
    if (aPl !== bPl) return aPl - bPl
  }
  if (a.name.length !== b.name.length) return a.name.length - b.name.length
  return a.name.localeCompare(b.name)
}

function dedupeCandidates(
  candidates: ResolvedCandidate[],
  radiusM: number,
): ResolvedCandidate[] {
  const r2 = radiusM * radiusM
  const ordered = [...candidates].sort(compareDedupePref)
  const kept: ResolvedCandidate[] = []
  for (const cand of ordered) {
    let dup = false
    for (let i = 0; i < kept.length; i++) {
      const dx = cand.x - kept[i].x
      const dz = cand.z - kept[i].z
      if (dx * dx + dz * dz < r2) {
        dup = true
        break
      }
    }
    if (!dup) kept.push(cand)
  }
  return kept
}

// Precomputed 16 unit azimuths for summit local dominance sampling
const RING_DIRS: readonly [number, number][] = Array.from({ length: 16 }, (_, i) => {
  const a = (i / 16) * Math.PI * 2
  return [Math.cos(a), Math.sin(a)]
})
const RING_RADII_M = [250, 600, 1200] as const

function summitTopoScore(hf: Heightfield, x: number, z: number, elev: number, relElev: number): number {
  const half = hf.half
  let valid = 0
  let lower = 0
  let dropSum = 0
  for (let ri = 0; ri < RING_RADII_M.length; ri++) {
    const r = RING_RADII_M[ri]
    for (let di = 0; di < RING_DIRS.length; di++) {
      const sx = x + RING_DIRS[di][0] * r
      const sz = z + RING_DIRS[di][1] * r
      if (sx < -half || sx > half || sz < -half || sz > half) continue
      const sample = hf.heightAt(sx, sz)
      valid++
      if (sample < elev) {
        lower++
        dropSum += elev - sample
      }
    }
  }
  const dominance = valid > 0 ? lower / valid : 0.5
  const dropAvg = valid > 0 ? dropSum / valid : 0
  return relElev * 400 + dominance * 350 + Math.min(dropAvg, 500) * 0.5
}

export interface ResolveLandmarksOpts {
  primary?: { name: string; kind: LandmarkKind; lon: number; lat: number } | null
  overlays: readonly Overlay[]
}

/**
 * Resolve GNIS summits and passes (plus any explicit primary selection) onto
 * the loaded Heightfield, removing noise/collectives/duplicates and ranking by
 * primary status, track proximity, and local topographic prominence.
 */
export function resolveLandmarks(
  hf: Heightfield,
  features: readonly GazetteerFeature[],
  opts: ResolveLandmarksOpts,
): Landmark[] {
  const half = hf.half
  const edgePad = Math.min(80, hf.meta.ground_size_m * 0.01)

  // Step A: explicit primary landmark (never dropped for edge proximity)
  let primaryCand: ResolvedCandidate | null = null
  if (opts.primary && opts.primary.name.trim()) {
    const sc = hf.sceneFromLonLat(opts.primary.lon, opts.primary.lat)
    if (sc) {
      if (opts.primary.kind === 'summit') {
        const s = hf.summitFrom(opts.primary.lon, opts.primary.lat, 300)
        primaryCand = {
          name: opts.primary.name.trim(),
          kind: 'summit',
          lon: s.lon,
          lat: s.lat,
          x: s.x,
          z: s.z,
          elev: s.elev,
          primary: true,
        }
      } else {
        primaryCand = {
          name: opts.primary.name.trim(),
          kind: 'pass',
          lon: opts.primary.lon,
          lat: opts.primary.lat,
          x: sc[0],
          z: sc[1],
          elev: hf.heightAt(sc[0], sc[1]),
          primary: true,
        }
      }
    }
  }

  // Step B: filter and snap GNIS candidates
  const rawSummits: ResolvedCandidate[] = []
  const rawPasses: ResolvedCandidate[] = []
  for (let i = 0; i < features.length; i++) {
    const f = features[i]
    const name = f.name.trim()
    if (!name || EXCLUDED_NAME.test(name)) continue
    const sc = hf.sceneFromLonLat(f.lon, f.lat)
    if (!sc) continue
    if (Math.abs(sc[0]) > half - edgePad || Math.abs(sc[1]) > half - edgePad) continue

    if (f.cls === 'Summit') {
      const s = hf.summitFrom(f.lon, f.lat, 250)
      if (s.hitEdge) continue
      rawSummits.push({
        name,
        kind: 'summit',
        lon: s.lon,
        lat: s.lat,
        x: s.x,
        z: s.z,
        elev: s.elev,
        primary: false,
      })
    } else if (f.cls === 'Gap') {
      rawPasses.push({
        name,
        kind: 'pass',
        lon: f.lon,
        lat: f.lat,
        x: sc[0],
        z: sc[1],
        elev: hf.heightAt(sc[0], sc[1]),
        primary: false,
      })
    }
  }

  // Step C: remove primary overlaps (150 m) and collapse nearby duplicates/collectives
  const dropNearPrimary = (list: ResolvedCandidate[], kind: LandmarkKind): ResolvedCandidate[] => {
    if (!primaryCand || primaryCand.kind !== kind) return list
    const r2 = 150 * 150
    return list.filter((c) => {
      const dx = c.x - primaryCand!.x
      const dz = c.z - primaryCand!.z
      return dx * dx + dz * dz >= r2
    })
  }

  const dedupedSummits = dedupeCandidates(dropNearPrimary(rawSummits, 'summit'), 120)
  const dedupedPasses = dedupeCandidates(dropNearPrimary(rawPasses, 'pass'), 100)

  // Step D: suppress non-primary GNIS features duplicated by visible GPX waypoint notes
  const visibleNotes: { x: number; z: number; norm: string }[] = []
  for (const ov of opts.overlays) {
    if (ov.kind !== 'note' || !ov.visible) continue
    const sc = hf.sceneFromLonLat(ov.lon, ov.lat)
    if (!sc) continue
    const norm = normName(ov.name)
    if (norm.length >= 3) visibleNotes.push({ x: sc[0], z: sc[1], norm })
  }

  const isSuppressedByNote = (c: ResolvedCandidate): boolean => {
    if (visibleNotes.length === 0) return false
    const cNorm = normName(c.name)
    if (cNorm.length < 3) return false
    const r2 = 150 * 150
    for (let i = 0; i < visibleNotes.length; i++) {
      const n = visibleNotes[i]
      const dx = c.x - n.x
      const dz = c.z - n.z
      if (dx * dx + dz * dz > r2) continue
      if (n.norm === cNorm || n.norm.includes(cNorm) || cNorm.includes(n.norm)) return true
    }
    return false
  }

  const secondary = [...dedupedSummits, ...dedupedPasses].filter((c) => !isSuppressedByNote(c))

  // Step E: compute priority scores (track proximity + DEM prominence)
  const edges = collectClippedTrackEdges(hf, opts.overlays)
  const elevSpan = Math.max(hf.meta.max_elev - hf.meta.min_elev, 1)
  const out: Landmark[] = []

  if (primaryCand) {
    out.push({
      id: landmarkId(primaryCand.kind, primaryCand.name, primaryCand.lat, primaryCand.lon),
      name: primaryCand.name,
      kind: primaryCand.kind,
      lon: primaryCand.lon,
      lat: primaryCand.lat,
      elev: primaryCand.elev,
      primary: true,
      priority: 1_000_000,
    })
  }

  for (const c of secondary) {
    const relElev = Math.min(1, Math.max(0, (c.elev - hf.meta.min_elev) / elevSpan))
    const topo =
      c.kind === 'summit'
        ? summitTopoScore(hf, c.x, c.z, c.elev, relElev)
        : 350 + relElev * 300
    const boost = edges.length > 0 ? trackProximityBoost(minTrackDistanceM(c.x, c.z, edges)) : 0
    out.push({
      id: landmarkId(c.kind, c.name, c.lat, c.lon),
      name: c.name,
      kind: c.kind,
      lon: c.lon,
      lat: c.lat,
      elev: c.elev,
      priority: topo + boost,
    })
  }

  out.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id))
  return out
}

// ---- shared GPS reference selector ---------------------------------------

export interface GpsRefTarget {
  lon: number
  lat: number
  name: string
}

/**
 * Choose the GPS distance/bearing reference target independently of camera
 * pose, occlusion, or label collisions:
 *   1. Explicit primary landmark, if its feature class is enabled.
 *   2. Nearest landmark among enabled classes by horizontal geographic distance,
 *      breaking ties by higher priority then stable ID.
 *   3. Area center fallback when no eligible landmark exists.
 */
export function selectGpsRefTarget(
  landmarks: readonly Landmark[],
  labels: LabelVisibility,
  pos: { lon: number; lat: number },
  areaCenter: { lon: number; lat: number } | null,
): GpsRefTarget | null {
  const enabled = (lm: Landmark): boolean =>
    lm.kind === 'summit' ? labels.peaks : labels.passes

  const primary = landmarks.find((lm) => lm.primary && enabled(lm))
  if (primary) {
    return { lon: primary.lon, lat: primary.lat, name: primary.name }
  }

  let best: Landmark | null = null
  let bestDist = Infinity
  for (let i = 0; i < landmarks.length; i++) {
    const lm = landmarks[i]
    if (!enabled(lm)) continue
    const d = distanceKm(pos.lon, pos.lat, lm.lon, lm.lat)
    if (
      !best ||
      d < bestDist - 1e-9 ||
      (Math.abs(d - bestDist) <= 1e-9 &&
        (lm.priority > best.priority ||
          (lm.priority === best.priority && lm.id.localeCompare(best.id) < 0)))
    ) {
      best = lm
      bestDist = d
    }
  }
  if (best) {
    return { lon: best.lon, lat: best.lat, name: best.name }
  }
  if (areaCenter) {
    return { lon: areaCenter.lon, lat: areaCenter.lat, name: 'area center' }
  }
  return null
}
