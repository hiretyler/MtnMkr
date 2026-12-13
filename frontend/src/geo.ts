import * as THREE from 'three'
import type { AreaMeta, Overlay } from './types'

const R = 6378137

export function lonLatToMerc(lon: number, lat: number): [number, number] {
  const x = (lon * Math.PI) / 180 * R
  const y = R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 180 / 2))
  return [x, y]
}

export function mercToLonLat(x: number, y: number): [number, number] {
  const lon = (x / R) * (180 / Math.PI)
  const lat = ((2 * Math.atan(Math.exp(y / R)) - Math.PI / 2) * 180) / Math.PI
  return [lon, lat]
}

/**
 * The loaded DEM plus the mapping between geography and scene space.
 *
 * Scene space: x = east (true meters), y = up (meters, before exaggeration),
 * z = south. Origin is the area center at elevation 0. Heightmap row 0 is
 * the north edge.
 */
export class Heightfield {
  readonly half: number
  private cachedHigh: { x: number; z: number; lon: number; lat: number; elev: number } | null =
    null

  constructor(
    readonly meta: AreaMeta,
    readonly data: Float32Array,
  ) {
    this.half = meta.ground_size_m / 2
  }

  private pointAt(i: number): { x: number; z: number; lon: number; lat: number; elev: number } {
    const { width: W, height: H } = this.meta
    const r = Math.floor(i / W)
    const c = i % W
    const x = -this.half + (c / (W - 1)) * 2 * this.half
    const z = -this.half + (r / (H - 1)) * 2 * this.half
    const [lon, lat] = this.lonLatFromScene(x, z)
    return { x, z, lon, lat, elev: this.data[i] }
  }

  /** The DEM's highest sample - the high point of the whole modeled area. */
  highPoint(): { x: number; z: number; lon: number; lat: number; elev: number } {
    if (!this.cachedHigh) {
      let best = 0
      for (let i = 1; i < this.data.length; i++) {
        if (this.data[i] > this.data[best]) best = i
      }
      this.cachedHigh = this.pointAt(best)
    }
    return this.cachedHigh
  }

  /**
   * The summit of the peak at (lon, lat): greedy hill-climb until no
   * higher cell exists within a 2-cell neighborhood. Unlike a fixed
   * search window, this cannot jump to a taller neighbor - reaching one
   * would require descending through the connecting saddle first (The
   * Prow sits 151 m from Kit Carson Peak; a window search marked Kit
   * Carson). The 2-cell look-ahead steps over micro-bumps in lidar
   * grids without crossing real notches. Optional maxDistM bounds total
   * horizontal travel from the start coordinates so an imprecise flank
   * point cannot walk onto a different peak. Falls back to the area-wide
   * high point if the coordinates are outside the area.
   */
  summitFrom(
    lon: number,
    lat: number,
    maxDistM = Infinity,
  ): { x: number; z: number; lon: number; lat: number; elev: number; hitEdge: boolean } {
    const sc = this.sceneFromLonLat(lon, lat)
    if (!sc) return { ...this.highPoint(), hitEdge: true }
    const { width: W, height: H } = this.meta
    const [startX, startZ] = sc
    const span = 2 * this.half
    const maxDist2 = isFinite(maxDistM) ? maxDistM * maxDistM : Infinity
    let gx = Math.round(((startX + this.half) / span) * (W - 1))
    let gy = Math.round(((startZ + this.half) / span) * (H - 1))
    let cur = gy * W + gx
    for (let iter = 0; iter < 5000; iter++) {
      let best = cur
      for (let dy = -2; dy <= 2; dy++) {
        const r = gy + dy
        if (r < 0 || r >= H) continue
        const nz = -this.half + (r / (H - 1)) * span
        for (let dx = -2; dx <= 2; dx++) {
          const c = gx + dx
          if (c < 0 || c >= W) continue
          const i = r * W + c
          if (this.data[i] <= this.data[best]) continue
          if (maxDist2 < Infinity) {
            const nx = -this.half + (c / (W - 1)) * span
            const ddx = nx - startX
            const ddz = nz - startZ
            if (ddx * ddx + ddz * ddz > maxDist2) continue
          }
          best = i
        }
      }
      if (best === cur) break
      cur = best
      gy = Math.floor(cur / W)
      gx = cur % W
    }
    const hitEdge = gx <= 1 || gx >= W - 2 || gy <= 1 || gy >= H - 2
    return { ...this.pointAt(cur), hitEdge }
  }

  /** Project lon/lat into scene XZ without rejecting coordinates outside the tile. */
  sceneFromLonLatUnclamped(lon: number, lat: number): [number, number] {
    const [mx, my] = lonLatToMerc(lon, lat)
    const [xmin, ymin, xmax, ymax] = this.meta.bbox3857
    const tx = (mx - xmin) / (xmax - xmin)
    const ty = (ymax - my) / (ymax - ymin)
    return [-this.half + tx * 2 * this.half, -this.half + ty * 2 * this.half]
  }

  sceneFromLonLat(lon: number, lat: number): [number, number] | null {
    const [mx, my] = lonLatToMerc(lon, lat)
    const [xmin, ymin, xmax, ymax] = this.meta.bbox3857
    const tx = (mx - xmin) / (xmax - xmin)
    const ty = (ymax - my) / (ymax - ymin)
    if (tx < 0 || tx > 1 || ty < 0 || ty > 1) return null
    return [-this.half + tx * 2 * this.half, -this.half + ty * 2 * this.half]
  }

  lonLatFromScene(x: number, z: number): [number, number] {
    const [xmin, ymin, xmax, ymax] = this.meta.bbox3857
    const tx = (x + this.half) / (2 * this.half)
    const ty = (z + this.half) / (2 * this.half)
    return mercToLonLat(xmin + tx * (xmax - xmin), ymax - ty * (ymax - ymin))
  }

  /** Bilinear elevation sample at scene coordinates (meters). */
  heightAt(x: number, z: number): number {
    const { width: W, height: H } = this.meta
    const gx = THREE.MathUtils.clamp(((x + this.half) / (2 * this.half)) * (W - 1), 0, W - 1)
    const gy = THREE.MathUtils.clamp(((z + this.half) / (2 * this.half)) * (H - 1), 0, H - 1)
    const x0 = Math.floor(gx)
    const y0 = Math.floor(gy)
    const x1 = Math.min(x0 + 1, W - 1)
    const y1 = Math.min(y0 + 1, H - 1)
    const fx = gx - x0
    const fy = gy - y0
    const d = this.data
    const h00 = d[y0 * W + x0]
    const h10 = d[y0 * W + x1]
    const h01 = d[y1 * W + x0]
    const h11 = d[y1 * W + x1]
    return (
      h00 * (1 - fx) * (1 - fy) +
      h10 * fx * (1 - fy) +
      h01 * (1 - fx) * fy +
      h11 * fx * fy
    )
  }

  /**
   * Raymarch the heightfield. Scene y for elevation h is (h - base) * exag.
   * Returns the hit point in scene space or null. Much faster than mesh
   * raycasting at 2M triangles.
   */
  raycast(ray: THREE.Ray, exag: number, base = 0): THREE.Vector3 | null {
    const o = ray.origin
    const dir = ray.direction
    const half = this.half

    // Slab test against the horizontal extents
    let tMin = 0
    let tMax = Infinity
    for (const [oc, dc] of [
      [o.x, dir.x],
      [o.z, dir.z],
    ] as const) {
      if (Math.abs(dc) < 1e-12) {
        if (oc < -half || oc > half) return null
      } else {
        let t0 = (-half - oc) / dc
        let t1 = (half - oc) / dc
        if (t0 > t1) [t0, t1] = [t1, t0]
        tMin = Math.max(tMin, t0)
        tMax = Math.min(tMax, t1)
        if (tMin > tMax) return null
      }
    }

    const maxY = (this.meta.max_elev - base) * exag
    // Skip ahead to where the ray first drops below the terrain ceiling
    if (o.y + dir.y * tMin > maxY) {
      if (dir.y >= 0) return null
      tMin = Math.max(tMin, (maxY - o.y) / dir.y)
    }

    // A near-vertical ray defeats the horizontal slab test - tMax comes out
    // astronomical, or Infinity when both horizontal components are ~0 - and
    // an upward one never intersects, so the march must be capped to the
    // longest path that can actually cross the box or it spins forever.
    tMax = Math.min(
      tMax,
      tMin + 8 * half + (this.meta.max_elev - this.meta.min_elev) * Math.max(exag, 1),
    )

    const step = Math.max(this.meta.resolution_m, (2 * half) / 2000)
    const p = new THREE.Vector3()
    let tPrev = tMin
    let prevAbove = true
    const yOf = (x: number, z: number) => (this.heightAt(x, z) - base) * exag
    for (let t = tMin; t <= tMax; t += step) {
      p.copy(o).addScaledVector(dir, t)
      if (p.y <= yOf(p.x, p.z)) {
        if (prevAbove) {
          // Bisect between tPrev and t
          let lo = tPrev
          let hi = t
          for (let i = 0; i < 16; i++) {
            const mid = (lo + hi) / 2
            p.copy(o).addScaledVector(dir, mid)
            if (p.y <= yOf(p.x, p.z)) hi = mid
            else lo = mid
          }
          p.copy(o).addScaledVector(dir, hi)
        }
        p.y = yOf(p.x, p.z)
        return p.clone()
      }
      tPrev = t
      prevAbove = true
    }
    return null
  }

  /**
   * Allocation-free visibility check from camera (ox, oy, oz) to target
   * (tx, ty, tz) in scene space, where terrain y is (h - base) * exag.
   * Returns true if terrain intercepts the segment before reaching the
   * target minus a small step-coupled endpoint tolerance.
   */
  isOccluded(
    ox: number,
    oy: number,
    oz: number,
    tx: number,
    ty: number,
    tz: number,
    exag: number,
    base = 0,
  ): boolean {
    const dx = tx - ox
    const dy = ty - oy
    const dz = tz - oz
    const dist = Math.hypot(dx, dy, dz)
    if (dist < 1e-3) return false

    const ux = dx / dist
    const uy = dy / dist
    const uz = dz / dist
    const half = this.half

    let tMin = 0
    let tMax = dist

    if (Math.abs(ux) < 1e-12) {
      if (ox < -half || ox > half) return false
    } else {
      let t0 = (-half - ox) / ux
      let t1 = (half - ox) / ux
      if (t0 > t1) {
        const tmp = t0
        t0 = t1
        t1 = tmp
      }
      if (t0 > tMin) tMin = t0
      if (t1 < tMax) tMax = t1
      if (tMin > tMax) return false
    }

    if (Math.abs(uz) < 1e-12) {
      if (oz < -half || oz > half) return false
    } else {
      let t0 = (-half - oz) / uz
      let t1 = (half - oz) / uz
      if (t0 > t1) {
        const tmp = t0
        t0 = t1
        t1 = tmp
      }
      if (t0 > tMin) tMin = t0
      if (t1 < tMax) tMax = t1
      if (tMin > tMax) return false
    }

    const maxY = (this.meta.max_elev - base) * exag
    if (oy + uy * tMin > maxY) {
      if (uy >= 0) return false
      const tDrop = (maxY - oy) / uy
      if (tDrop > tMin) tMin = tDrop
    }

    const step = Math.max(this.meta.resolution_m, (2 * half) / 2000)
    const tol = Math.min(dist * 0.05, Math.max(step * 1.5, this.meta.resolution_m * 1.5))
    const tEnd = Math.min(tMax, dist - tol)
    if (tMin > tEnd) return false

    let tPrev = tMin
    let t = tMin
    for (;;) {
      const px = ox + ux * t
      const py = oy + uy * t
      const pz = oz + uz * t
      if (py <= (this.heightAt(px, pz) - base) * exag) {
        if (t === tMin) return true
        let lo = tPrev
        let hi = t
        for (let i = 0; i < 8; i++) {
          const mid = (lo + hi) * 0.5
          const mx = ox + ux * mid
          const my = oy + uy * mid
          const mz = oz + uz * mid
          if (my <= (this.heightAt(mx, mz) - base) * exag) hi = mid
          else lo = mid
        }
        return hi < dist - tol
      }
      if (t >= tEnd) break
      tPrev = t
      t += step
      if (t > tEnd) t = tEnd
    }
    return false
  }
}

/**
 * Build the terrain mesh geometry for a heightfield: an indexed grid over
 * ±half with heights baked into y as (h - min_elev) * exag and UVs mapping
 * row 0 to the top of the draped texture.
 */
export function buildTerrainGeometry(hf: Heightfield, exag: number): THREE.BufferGeometry {
  const { width: W, height: H, min_elev } = hf.meta
  const half = hf.half
  const pos = new Float32Array(W * H * 3)
  const uv = new Float32Array(W * H * 2)
  for (let r = 0; r < H; r++) {
    const z = -half + (r / (H - 1)) * 2 * half
    for (let c = 0; c < W; c++) {
      const i = r * W + c
      pos[i * 3] = -half + (c / (W - 1)) * 2 * half
      pos[i * 3 + 1] = (hf.data[i] - min_elev) * exag
      pos[i * 3 + 2] = z
      uv[i * 2] = c / (W - 1)
      uv[i * 2 + 1] = 1 - r / (H - 1)
    }
  }
  const index = new Uint32Array((W - 1) * (H - 1) * 6)
  let k = 0
  for (let r = 0; r < H - 1; r++) {
    for (let c = 0; c < W - 1; c++) {
      const a = r * W + c
      const b = a + 1
      const d = a + W
      const e = d + 1
      index[k++] = a
      index[k++] = d
      index[k++] = b
      index[k++] = b
      index[k++] = d
      index[k++] = e
    }
  }
  const geom = new THREE.BufferGeometry()
  geom.setAttribute('position', new THREE.BufferAttribute(pos, 3))
  geom.setAttribute('uv', new THREE.BufferAttribute(uv, 2))
  geom.setIndex(new THREE.BufferAttribute(index, 1))
  geom.computeVertexNormals()
  return geom
}

/**
 * Lambertian hillshade of the heightfield as a single-channel texture, lit
 * from the given sun position (compass azimuth in degrees, 0 = sun in the
 * north; altitude in degrees above the horizon). Defaults to the
 * cartographic northwest-sun convention. Computed from true (unexaggerated)
 * elevations: like the hillshade printed on a map it encodes the real
 * terrain, so it deliberately does not track the exaggeration slider - the
 * scene lighting already conveys exaggerated relief, and recomputing a
 * full-grid pass on every slider tick would buy nothing.
 * Rows are flipped so texture v matches the terrain UVs (v = 1 at north).
 */
export function buildHillshadeTexture(
  hf: Heightfield,
  azimuthDeg = 315,
  altitudeDeg = 45,
): THREE.DataTexture {
  const { width: W, height: H } = hf.meta
  const d = hf.data
  const dx = hf.meta.ground_size_m / (W - 1)
  const dy = hf.meta.ground_size_m / (H - 1)
  // Sun direction in (east, north, up)
  const az = (azimuthDeg * Math.PI) / 180
  const alt = (altitudeDeg * Math.PI) / 180
  const lx = Math.sin(az) * Math.cos(alt)
  const ly = Math.cos(az) * Math.cos(alt)
  const lz = Math.sin(alt)
  const out = new Uint8Array(W * H)
  for (let r = 0; r < H; r++) {
    const rN = Math.max(r - 1, 0)
    const rS = Math.min(r + 1, H - 1)
    const row = r * W
    const outRow = (H - 1 - r) * W
    for (let c = 0; c < W; c++) {
      const cW = Math.max(c - 1, 0)
      const cE = Math.min(c + 1, W - 1)
      const dzde = (d[row + cE] - d[row + cW]) / ((cE - cW) * dx)
      // Row index grows southward, so the northern neighbor is the lower row
      const dzdn = (d[rN * W + c] - d[rS * W + c]) / ((rS - rN) * dy)
      // Surface normal is (-dzde, -dzdn, 1) before normalization
      const nl = (-dzde * lx - dzdn * ly + lz) / Math.sqrt(dzde * dzde + dzdn * dzdn + 1)
      out[outRow + c] = nl > 0 ? Math.round(nl * 255) : 0
    }
  }
  const tex = new THREE.DataTexture(out, W, H, THREE.RedFormat, THREE.UnsignedByteType)
  tex.minFilter = THREE.LinearMipmapLinearFilter
  tex.magFilter = THREE.LinearFilter
  tex.generateMipmaps = true
  // Single-byte rows are not 4-byte aligned at every width
  tex.unpackAlignment = 1
  tex.needsUpdate = true
  return tex
}

/**
 * Project a lon/lat segment into scene space, splitting where it leaves
 * the area and subdividing long spans so lines drape onto the terrain.
 */
export function projectTrackSegment(
  hf: Heightfield,
  seg: [number, number, number | null][],
  maxSeg: number,
): [number, number][][] {
  const runs: [number, number][][] = []
  let current: [number, number][] = []
  let prev: [number, number] | null = null
  for (const [lon, lat] of seg) {
    const sc = hf.sceneFromLonLat(lon, lat)
    if (!sc) {
      if (current.length > 1) runs.push(current)
      current = []
      prev = null
      continue
    }
    if (prev) {
      const dx = sc[0] - prev[0]
      const dz = sc[1] - prev[1]
      const dist = Math.hypot(dx, dz)
      const n = Math.floor(dist / maxSeg)
      for (let i = 1; i <= n; i++) {
        current.push([prev[0] + (dx * i) / (n + 1), prev[1] + (dz * i) / (n + 1)])
      }
    }
    current.push(sc)
    prev = sc
  }
  if (current.length > 1) runs.push(current)
  return runs
}

export function formatDMS(lat: number, lon: number): string {
  const f = (v: number, pos: string, neg: string) => {
    const hemi = v >= 0 ? pos : neg
    const a = Math.abs(v)
    const d = Math.floor(a)
    const m = Math.floor((a - d) * 60)
    const s = Math.round(((a - d) * 60 - m) * 60)
    return `${d}°${String(m).padStart(2, '0')}'${String(s).padStart(2, '0')}" ${hemi}`
  }
  return `${f(lat, 'N', 'S')}  ${f(lon, 'E', 'W')}`
}

/**
 * Parse a coordinate pair the way people actually paste them.
 *
 * Phones and map apps all disagree on format, and someone standing on a
 * ridge reading numbers off a compass app should not have to convert
 * anything. Accepts decimal ("40.2548, -105.6162"), degrees-minutes-seconds
 * ("40°15'17\"N 105°36'58\"W"), and degrees-decimal-minutes ("40°15.28'N
 * 105 36.97 W"), with or without symbols, hemisphere letters on either
 * side, and comma or whitespace separators.
 *
 * Returns null rather than guessing when the input is ambiguous or out of
 * range. Latitude is clamped to +-90 by validation, not by silently wrapping.
 */
export function parseLatLon(input: string): { lat: number; lon: number } | null {
  // Normalise the punctuation zoo: typographic quotes, prime marks, the
  // masculine ordinal that some keyboards produce instead of a degree sign.
  const s = input
    .trim()
    .toUpperCase()
    .replace(/[º°˚]/g, '°')
    .replace(/[′’`´]/g, "'")
    .replace(/[″”“]/g, '"')
    .replace(/\s+/g, ' ')

  // One component: optional sign, degrees, optional minutes, optional
  // seconds, optional hemisphere letter (which may also lead).
  const COMP =
    "([NSEW])?\\s*([+-]?\\d+(?:\\.\\d+)?)\\s*(?:°|D)?\\s*" +
    "(?:(\\d+(?:\\.\\d+)?)\\s*(?:'|M)?\\s*" +
    "(?:(\\d+(?:\\.\\d+)?)\\s*(?:\"|S)?)?)?\\s*([NSEW])?"
  const m = s.match(new RegExp(`^${COMP}\\s*[, ]\\s*${COMP}$`))
  if (!m) return null

  const comp = (
    pre: string | undefined,
    deg: string,
    min: string | undefined,
    sec: string | undefined,
    post: string | undefined,
  ): { val: number; hemi: string | null } | null => {
    const hemi = post || pre || null
    if (pre && post) return null // "N40N" is not a thing
    const d = parseFloat(deg)
    if (!isFinite(d)) return null
    // A signed value with a hemisphere letter is contradictory input
    if (hemi && /^[+-]/.test(deg)) return null
    let val = Math.abs(d) + (min ? parseFloat(min) / 60 : 0) + (sec ? parseFloat(sec) / 3600 : 0)
    if (min !== undefined && parseFloat(min) >= 60) return null
    if (sec !== undefined && parseFloat(sec) >= 60) return null
    if (deg.startsWith('-')) val = -val
    return { val, hemi }
  }

  const a = comp(m[1], m[2], m[3], m[4], m[5])
  const b = comp(m[6], m[7], m[8], m[9], m[10])
  if (!a || !b) return null

  const apply = (c: { val: number; hemi: string | null }): number =>
    c.hemi === 'S' || c.hemi === 'W' ? -Math.abs(c.val) : c.val

  let lat: number
  let lon: number
  const axis = (hemi: string | null) => {
    if (!hemi) return null
    return hemi === 'E' || hemi === 'W' ? 'lon' : 'lat'
  }
  const aAxis = axis(a.hemi)
  const bAxis = axis(b.hemi)
  if (aAxis && aAxis === bAxis) return null
  if (aAxis === 'lon' || bAxis === 'lat') {
    // Written lon-first ("105W 40N"); rare, but unambiguous when labelled
    lon = apply(a)
    lat = apply(b)
  } else {
    lat = apply(a)
    lon = apply(b)
  }

  if (!isFinite(lat) || !isFinite(lon)) return null
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null
  return { lat, lon }
}

/** Great-circle distance in km between two lon/lat points. */
export function distanceKm(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const dLat = ((lat2 - lat1) * Math.PI) / 180
  const dLon = ((lon2 - lon1) * Math.PI) / 180
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2
  return (2 * R * Math.asin(Math.sqrt(a))) / 1000
}

/** Initial true bearing in degrees (0 = north) from point 1 to point 2. */
export function bearingDeg(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const p1 = (lat1 * Math.PI) / 180
  const p2 = (lat2 * Math.PI) / 180
  const dl = ((lon2 - lon1) * Math.PI) / 180
  const y = Math.sin(dl) * Math.cos(p2)
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl)
  return (((Math.atan2(y, x) * 180) / Math.PI) + 360) % 360
}

const COMPASS_POINTS = [
  'N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
  'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW',
]

/** Bearing as a 16-point compass label ("NNE"). */
export function compassPoint(deg: number): string {
  return COMPASS_POINTS[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16]
}

export interface TrackStats {
  km: number
  points: number
  gainM: number | null
  lossM: number | null
  minElev: number | null
  maxElev: number | null
}

/**
 * Route statistics for a track. Elevation per point prefers the recorded
 * GPX/KML value and falls back to the sampler (DEM lookup); gain and loss
 * accumulate through a 5 m hysteresis deadband so GPS elevation noise does
 * not inflate the totals the way a raw sum of positive deltas would.
 */
export function trackStats(
  segments: [number, number, number | null][][],
  sample: (lon: number, lat: number) => number | null,
): TrackStats {
  const DEADBAND = 5
  let points = 0
  let gain = 0
  let loss = 0
  let minElev = Infinity
  let maxElev = -Infinity
  let sampled = false
  for (const seg of segments) {
    points += seg.length
    let anchor: number | null = null
    for (const [lon, lat, ele] of seg) {
      const e = ele ?? sample(lon, lat)
      if (e == null) continue
      sampled = true
      if (e < minElev) minElev = e
      if (e > maxElev) maxElev = e
      if (anchor === null) {
        anchor = e
        continue
      }
      const d = e - anchor
      if (d >= DEADBAND) {
        gain += d
        anchor = e
      } else if (d <= -DEADBAND) {
        loss -= d
        anchor = e
      }
    }
  }
  return {
    km: trackLengthKm(segments),
    points,
    gainM: sampled ? gain : null,
    lossM: sampled ? loss : null,
    minElev: sampled ? minElev : null,
    maxElev: sampled ? maxElev : null,
  }
}

export function trackLengthKm(segments: [number, number, number | null][][]): number {
  let total = 0
  for (const seg of segments) {
    for (let i = 1; i < seg.length; i++) {
      const [lon1, lat1] = seg[i - 1]
      const [lon2, lat2] = seg[i]
      const dLat = ((lat2 - lat1) * Math.PI) / 180
      const dLon = ((lon2 - lon1) * Math.PI) / 180
      const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos((lat1 * Math.PI) / 180) *
          Math.cos((lat2 * Math.PI) / 180) *
          Math.sin(dLon / 2) ** 2
      total += 2 * R * Math.asin(Math.sqrt(a))
    }
  }
  return total / 1000
}

export interface TrackFrame {
  lat: number
  lon: number
  radiusKm: number
  spanEWKm: number
  spanNSKm: number
  clipped: boolean
  crossesAntimeridian: boolean
}

function collectOverlayCoords(overlays: Overlay[]): [number, number][] {
  const pts: [number, number][] = []
  for (const ov of overlays) {
    if (ov.kind !== 'track') continue
    for (const seg of ov.segments) {
      for (const [lon, lat] of seg) {
        if (isFinite(lon) && isFinite(lat)) pts.push([lon, lat])
      }
    }
  }
  if (pts.length > 0) return pts
  for (const ov of overlays) {
    if (ov.kind === 'track') continue
    if (ov.lon != null && ov.lat != null && isFinite(ov.lon) && isFinite(ov.lat)) {
      pts.push([ov.lon, ov.lat])
    }
  }
  return pts
}

/**
 * Compute a centered square terrain frame around the given overlays (tracks
 * preferred, falling back to placed waypoints). Pads by 25% (minimum 0.5 km),
 * snaps upward to 0.5 km slider steps, and flags clipping if the route itself
 * exceeds maxRadiusKm.
 */
export function frameOverlays(
  overlays: Overlay[],
  maxRadiusKm = 15,
  minRadiusKm = 1.5,
): TrackFrame | null {
  const pts = collectOverlayCoords(overlays)
  if (pts.length === 0) return null
  let minLat = Infinity
  let maxLat = -Infinity
  let minLon = Infinity
  let maxLon = -Infinity
  let minWrappedLon = Infinity
  let maxWrappedLon = -Infinity
  for (const [lon, lat] of pts) {
    if (lat < minLat) minLat = lat
    if (lat > maxLat) maxLat = lat
    if (lon < minLon) minLon = lon
    if (lon > maxLon) maxLon = lon
    const wrapped = lon < 0 ? lon + 360 : lon
    minWrappedLon = Math.min(minWrappedLon, wrapped)
    maxWrappedLon = Math.max(maxWrappedLon, wrapped)
  }
  const lat = (minLat + maxLat) / 2
  const spanLon = maxLon - minLon
  const wrappedSpan = maxWrappedLon - minWrappedLon
  const crossesAntimeridian = spanLon > 180 && wrappedSpan < spanLon
  const midLon = crossesAntimeridian
    ? (minWrappedLon + maxWrappedLon) / 2
    : (minLon + maxLon) / 2
  const lon = midLon > 180 ? midLon - 360 : midLon
  const cosLat = Math.max(Math.cos((lat * Math.PI) / 180), 0.01)
  const spanNSKm = (((maxLat - minLat) * Math.PI) / 180) * (R / 1000)
  const spanEWKm = (((crossesAntimeridian ? wrappedSpan : spanLon) * Math.PI) / 180) * (R / 1000) * cosLat
  const halfMaxKm = Math.max(spanNSKm, spanEWKm) / 2
  const padded = Math.max(halfMaxKm * 1.25, halfMaxKm + 0.5)
  const stepped = Math.max(minRadiusKm, Math.ceil(padded * 2) / 2)
  return {
    lat,
    lon,
    radiusKm: Math.min(maxRadiusKm, stepped),
    spanEWKm,
    spanNSKm,
    clipped: halfMaxKm > maxRadiusKm,
    crossesAntimeridian,
  }
}

/** Count how many overlay points fall inside an area's EPSG:3857 bounding box. */
export function overlayCoverage(
  meta: AreaMeta,
  overlays: Overlay[],
): { total: number; inside: number } {
  const pts = collectOverlayCoords(overlays)
  const [xmin, ymin, xmax, ymax] = meta.bbox3857
  let inside = 0
  for (const [lon, lat] of pts) {
    const [mx, my] = lonLatToMerc(lon, lat)
    if (mx >= xmin && mx <= xmax && my >= ymin && my <= ymax) inside++
  }
  return { total: pts.length, inside }
}
