import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react'
import * as api from './api'
import {
  estimateHeightsBytes,
  exportStandaloneHtml,
  TEXTURE_EST_BYTES,
  VIEWER_BUNDLE_EST_BYTES,
} from './export'
import {
  bearingDeg,
  compassPoint,
  distanceKm,
  formatDMS,
  frameOverlays,
  type Heightfield,
  overlayCoverage,
  parseLatLon,
  trackStats,
} from './geo'
import { exportStandaloneEpub } from './epub'
import {
  boundsOfArea,
  encodeAreaHash,
  parseAreaHash,
  resolveLandmarks,
  resolvePrimaryKind,
  searchTypeToPrimaryKind,
  selectGpsRefTarget,
} from './landmarks'
import { parseGpx, parseKml, parseKmz, photoFromFile } from './parsers'
import { exportUsdz } from './usdz'
import { peaksOf, type PeakClass } from './peaks'
import {
  clearSession,
  loadSession,
  requestPersistence,
  saveImportedOverlays,
  saveSession,
  storageInfo,
  type StorageInfo,
} from './store'
import { loadArea, reloadArea, PREBAKE_BASE, type TerrainSource } from './direct/source'
import { findBaked } from './direct/prebake'
import { textureUrl as usgsTextureUrl } from './direct/usgs'
import {
  featuresInBounds,
  search as gazetteerSearch,
  type GazetteerFeature,
} from './direct/gazetteer'
import { applyUpdate, clearCachedTerrain, onUpdateReady, warmAsset } from './sw-client'
import {
  CONTOUR_METERS,
  contourChoices,
  elevDisplay,
  elevTickStep,
  fmtDistKm,
  fmtElev,
  fmtRes,
  nearestContour,
  type Units,
} from './units'
import type {
  AreaMeta,
  BaseLayer,
  Capabilities,
  CustomLayer,
  LandmarkKind,
  NoteOverlay,
  Overlay,
  PhotoOverlay,
  ProjectFile,
  SearchResult,
  TrackOverlay,
} from './types'
import { Viewer } from './viewer'

type Mode =
  | { type: 'idle' }
  | { type: 'place-note' }
  | { type: 'place-photo'; id: string }
  | { type: 'move'; id: string }

type GpsFix = {
  lat: number
  lon: number
  accuracyM: number | null
  altitudeM: number | null
  timestamp: number
  source: 'gps' | 'manual'
}

function stripTrackExt(name: string): string {
  return name.replace(/\.(gpx|kml|kmz)$/i, '').trim() || name
}

function formatGpsError(err: GeolocationPositionError): string {
  if (err.code === err.PERMISSION_DENIED) {
    return 'Location permission denied. Allow location access in browser or iOS Settings while online.'
  }
  if (err.code === err.POSITION_UNAVAILABLE) {
    return 'GPS signal unavailable - move to open sky and try again.'
  }
  if (err.code === err.TIMEOUT) {
    return 'GPS timed out after 30 s. Cold locks without cell signal can take up to a minute - tap Ping GPS again under open sky.'
  }
  return `GPS unavailable (${err.message}).`
}

const TRACK_COLORS = ['#B0413E', '#33638A', '#3F7A44', '#8A5FA0', '#C07A2B', '#2B8A83']
const SIZES = [
  { value: 512, label: '512 - fast' },
  { value: 1024, label: '1024 - standard' },
  { value: 2048, label: '2048 - maximum' },
]

function uid(): string {
  return crypto.randomUUID().slice(0, 8)
}

function shortName(displayName: string): string {
  return displayName.split(',')[0].trim()
}

/** Static asset, so it moves with the app's base path under a subdirectory. */
const GAZETTEER_URL = `${import.meta.env.BASE_URL}gnis_terrain.tsv.gz`

function fmtBytes(n: number): string {
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1048576).toFixed(0)} MB`
  return `${(n / 1073741824).toFixed(1)} GB`
}

type MobileSheet = 'find' | 'layers' | 'trip' | 'more'

const MOBILE_MQ = '(max-width: 800px), (pointer: coarse) and (max-height: 500px)'

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia(query).matches : false,
  )
  useEffect(() => {
    if (typeof window === 'undefined') return
    const mq = window.matchMedia(query)
    const onChange = (e: MediaQueryListEvent) => setMatches(e.matches)
    setMatches(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [query])
  return matches
}

export default function App() {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const viewerRef = useRef<Viewer | null>(null)

  const [meta, setMeta] = useState<AreaMeta | null>(null)
  const [overlays, setOverlays] = useState<Overlay[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [layer, setLayer] = useState<BaseLayer>('shaded')
  const [customLayers, setCustomLayers] = useState<CustomLayer[]>([])
  // Exaggeration is pinned: the slider is gone, but the plumbing stays so
  // exports and saved sessions keep a well-defined value
  const exag = 1
  const [mode, setMode] = useState<Mode>({ type: 'idle' })
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [lightbox, setLightbox] = useState<string | null>(null)
  const [exportDialog, setExportDialog] = useState(false)
  const [exportLayerIds, setExportLayerIds] = useState<string[]>([])
  const [exportQuality, setExportQuality] = useState<'phone' | 'full'>('phone')
  const [exportFormat, setExportFormat] = useState<'web' | 'epub'>('web')

  const [q, setQ] = useState('')
  const [results, setResults] = useState<SearchResult[]>([])
  const [searching, setSearching] = useState(false)
  const [searched, setSearched] = useState(false)
  const [caps, setCaps] = useState<Capabilities | null>(null)
  const [offline, setOffline] = useState(!navigator.onLine)
  const [updateReady, setUpdateReady] = useState(false)
  const [storage, setStorage] = useState<StorageInfo | null>(null)
  // Absolute texture URLs for the current area - pre-baked, backend, or
  // straight from USGS. The layer effect no longer needs to know which.
  const [textures, setTextures] = useState<{ topo: string; imagery: string } | null>(null)
  const [terrainSource, setTerrainSource] = useState<TerrainSource | null>(null)
  // Off by default: worldwide search leaves the bundled public-domain index
  // and hits komoot's Photon demo API, whose terms only cover light use.
  const [worldwide, setWorldwide] = useState(false)
  const [peakIndex, setPeakIndex] = useState<PeakClass | null>(null)
  const [units, setUnits] = useState<Units>(() =>
    localStorage.getItem('mtnmkr-units') === 'imperial' ? 'imperial' : 'metric',
  )
  // Hillshade strength over the topo/imagery drape, in whole percent.
  // Validated on read - never trust localStorage.
  const [relief, setRelief] = useState<number>(() => {
    const v = parseInt(localStorage.getItem('mtnmkr-relief') ?? '', 10)
    return Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : 35
  })
  // Sky-view ambient occlusion strength, also whole percent. Independent of
  // the sun: it darkens what the terrain itself closes off from the sky.
  const [ao, setAo] = useState<number>(() => {
    const v = parseInt(localStorage.getItem('mtnmkr-ao') ?? '', 10)
    return Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : 40
  })
  // Slope-angle tint strength, whole percent. Off by default - it is a
  // reading aid, not a look, and it hides the drape underneath it.
  const [slope, setSlope] = useState<number>(() => {
    const v = parseInt(localStorage.getItem('mtnmkr-slope') ?? '', 10)
    return Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : 0
  })
  // Contour interval in metres, 0 = off. Validated against the offered set
  // rather than a range: anything else came from a hand-edited key.
  const [contours, setContours] = useState<number>(() => {
    const v = parseFloat(localStorage.getItem('mtnmkr-contours') ?? '')
    return CONTOUR_METERS.find((m) => Math.abs(m - v) < 1e-6) ?? 0
  })
  // Sun position for relief shading: compass azimuth constrained to the
  // real daily arc - east (90) through south to west (270) - and altitude
  // above the horizon, both degrees
  const [sunAz, setSunAz] = useState<number>(() => {
    const v = parseInt(localStorage.getItem('mtnmkr-sun-az') ?? '', 10)
    return Number.isFinite(v) ? Math.min(270, Math.max(90, v)) : 135
  })
  const [sunAlt, setSunAlt] = useState<number>(() => {
    const v = parseInt(localStorage.getItem('mtnmkr-sun-alt') ?? '', 10)
    return Number.isFinite(v) ? Math.min(85, Math.max(5, v)) : 45
  })
  const [showPeaks, setShowPeaks] = useState<boolean>(
    () => localStorage.getItem('mtnmkr-labels-peaks') !== '0',
  )
  const [showPasses, setShowPasses] = useState<boolean>(
    () => localStorage.getItem('mtnmkr-labels-passes') !== '0',
  )
  const [panelOpen, setPanelOpen] = useState(
    () => localStorage.getItem('mtnmkr-panel') !== 'closed',
  )
  const [radiusKm, setRadiusKm] = useState(4)
  const [size, setSize] = useState(1024)
  const [activeHf, setActiveHf] = useState<Heightfield | null>(null)
  const [tileFeaturesState, setTileFeaturesState] = useState<{
    hf: Heightfield
    features: GazetteerFeature[]
  } | null>(null)
  const [gazetteerRetry, setGazetteerRetry] = useState(0)
  const gazetteerFailedRef = useRef(false)
  const areaReqRef = useRef(0)
  const [center, setCenter] = useState<{
    lat: number
    lon: number
    name: string | null
    isPeak: boolean
    primaryKind: LandmarkKind | null
  } | null>(null)

  const [gpsFix, setGpsFix] = useState<GpsFix | null>(null)
  const [gpsBusy, setGpsBusy] = useState(false)
  const [gpsWatching, setGpsWatching] = useState(false)
  const [gpsOpen, setGpsOpen] = useState(false)
  const [gpsInput, setGpsInput] = useState('')
  const [gpsMsg, setGpsMsg] = useState<string | null>(null)
  const watchIdRef = useRef<number | null>(null)
  const gpsRequestRef = useRef(0)
  const canGps =
    typeof navigator !== 'undefined' && 'geolocation' in navigator && window.isSecureContext

  const isMobile = useMediaQuery(MOBILE_MQ)
  const isCoarsePointer = useMediaQuery('(pointer: coarse)')
  const [mobileSheet, setMobileSheet] = useState<MobileSheet | null>(null)
  const [terrainSettingsOpen, setTerrainSettingsOpen] = useState(false)
  const [terrainSettingsRequest, setTerrainSettingsRequest] = useState(0)
  const terrainSettingsRef = useRef<HTMLDivElement>(null)
  const mobileSheetElement = useRef<HTMLDivElement>(null)
  const placementOrigin = useRef<MobileSheet | null>(null)
  const [vvh, setVvh] = useState<number | null>(null)
  const [kbOpen, setKbOpen] = useState(false)
  const autoOpenedFindRef = useRef(false)
  const isMobileRef = useRef(isMobile)
  isMobileRef.current = isMobile
  const mobileSheetRef = useRef(mobileSheet)
  mobileSheetRef.current = mobileSheet
  const isCoarseRef = useRef(isCoarsePointer)
  isCoarseRef.current = isCoarsePointer

  const modeRef = useRef(mode)
  modeRef.current = mode
  const overlaysRef = useRef(overlays)
  overlaysRef.current = overlays
  const metaRef = useRef(meta)
  metaRef.current = meta
  const centerRef = useRef(center)
  centerRef.current = center
  const sizeRef = useRef(size)
  sizeRef.current = size
  const unitsRef = useRef(units)
  unitsRef.current = units
  const trackCount = useRef(0)
  const searchWrapRef = useRef<HTMLDivElement>(null)
  const roseRef = useRef<HTMLDivElement>(null)

  // Probed once. A deployment with no backend simply resolves to null, and
  // everything that needs one (GeoTIFF upload, worldwide search) hides itself.
  const capsRef = useRef<Promise<Capabilities | null>>(
    api.fetchCapabilities().then(
      (c) => c,
      () => null,
    ),
  )

  const showError = useCallback((e: unknown) => {
    // Non-Error rejections stringify to noise - a TextureLoader rejects with
    // the image's error Event, which String() renders as "[object Event]".
    setError(
      e instanceof Error
        ? e.message
        : typeof e === 'string'
          ? e
          : 'A network request failed - check the connection and try again.',
    )
  }, [])

  const updateOverlay = useCallback((id: string, patch: Partial<Overlay>) => {
    setOverlays((prev) => prev.map((o) => (o.id === id ? ({ ...o, ...patch } as Overlay) : o)))
  }, [])

  const closeMobileSheet = useCallback(() => {
    setMobileSheet((prev) => {
      if (prev === 'trip') setSelectedId(null)
      return null
    })
  }, [])

  const openMobileSheet = useCallback((tab: MobileSheet) => {
    setGpsOpen(false)
    setMode((m) => (m.type === 'idle' ? m : { type: 'idle' }))
    setMobileSheet((prev) => {
      if (prev === tab) {
        if (tab === 'trip') setSelectedId(null)
        return null
      }
      return tab
    })
  }, [])

  const startPlacementMode = useCallback((next: Mode) => {
    setMode(next)
    if (isMobileRef.current) {
      placementOrigin.current = mobileSheetRef.current
      setMobileSheet(null)
      setGpsOpen(false)
    }
  }, [])

  const cancelPlacement = useCallback(() => {
    setMode({ type: 'idle' })
    if (isMobileRef.current) setMobileSheet(placementOrigin.current)
    placementOrigin.current = null
  }, [])

  useEffect(() => {
    if (terrainSettingsRequest) terrainSettingsRef.current?.scrollIntoView({ block: 'start' })
  }, [terrainSettingsRequest])

  // Track visualViewport height on mobile so open sheets adapt cleanly above
  // the iOS/Android software keyboard without pushing inputs off-screen.
  useEffect(() => {
    if (!isMobile || typeof window === 'undefined' || !window.visualViewport) {
      setVvh(null)
      setKbOpen(false)
      return
    }
    const vv = window.visualViewport
    const sync = () => {
      const h = Math.round(vv.height)
      setVvh(h >= 200 ? h : null)
      setKbOpen(window.innerHeight - vv.height > 120)
    }
    sync()
    vv.addEventListener('resize', sync)
    vv.addEventListener('scroll', sync)
    return () => {
      vv.removeEventListener('resize', sync)
      vv.removeEventListener('scroll', sync)
    }
  }, [isMobile])

  // ---- viewer lifecycle -------------------------------------------------

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const viewer = new Viewer(
      canvas,
      {
        onPickTerrain: (lon, lat) => {
          const m = modeRef.current
          if (m.type === 'place-note') {
            const note: NoteOverlay = {
              id: uid(),
              kind: 'note',
              name: 'Trip note',
              visible: true,
              lon,
              lat,
              body: '',
            }
            setOverlays((prev) => [...prev, note])
            setSelectedId(note.id)
            placementOrigin.current = null
            setMode({ type: 'idle' })
            if (isMobileRef.current) setMobileSheet('trip')
          } else if (m.type === 'place-photo' || m.type === 'move') {
            updateOverlay(m.id, { lon, lat })
            setSelectedId(m.id)
            placementOrigin.current = null
            setMode({ type: 'idle' })
            if (isMobileRef.current) setMobileSheet('trip')
          } else {
            setSelectedId(null)
          }
        },
        onSelectOverlay: (id) => {
          if (modeRef.current.type === 'idle') {
            setSelectedId(id)
            if (isMobileRef.current) {
              if (id) {
                setGpsOpen(false)
                setMobileSheet('trip')
              } else if (mobileSheetRef.current === 'trip') {
                setMobileSheet(null)
              }
            }
          }
        },
        onHeadingChange: (roseDeg) => {
          // Direct DOM write - this fires from the render loop
          if (roseRef.current) roseRef.current.style.transform = `rotate(${roseDeg}deg)`
        },
      },
      {
        // Spawned from here, not from the viewer: see ViewerOptions
        lightingWorker: () =>
          new Worker(new URL('./lighting-worker.ts', import.meta.url), { type: 'module' }),
      },
    )
    viewerRef.current = viewer
    // Dev-only handle for browser-automation checks: the render loop parks
    // when the tab is hidden, so tests drive the camera directly instead of
    // through synthetic wheel events that MapControls may never see
    if (import.meta.env.DEV) {
      ;(window as unknown as { __viewer?: Viewer }).__viewer = viewer
    }
    return () => {
      viewer.dispose()
      viewerRef.current = null
    }
  }, [updateOverlay])

  useEffect(() => {
    viewerRef.current?.setOverlays(overlays, selectedId)
  }, [overlays, selectedId, meta, exag])

  useEffect(() => {
    const viewer = viewerRef.current
    if (!viewer || !meta) return
    if (layer === 'shaded') {
      viewer.setShaded()
      viewer.setDrapeKind(null)
    } else if (layer === 'topo' || layer === 'imagery') {
      viewer.setDrapeKind(layer)
      if (textures) {
        const url = textures[layer]
        const label = layer === 'topo' ? 'USGS topo' : 'satellite'
        viewer.setTextureUrl(url).catch(() => {
          // A pre-baked texture can vanish when a bake is retired; the meta
          // always has the bbox, so the same layer can be fetched live.
          const live = usgsTextureUrl(meta.bbox3857, layer)
          if (live === url) {
            showError(new Error(`The ${label} layer failed to load.`))
            return
          }
          viewer
            .setTextureUrl(live)
            .then(() => setTextures((prev) => (prev ? { ...prev, [layer]: live } : prev)))
            .catch(() => showError(new Error(`The ${label} layer failed to load.`)))
        })
      }
    } else {
      viewer.setDrapeKind(null)
      const id = layer.slice('custom:'.length)
      const cl = customLayers.find((c) => c.id === id)
      if (cl) viewer.setTextureUrl(cl.url).catch(showError)
    }
  }, [layer, meta, textures, customLayers, showError])

  useEffect(() => {
    if (!error) return
    const t = setTimeout(() => setError(null), 8000)
    return () => clearTimeout(t)
  }, [error])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (modeRef.current.type !== 'idle') {
          cancelPlacement()
          return
        }
        setResults([])
        setSearched(false)
        setPeakIndex(null)
        setLightbox(null)
        setExportDialog(false)
        setGpsOpen(false)
        closeMobileSheet()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [cancelPlacement, closeMobileSheet])

  useEffect(() => {
    localStorage.setItem('mtnmkr-units', units)
  }, [units])

  useEffect(() => {
    viewerRef.current?.setReliefStrength(relief / 100)
    // Persist debounced - the slider fires per pixel of drag
    const t = setTimeout(() => localStorage.setItem('mtnmkr-relief', String(relief)), 200)
    return () => clearTimeout(t)
  }, [relief])

  useEffect(() => {
    viewerRef.current?.setAoStrength(ao / 100)
    const t = setTimeout(() => localStorage.setItem('mtnmkr-ao', String(ao)), 200)
    return () => clearTimeout(t)
  }, [ao])

  useEffect(() => {
    viewerRef.current?.setSlopeShading(slope / 100)
    const t = setTimeout(() => localStorage.setItem('mtnmkr-slope', String(slope)), 200)
    return () => clearTimeout(t)
  }, [slope])

  useEffect(() => {
    viewerRef.current?.setContourInterval(contours)
    const t = setTimeout(() => localStorage.setItem('mtnmkr-contours', String(contours)), 200)
    return () => clearTimeout(t)
  }, [contours])

  // A stored metric interval has no exact imperial twin, so switching units
  // moves the choice to the nearest one the new list offers
  useEffect(() => {
    setContours((prev) => (prev > 0 ? nearestContour(prev, units) : prev))
  }, [units])

  useEffect(() => {
    viewerRef.current?.setSunPosition(sunAz, sunAlt)
    const t = setTimeout(() => {
      localStorage.setItem('mtnmkr-sun-az', String(sunAz))
      localStorage.setItem('mtnmkr-sun-alt', String(sunAlt))
    }, 200)
    return () => clearTimeout(t)
  }, [sunAz, sunAlt])

  // Placement clicks own the canvas - a route sweeps the whole terrain, and
  // dropping a note onto the track must not select the track instead
  useEffect(() => {
    viewerRef.current?.setTrackPicking(mode.type === 'idle')
  }, [mode])

  // Live user-position beacon on the 3D terrain (kept out of Trip data / exports)
  useEffect(() => {
    viewerRef.current?.setUserPosition(
      gpsFix ? { lon: gpsFix.lon, lat: gpsFix.lat, accuracyM: gpsFix.accuracyM } : null,
    )
  }, [gpsFix, meta])

  useEffect(() => {
    return () => {
      ++gpsRequestRef.current
      if (watchIdRef.current !== null && typeof navigator !== 'undefined' && navigator.geolocation) {
        navigator.geolocation.clearWatch(watchIdRef.current)
        watchIdRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    viewerRef.current?.setLabelVisibility({ peaks: showPeaks, passes: showPasses })
    localStorage.setItem('mtnmkr-labels-peaks', showPeaks ? '1' : '0')
    localStorage.setItem('mtnmkr-labels-passes', showPasses ? '1' : '0')
  }, [showPeaks, showPasses])

  // Query GNIS summits & passes for the committed heightfield. Keyed to the
  // active Heightfield instance so stale completions are dropped and terrain
  // stays usable even if the gazetteer fails offline.
  useEffect(() => {
    if (!activeHf) return
    let cancelled = false
    const bounds = boundsOfArea(activeHf.meta)
    featuresInBounds(bounds, GAZETTEER_URL)
      .then((features) => {
        if (cancelled) return
        gazetteerFailedRef.current = false
        setTileFeaturesState({ hf: activeHf, features })
        warmAsset(GAZETTEER_URL)
      })
      .catch(() => {
        if (!cancelled) gazetteerFailedRef.current = true
      })
    return () => {
      cancelled = true
    }
  }, [activeHf, gazetteerRetry])

  const landmarks = useMemo(() => {
    if (!activeHf) return []
    const features = tileFeaturesState?.hf === activeHf ? tileFeaturesState.features : []
    const primary =
      center?.primaryKind && center.name
        ? { name: center.name, kind: center.primaryKind, lon: center.lon, lat: center.lat }
        : null
    return resolveLandmarks(activeHf, features, { primary, overlays })
  }, [activeHf, tileFeaturesState, center, overlays])

  useEffect(() => {
    viewerRef.current?.setLandmarks(landmarks, (m) => fmtElev(m, units))
  }, [landmarks, units])

  // Close the desktop search dropdown on any press outside it (on mobile the
  // results list flows inline inside the Find sheet instead of floating)
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (isMobileRef.current) return
      if (searchWrapRef.current && !searchWrapRef.current.contains(e.target as Node)) {
        setResults([])
        setSearched(false)
        setPeakIndex(null)
      }
    }
    document.addEventListener('pointerdown', onDown)
    return () => document.removeEventListener('pointerdown', onDown)
  }, [])

  // ---- terrain loading --------------------------------------------------

  const loadAreaAt = useCallback(
    async (
      lat: number,
      lon: number,
      name: string | null,
      r?: number,
      s?: number,
      opts?: { isPeak?: boolean; primaryKind?: LandmarkKind | null; skipPrebake?: boolean },
    ) => {
      const reqId = ++areaReqRef.current
      const initiatingSheet = mobileSheetElement.current
      let radius = r ?? radiusKm
      let px = s ?? size
      const primaryKind = resolvePrimaryKind({
        primaryKind: opts?.primaryKind,
        isPeak: opts?.isPeak,
        name,
      })
      const isPeak = primaryKind !== null
      // Terrain centre. For a pre-baked summit this becomes the published
      // tile's centre, which for a grouped tile is not the summit itself;
      // `center` stays on the summit the user asked for, so the benchmark
      // hill-climb still starts from the right peak.
      let at = { lat, lon }
      setBusy('Locating terrain...')
      try {
        // A summit covered by the pre-bake opens as its published tile - the
        // predictable-latency path the bake exists for. An explicit radius or
        // grid that differs from the baked one is a deliberate custom build
        // and takes the live path.
        if (PREBAKE_BASE && !opts?.skipPrebake) {
          const baked = await findBaked(PREBAKE_BASE, lat, lon)
          if (reqId !== areaReqRef.current) return
          if (
            baked &&
            ((r === undefined && s === undefined) ||
              (r === baked.radius_km && s === baked.size))
          ) {
            radius = baked.radius_km
            px = baked.size
            at = { lat: baked.lat, lon: baked.lon }
          }
        }
        const got = await loadArea(at.lat, at.lon, radius, px, name, await capsRef.current, (msg) => {
          if (reqId === areaReqRef.current) setBusy(msg)
        })
        if (reqId !== areaReqRef.current) return
        const m = got.meta
        viewerRef.current?.setTerrain(m, got.heights)
        setActiveHf(viewerRef.current?.hf ?? null)
        setRadiusKm(m.radius_km)
        setSize(m.size)
        setCenter({ lat, lon, name, isPeak, primaryKind })
        setMeta(m)
        setTextures(got.textures)
        setTerrainSource(got.source)
        setCustomLayers([])
        setLayer((prev) => (prev.startsWith('custom:') ? 'shaded' : prev))
        const hash = encodeAreaHash({
          lat,
          lon,
          radius: m.radius_km,
          size: m.size,
          name,
          primaryKind,
        })
        lastHashRef.current = hash
        location.hash = hash
        if (initiatingSheet && mobileSheetElement.current === initiatingSheet) {
          setMobileSheet(null)
        }
        return true
      } catch (e) {
        if (reqId !== areaReqRef.current) return
        showError(e)
      } finally {
        if (reqId === areaReqRef.current) setBusy(null)
      }
    },
    [radiusKm, size, showError],
  )

  /**
   * Re-open an already-resolved area without asking the server to resolve it
   * again. The heightmap request is a GET the service worker can serve from
   * cache, so this is the path that works with no signal.
   */
  const restoreArea = useCallback(
    async (
      m: AreaMeta,
      name: string | null,
      at?: { lat: number; lon: number; isPeak?: boolean; primaryKind?: LandmarkKind | null } | null,
    ) => {
      const reqId = ++areaReqRef.current
      // `at` is the summit the session was looking at; on a grouped pre-baked
      // tile that is not the tile's centre, and the benchmark hill-climb has
      // to start from the summit.
      const c = at ?? { lat: m.lat, lon: m.lon }
      const primaryKind = resolvePrimaryKind({
        primaryKind: at?.primaryKind,
        isPeak: at?.isPeak,
        name,
      })
      const isPeak = primaryKind !== null
      setBusy('Loading cached terrain...')
      try {
        const got = await reloadArea(m, await capsRef.current)
        if (reqId !== areaReqRef.current) return
        viewerRef.current?.setTerrain(got.meta, got.heights)
        setActiveHf(viewerRef.current?.hf ?? null)
        setRadiusKm(got.meta.radius_km)
        setSize(got.meta.size)
        setCenter({ lat: c.lat, lon: c.lon, name, isPeak, primaryKind })
        setMeta(got.meta)
        setTextures(got.textures)
        setTerrainSource(got.source)
        const hash = encodeAreaHash({
          lat: c.lat,
          lon: c.lon,
          radius: got.meta.radius_km,
          size: got.meta.size,
          name,
          primaryKind,
        })
        lastHashRef.current = hash
        location.hash = hash
      } catch (e) {
        if (reqId !== areaReqRef.current) return
        showError(e)
      } finally {
        if (reqId === areaReqRef.current) setBusy(null)
      }
    },
    [showError],
  )

  const fitTerrainToOverlays = useCallback(
    async (targetOverlays: Overlay[], fallbackName?: string) => {
      const frame = frameOverlays(targetOverlays)
      if (!frame) return
      if (frame.crossesAntimeridian) {
        setError(
          'This route crosses the antimeridian. Split it at 180° longitude to build terrain for either side.',
        )
        return
      }
      const firstTrack = targetOverlays.find((o) => o.kind === 'track')
      const rawName = firstTrack?.name ?? fallbackName ?? null
      const label = rawName ? stripTrackExt(rawName) : null
      const loaded = await loadAreaAt(frame.lat, frame.lon, label, frame.radiusKm, sizeRef.current, {
        isPeak: false,
        primaryKind: null,
        skipPrebake: true,
      })
      if (loaded && frame.clipped) {
        const u = unitsRef.current
        setError(
          `Route spans ${fmtDistKm(frame.spanEWKm, u)} x ${fmtDistKm(frame.spanNSKm, u)} - exceeds the ${fmtDistKm(30, u)} tile limit, so outer ends are clipped. Trim a section in GPXkit to see full detail.`,
        )
      }
      return loaded
    },
    [loadAreaAt],
  )

  const didInit = useRef(false)
  const lastHashRef = useRef('')
  // Suppresses the persistence write until the restore pass has run, so an
  // empty initial state cannot clobber a saved session before it loads.
  const [restored, setRestored] = useState(false)
  const importingHandoff = useRef(false)
  const consumeGpxkitHandoff = useCallback(async (): Promise<Overlay[]> => {
    const hash = location.hash
    const params = new URLSearchParams(hash.slice(1))
    if (params.get('import') !== 'gpxkit' || importingHandoff.current) return []
    const key = 'gpxkit:handoff'
    const clearImportFlag = () => {
      if (location.hash !== hash) return
      params.delete('import')
      const remaining = params.toString()
      history.replaceState(
        history.state,
        '',
        remaining ? `#${remaining}` : location.pathname + location.search,
      )
    }
    importingHandoff.current = true
    try {
      const raw = localStorage.getItem(key)
      if (!raw) {
        clearImportFlag()
        throw new Error('No handoff was found. Send the route from GPXkit again.')
      }
      const payload = JSON.parse(raw) as { name?: string; gpx?: string; ts?: number }
      if (!payload || typeof payload.gpx !== 'string' || !payload.gpx.trim()) {
        throw new Error('The handoff contains no GPX data. Send the route from GPXkit again.')
      }
      if (typeof payload.ts === 'number' && Date.now() - payload.ts > 10 * 60 * 1000) {
        clearImportFlag()
        throw new Error('The handoff expired. Send the route from GPXkit again.')
      }
      const fileName =
        typeof payload.name === 'string' && payload.name.trim() ? payload.name : 'gpxkit.gpx'
      const parsed = parseGpx(payload.gpx)
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw))
      const fingerprint = Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join('')
      // Stable ids make a retry after the IndexedDB commit safe.
      const added: Overlay[] = []
      for (const t of parsed.tracks) {
        added.push({
          id: `gpxkit-${fingerprint}-${added.length}`,
          kind: 'track',
          name: t.name === 'GPX track' ? fileName : t.name,
          color: TRACK_COLORS[trackCount.current++ % TRACK_COLORS.length],
          visible: true,
          segments: t.segments,
          source: fileName,
        } satisfies TrackOverlay)
      }
      for (const pt of parsed.points) {
        added.push({
          id: `gpxkit-${fingerprint}-${added.length}`,
          kind: 'note',
          name: pt.name,
          visible: true,
          lon: pt.lon,
          lat: pt.lat,
          body: pt.body,
          source: fileName,
        } satisfies NoteOverlay)
      }
      if (added.length === 0) throw new Error('No tracks or waypoints were found in the handoff.')
      try {
        await saveImportedOverlays(added, unitsRef.current)
      } catch {
        throw new Error('Could not save the route. Reopen the GPXkit handoff to retry.')
      }
      setOverlays((prev) => {
        const ids = new Set(prev.map((overlay) => overlay.id))
        return [...prev, ...added.filter((overlay) => !ids.has(overlay.id))]
      })
      const firstTrack = added.find((o) => o.kind === 'track')
      if (firstTrack) setSelectedId(firstTrack.id)
      if (localStorage.getItem(key) === raw) localStorage.removeItem(key)
      clearImportFlag()
      return added
    } catch (e) {
      showError(`GPXkit import: ${e instanceof Error ? e.message : e}`)
      return []
    } finally {
      importingHandoff.current = false
    }
  }, [showError])

  const loadFromHash = useCallback(async () => {
    const parsed = parseAreaHash(location.hash)
    if (!parsed) return
    await loadAreaAt(parsed.lat, parsed.lon, parsed.name, parsed.radius, parsed.size, {
      isPeak: parsed.primaryKind !== null,
      primaryKind: parsed.primaryKind,
      skipPrebake: parsed.primaryKind !== 'summit',
    })
  }, [loadAreaAt])

  // Boot: restore the saved session, then let the URL hash (or a GPXkit
  // handoff without explicit coordinates) win on the area. Overlays are
  // restored either way - tracks and photos belong to the trip, not to
  // whichever peak the link happened to point at.
  useEffect(() => {
    if (didInit.current) return
    didInit.current = true
    void (async () => {
      const saved = await loadSession()
      if (saved) {
        if (saved.overlays.length) setOverlays(saved.overlays)
        setLayer(saved.layer)
        setUnits(saved.units)
      }
      const parsedHash = parseAreaHash(location.hash)
      const hasHash = parsedHash !== null
      const gpxkitAdded = await consumeGpxkitHandoff()
      // The saved meta is reusable when the hash points at the same area (or
      // there is no hash at all) - that is the case that has to work offline.
      // The hash (like the saved area) names the summit the user was looking
      // at, which on a grouped pre-baked tile is not the tile's centre - so
      // compare against the saved summit, falling back to the tile centre.
      const savedLat = saved?.area?.lat ?? saved?.meta?.lat ?? NaN
      const savedLon = saved?.area?.lon ?? saved?.meta?.lon ?? NaN
      const sameArea =
        saved?.meta != null &&
        (!parsedHash ||
          (Math.abs(savedLat - parsedHash.lat) < 1e-5 &&
            Math.abs(savedLon - parsedHash.lon) < 1e-5 &&
            saved.meta.radius_km === parsedHash.radius &&
            saved.meta.size === parsedHash.size))

      if (!hasHash && gpxkitAdded.length > 0 && await fitTerrainToOverlays(gpxkitAdded)) {
        setRestored(true)
        return
      }
      if (saved?.meta && sameArea) {
        if (parsedHash) {
          const savedKind = resolvePrimaryKind({
            primaryKind: saved.area?.primaryKind,
            isPeak: saved.area?.isPeak,
            name: saved.area?.name ?? null,
          })
          const hasSavedMeta =
            saved.area != null &&
            (saved.area.primaryKind !== undefined || saved.area.isPeak !== undefined)
          const primaryKind = parsedHash.hasExplicitKind
            ? parsedHash.primaryKind
            : hasSavedMeta
              ? savedKind
              : parsedHash.primaryKind
          const name = parsedHash.hasExplicitKind
            ? parsedHash.name
            : parsedHash.name ?? saved.area?.name ?? null
          await restoreArea(saved.meta, name, {
            lat: parsedHash.lat,
            lon: parsedHash.lon,
            isPeak: primaryKind !== null,
            primaryKind,
          })
        } else {
          const savedName = saved.area?.name ?? null
          const primaryKind = resolvePrimaryKind({
            primaryKind: saved.area?.primaryKind,
            isPeak: saved.area?.isPeak,
            name: savedName,
          })
          await restoreArea(saved.meta, savedName, {
            lat: saved.area?.lat ?? saved.meta.lat,
            lon: saved.area?.lon ?? saved.meta.lon,
            isPeak: primaryKind !== null,
            primaryKind,
          })
        }
      } else if (hasHash) {
        await loadFromHash()
      }
      setRestored(true)
    })()
  }, [consumeGpxkitHandoff, fitTerrainToOverlays, loadFromHash, restoreArea])

  // On mobile, open Find by default only after boot finishes with no terrain
  // loaded (avoids flashing Find open while a saved session or hash restores).
  useEffect(() => {
    if (restored && isMobile && !meta && !autoOpenedFindRef.current) {
      autoOpenedFindRef.current = true
      setMobileSheet('find')
    }
  }, [restored, isMobile, meta])

  // Persist the session. Debounced because overlay edits fire on every drag
  // of a marker-size slider, and photos make each write non-trivial.
  useEffect(() => {
    if (!restored) return
    const t = window.setTimeout(() => {
      if (importingHandoff.current) return
      void saveSession({
        area: center
          ? {
              lat: center.lat,
              lon: center.lon,
              radius_km: meta?.radius_km ?? radiusKm,
              size: meta?.size ?? size,
              name: center.name,
              isPeak: center.isPeak,
              primaryKind: center.primaryKind,
            }
          : null,
        meta,
        layer,
        exaggeration: exag,
        overlays,
        units,
      })
    }, 600)
    return () => window.clearTimeout(t)
  }, [restored, center, meta, radiusKm, size, layer, exag, overlays, units])

  // Offline status, storage headroom, and the update prompt
  useEffect(() => {
    onUpdateReady(() => setUpdateReady(true))
    const onOnline = () => {
      setOffline(false)
      if (gazetteerFailedRef.current) {
        gazetteerFailedRef.current = false
        setGazetteerRetry((n) => n + 1)
      }
    }
    const onOffline = () => setOffline(true)
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    void storageInfo().then(setStorage)
    return () => {
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
    }
  }, [])

  // Editing the hash by hand (or following an in-page link) rebuilds the
  // terrain; our own hash writes in loadAreaAt are ignored via lastHashRef
  useEffect(() => {
    const onHash = async () => {
      if (location.hash.slice(1) === lastHashRef.current) return
      const hash = location.hash
      const parsed = parseAreaHash(hash)
      const isHandoff = new URLSearchParams(hash.slice(1)).get('import') === 'gpxkit'
      const gpxkitAdded = isHandoff ? await consumeGpxkitHandoff() : []
      const withoutImport = new URLSearchParams(hash.slice(1))
      withoutImport.delete('import')
      const cleanedHash = withoutImport.size ? `#${withoutImport}` : ''
      if (isHandoff && location.hash !== hash && location.hash !== cleanedHash) return
      if (parsed) {
        const curMeta = metaRef.current
        const curCenter = centerRef.current
        const curLat = curCenter?.lat ?? curMeta?.lat ?? NaN
        const curLon = curCenter?.lon ?? curMeta?.lon ?? NaN
        const matchesLoaded =
          curMeta != null &&
          Math.abs(curLat - parsed.lat) < 1e-5 &&
          Math.abs(curLon - parsed.lon) < 1e-5 &&
          curMeta.radius_km === parsed.radius &&
          curMeta.size === parsed.size
        if (matchesLoaded && curMeta) {
          const primaryKind = parsed.hasExplicitKind
            ? parsed.primaryKind
            : curCenter
              ? curCenter.primaryKind
              : parsed.primaryKind
          void restoreArea(curMeta, parsed.name, {
            lat: parsed.lat,
            lon: parsed.lon,
            isPeak: primaryKind !== null,
            primaryKind,
          })
        } else {
          void loadFromHash()
        }
      } else if (gpxkitAdded.length > 0) {
        void fitTerrainToOverlays(gpxkitAdded)
      }
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [consumeGpxkitHandoff, fitTerrainToOverlays, loadFromHash, restoreArea])

  // Ask the backend what this build supports. A packaged binary may ship
  // without GDAL, so the GeoTIFF control is feature-detected rather than
  // offered unconditionally and failing server-side.
  useEffect(() => {
    capsRef.current.then(setCaps)
  }, [])

  const onSearch = async (e: React.FormEvent) => {
    e.preventDefault()
    const query = q.trim()
    if (!query) return
    // Direct "lat, lon" entry
    const m = query.match(/^(-?\d+(?:\.\d+)?)[,\s]+(-?\d+(?:\.\d+)?)$/)
    if (m) {
      void loadAreaAt(parseFloat(m[1]), parseFloat(m[2]), null, undefined, undefined, {
        isPeak: false,
        primaryKind: null,
        skipPrebake: true,
      })
      return
    }
    setPeakIndex(null)
    setSearching(true)
    setResults([])
    setSearched(false)
    try {
      // Worldwide search is the only query that still needs a server; the
      // bundled gazetteer covers the US in-browser and works offline.
      setResults(
        worldwide && caps
          ? await api.search(query, true)
          : await gazetteerSearch(query, GAZETTEER_URL),
      )
      setSearched(true)
    } catch (err) {
      showError(err)
    } finally {
      setSearching(false)
    }
  }

  // ---- data imports -----------------------------------------------------

  const addTrackFiles = async (
    files: FileList | File[],
    opts?: { alwaysFit?: boolean },
  ) => {
    const allAdded: Overlay[] = []
    for (const file of Array.from(files)) {
      try {
        const lower = file.name.toLowerCase()
        const parsed = lower.endsWith('.kmz')
          ? parseKmz(await file.arrayBuffer())
          : lower.endsWith('.kml')
            ? parseKml(await file.text())
            : parseGpx(await file.text())
        const added: Overlay[] = []
        for (const t of parsed.tracks) {
          added.push({
            id: uid(),
            kind: 'track',
            name: t.name === 'GPX track' || t.name === 'KML feature' ? file.name : t.name,
            color: TRACK_COLORS[trackCount.current++ % TRACK_COLORS.length],
            visible: true,
            segments: t.segments,
            source: file.name,
          } satisfies TrackOverlay)
        }
        for (const pt of parsed.points) {
          added.push({
            id: uid(),
            kind: 'note',
            name: pt.name,
            visible: true,
            lon: pt.lon,
            lat: pt.lat,
            body: pt.body,
            source: file.name,
          } satisfies NoteOverlay)
        }
        if (added.length === 0) {
          setError(`${file.name}: no tracks or waypoints found`)
        } else {
          allAdded.push(...added)
        }
      } catch (e) {
        showError(`${file.name}: ${e instanceof Error ? e.message : e}`)
      }
    }
    if (allAdded.length === 0) return
    setOverlays((prev) => [...prev, ...allAdded])
    const firstTrack = allAdded.find((o) => o.kind === 'track')
    if (firstTrack && !isMobileRef.current) setSelectedId(firstTrack.id)
    const fallbackName = allAdded[0]?.source
    const curMeta = metaRef.current
    if (opts?.alwaysFit || !curMeta) {
      void fitTerrainToOverlays(allAdded, fallbackName)
    } else {
      const cov = overlayCoverage(curMeta, allAdded)
      if (cov.total > 0 && cov.inside === 0) {
        void fitTerrainToOverlays(allAdded, fallbackName)
      } else if (cov.total > 0 && cov.inside < cov.total) {
        setError(
          'Track extends past this area - use "Fit terrain to track" in the track editor to reframe.',
        )
      }
    }
  }

  const addPhotoFiles = async (files: FileList | File[]) => {
    let firstUnplaced: string | null = null
    let unplaced = 0
    let dupes = 0
    for (const file of Array.from(files)) {
      try {
        const p = await photoFromFile(file)
        const exists = overlaysRef.current.some(
          (o) => o.kind === 'photo' && o.name === p.name && o.dataUrl === p.dataUrl,
        )
        if (exists) {
          dupes++
          continue
        }
        const photo: PhotoOverlay = {
          id: uid(),
          kind: 'photo',
          name: p.name,
          visible: true,
          lon: p.lon,
          lat: p.lat,
          dataUrl: p.dataUrl,
        }
        if (p.lon == null) {
          unplaced++
          firstUnplaced ??= photo.id
        }
        setOverlays((prev) => [...prev, photo])
      } catch (e) {
        showError(e)
      }
    }
    if (dupes > 0) {
      setError(`Skipped ${dupes} photo${dupes > 1 ? 's' : ''} already in the project.`)
    }
    if (firstUnplaced) {
      // Surface the placement flow: select it so the photo editor with
      // "Place on terrain" opens immediately
      setSelectedId(firstUnplaced)
      if (isMobileRef.current) setMobileSheet('trip')
      setError(
        `${unplaced > 1 ? `${unplaced} photos have` : 'That photo has'} no GPS tag - ${
          isCoarseRef.current
            ? 'tap "Place on terrain", then tap the map.'
            : 'use "Place on terrain" in the photo panel, then click the map.'
        }`,
      )
    }
  }

  const addGeoTiff = async (file: File) => {
    if (!meta) return
    setBusy(`Warping ${file.name} onto the terrain...`)
    try {
      const res = await api.uploadGeoTiff(meta.id, file)
      const cl: CustomLayer = { id: res.layer_id, name: res.name, url: res.url }
      setCustomLayers((prev) => [...prev.filter((c) => c.id !== cl.id), cl])
      setLayer(`custom:${cl.id}`)
    } catch (e) {
      showError(e)
    } finally {
      setBusy(null)
    }
  }

  const handleDropFiles = (files: File[], alwaysFitTracks = false) => {
    const tracks = files.filter((f) => /\.(gpx|kml|kmz)$/i.test(f.name))
    const photos = files.filter((f) => /\.(jpe?g|png|webp)$/i.test(f.name))
    const tiffs = files.filter((f) => /\.(tiff?)$/i.test(f.name))
    if (tracks.length) void addTrackFiles(tracks, { alwaysFit: alwaysFitTracks })
    if (photos.length) void addPhotoFiles(photos)
    if (tiffs.length) void addGeoTiff(tiffs[0])
  }

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault()
    handleDropFiles(Array.from(e.dataTransfer.files), false)
  }

  // ---- project save / load ----------------------------------------------

  const exportProject = () => {
    if (!meta || !center) return
    const pf: ProjectFile = {
      version: 1,
      area: {
        lat: center.lat,
        lon: center.lon,
        radius_km: meta.radius_km,
        size: meta.size,
        name: center.name,
        isPeak: center.isPeak,
        primaryKind: center.primaryKind,
      },
      layer: layer.startsWith('custom:') ? 'shaded' : layer,
      exaggeration: exag,
      overlays,
    }
    const blob = new Blob([JSON.stringify(pf)], { type: 'application/json' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `${(center.name ?? 'mtnmkr-project').replace(/[^\w-]+/g, '-').toLowerCase()}.mtnmkr.json`
    a.click()
    URL.revokeObjectURL(a.href)
  }

  const importProject = async (file: File) => {
    try {
      const pf = JSON.parse(await file.text()) as ProjectFile
      if (pf.version !== 1) throw new Error('Unsupported project file version')
      const primaryKind = resolvePrimaryKind({
        primaryKind: pf.area.primaryKind,
        isPeak: pf.area.isPeak,
        name: pf.area.name,
      })
      await loadAreaAt(pf.area.lat, pf.area.lon, pf.area.name, pf.area.radius_km, pf.area.size, {
        isPeak: primaryKind !== null,
        primaryKind,
        skipPrebake: primaryKind !== 'summit',
      })
      setOverlays(pf.overlays)
      setLayer(pf.layer)
    } catch (e) {
      showError(e)
    }
  }

  const openExportDialog = () => {
    // Fresh dialog state on every open; pre-check the layer on screen
    setExportLayerIds(layer !== 'shaded' ? [layer] : [])
    setExportQuality('phone')
    setExportFormat('web')
    setExportDialog(true)
  }

  const toggleExportLayer = (id: string) => {
    setExportLayerIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    )
  }

  const exportPage = async () => {
    const hfNow = activeHf
    if (!meta || !center || !hfNow) return
    setExportDialog(false)
    setBusy(exportFormat === 'epub' ? 'Building ePub...' : 'Building web page...')
    try {
      const exportOpts = {
        meta,
        center,
        heights: hfNow.data,
        overlays,
        landmarks,
        labels: { peaks: showPeaks, passes: showPasses },
        layerIds: exportLayerIds,
        gridTarget: exportQuality === 'full' ? meta.width : 1024,
        textureSize: 2048,
        units,
        exaggeration: exag,
        activeLayer: layer,
        textures,
        customLayers,
      }
      if (exportFormat === 'epub') await exportStandaloneEpub(exportOpts)
      else await exportStandaloneHtml(exportOpts)
    } catch (e) {
      showError(e)
    } finally {
      setBusy(null)
    }
  }

  const exportUsdzFile = async () => {
    const hfNow = activeHf
    if (!meta || !center || !hfNow) return
    setBusy('Building 3D/AR model (USDZ)...')
    try {
      await exportUsdz({
        meta,
        center,
        heights: hfNow.data,
        overlays,
        activeLayer: layer,
        textures,
        customLayers,
        exaggeration: exag,
        landmarks,
        labels: { peaks: showPeaks, passes: showPasses },
        units,
      })
    } catch (e) {
      showError(e)
    } finally {
      setBusy(null)
    }
  }

  // ---- my position (offline GPS + manual fallback) ----------------------

  const cancelGps = useCallback(() => {
    ++gpsRequestRef.current
    if (watchIdRef.current !== null && typeof navigator !== 'undefined' && navigator.geolocation) {
      navigator.geolocation.clearWatch(watchIdRef.current)
      watchIdRef.current = null
    }
    setGpsWatching(false)
    setGpsBusy(false)
  }, [])

  const applyGeoPosition = useCallback((pos: GeolocationPosition) => {
    setGpsBusy(false)
    setGpsMsg(null)
    setGpsFix({
      lat: pos.coords.latitude,
      lon: pos.coords.longitude,
      accuracyM: Number.isFinite(pos.coords.accuracy) ? pos.coords.accuracy : null,
      altitudeM:
        pos.coords.altitude != null && Number.isFinite(pos.coords.altitude)
          ? pos.coords.altitude
          : null,
      timestamp: pos.timestamp || Date.now(),
      source: 'gps',
    })
  }, [])

  const pingGps = useCallback(() => {
    if (!canGps) {
      setGpsMsg('Browser GPS needs an HTTPS connection - paste coordinates below instead.')
      return
    }
    cancelGps()
    const request = gpsRequestRef.current
    setGpsBusy(true)
    setGpsMsg(null)
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (request === gpsRequestRef.current) applyGeoPosition(pos)
      },
      (err) => {
        if (request !== gpsRequestRef.current) return
        setGpsBusy(false)
        setGpsMsg(formatGpsError(err))
      },
      { enableHighAccuracy: true, timeout: 30000, maximumAge: 10000 },
    )
  }, [applyGeoPosition, canGps, cancelGps])

  const toggleWatchGps = useCallback(() => {
    if (watchIdRef.current !== null) {
      cancelGps()
      setGpsMsg(null)
      return
    }
    if (!canGps) {
      setGpsMsg('Browser GPS needs an HTTPS connection - paste coordinates below instead.')
      return
    }
    const request = ++gpsRequestRef.current
    setGpsBusy(true)
    setGpsMsg(null)
    setGpsWatching(true)
    watchIdRef.current = navigator.geolocation.watchPosition(
      (pos) => {
        if (request === gpsRequestRef.current) applyGeoPosition(pos)
      },
      (err) => {
        if (request !== gpsRequestRef.current) return
        setGpsBusy(false)
        setGpsMsg(formatGpsError(err))
        if (err.code === err.PERMISSION_DENIED) cancelGps()
      },
      { enableHighAccuracy: true, timeout: 30000, maximumAge: 5000 },
    )
  }, [applyGeoPosition, canGps, cancelGps])

  const commitManualHere = useCallback(() => {
    if (!gpsInput.trim()) return
    const parsed = parseLatLon(gpsInput)
    if (!parsed) {
      setGpsMsg('Could not read that. Try "40.2548, -105.6162" or DMS.')
      return
    }
    cancelGps()
    setGpsMsg(null)
    setGpsFix({
      lat: parsed.lat,
      lon: parsed.lon,
      accuracyM: null,
      altitudeM: null,
      timestamp: Date.now(),
      source: 'manual',
    })
  }, [gpsInput, cancelGps])

  const clearGps = useCallback(() => {
    cancelGps()
    setGpsFix(null)
    setGpsMsg(null)
    setGpsInput('')
  }, [cancelGps])

  const onHereToggle = () => {
    if (!gpsOpen) {
      setMobileSheet(null)
      setGpsOpen(true)
      if (canGps && !gpsFix && !gpsBusy) pingGps()
    } else {
      setGpsOpen(false)
    }
  }

  // ---- derived ----------------------------------------------------------

  const classPeaks = useMemo(() => (peakIndex ? peaksOf(peakIndex) : []), [peakIndex])
  const shownPeaks = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return needle ? classPeaks.filter((p) => p.n.toLowerCase().includes(needle)) : classPeaks
  }, [classPeaks, q])

  const toggleIndex = (cls: PeakClass) => {
    setResults([])
    setSearched(false)
    setQ('')
    setPeakIndex((prev) => (prev === cls ? null : cls))
  }

  /**
   * Overlays grouped by importing file; hand-added items have no source
   * and always render first so a freshly added photo or note is never
   * buried under a long waypoint list.
   */
  const grouped = useMemo(() => {
    const order: { source: string | null; items: Overlay[] }[] = []
    const index = new Map<string | null, { source: string | null; items: Overlay[] }>()
    for (const o of overlays) {
      const key = o.source ?? null
      let g = index.get(key)
      if (!g) {
        g = { source: key, items: [] }
        index.set(key, g)
        order.push(g)
      }
      g.items.push(o)
    }
    return [...order.filter((g) => g.source === null), ...order.filter((g) => g.source !== null)]
  }, [overlays])

  const setGroupScale = (source: string, v: number) => {
    setOverlays((prev) =>
      prev.map((o) =>
        o.source === source && (o.kind === 'note' || o.kind === 'photo')
          ? { ...o, scale: v }
          : o,
      ),
    )
  }

  const setGroupWaypointsVisible = (source: string, visible: boolean) => {
    setOverlays((prev) =>
      prev.map((o) =>
        o.source === source && o.kind !== 'track' ? { ...o, visible } : o,
      ),
    )
  }

  /** Ballpark size of the standalone export, for the dialog. */
  const exportEstMb = useMemo(() => {
    if (!meta) return 0
    const grid = exportQuality === 'full' ? meta.width : Math.min(1024, meta.width)
    let bytes = VIEWER_BUNDLE_EST_BYTES + estimateHeightsBytes(grid)
    for (const id of exportLayerIds) {
      bytes +=
        id === 'topo'
          ? TEXTURE_EST_BYTES.topo
          : id === 'imagery'
            ? TEXTURE_EST_BYTES.imagery
            : TEXTURE_EST_BYTES.custom
    }
    for (const o of overlays) {
      if (o.kind === 'photo' && o.visible && o.lon != null) {
        bytes += (o.dataUrl.length * 3) / 4
      }
    }
    return bytes / 1e6
  }, [meta, exportQuality, exportLayerIds, overlays])

  const selected = overlays.find((o) => o.id === selectedId) ?? null
  const hf = activeHf
  const elevOf = (lon: number | null, lat: number | null): number | null => {
    if (lon == null || lat == null || !hf) return null
    const sc = hf.sceneFromLonLat(lon, lat)
    return sc ? hf.heightAt(sc[0], sc[1]) : null
  }

  // Memoized: recomputing a long route's stats on every unrelated render
  // (slider drags re-render the whole panel) would be wasted work
  const selectedTrackStats = useMemo(
    () =>
      selected?.kind === 'track'
        ? trackStats(selected.segments, (lon, lat) => {
            if (!hf) return null
            const sc = hf.sceneFromLonLat(lon, lat)
            return sc ? hf.heightAt(sc[0], sc[1]) : null
          })
        : null,
    [selected, hf],
  )

  const hint =
    mode.type === 'place-note'
      ? 'Click the terrain to drop the note. Esc cancels.'
      : mode.type === 'place-photo' || mode.type === 'move'
        ? 'Click the terrain to set the location. Esc cancels.'
        : meta
          ? isCoarsePointer
            ? 'Drag to pan · pinch zoom · 2-finger rotate'
            : 'Drag to pan · right-drag to rotate · scroll to zoom'
          : isMobile
            ? 'Tap Find to search a peak or import a GPX'
            : 'Search for a peak or drop a GPX/KML to build terrain'

  const gpsInBounds =
    gpsFix != null && hf != null && hf.sceneFromLonLat(gpsFix.lon, gpsFix.lat) != null
  const gpsDemElev = gpsFix ? elevOf(gpsFix.lon, gpsFix.lat) : null
  const gpsRefTarget = useMemo(() => {
    if (!gpsFix) return null
    const areaCenter = meta
      ? { lon: meta.lon, lat: meta.lat }
      : center
        ? { lon: center.lon, lat: center.lat }
        : null
    return selectGpsRefTarget(
      landmarks,
      { peaks: showPeaks, passes: showPasses },
      gpsFix,
      areaCenter,
    )
  }, [gpsFix, landmarks, showPeaks, showPasses, meta, center])
  const gpsDistKm =
    gpsFix && gpsRefTarget
      ? distanceKm(gpsFix.lon, gpsFix.lat, gpsRefTarget.lon, gpsRefTarget.lat)
      : null
  const gpsBearing =
    gpsFix && gpsRefTarget
      ? compassPoint(bearingDeg(gpsFix.lon, gpsFix.lat, gpsRefTarget.lon, gpsRefTarget.lat))
      : null

  const trackInput = useRef<HTMLInputElement>(null)
  const centerTrackInput = useRef<HTMLInputElement>(null)
  const photoInput = useRef<HTMLInputElement>(null)
  const tiffInput = useRef<HTMLInputElement>(null)
  const projectInput = useRef<HTMLInputElement>(null)

  // ---- shared section blocks (desktop sidebar + mobile bottom sheets) ---

  const unitsToggleEl = (
    <div className="units-toggle" role="group" aria-label="Units">
      <button
        className={units === 'metric' ? 'on' : ''}
        onClick={() => setUnits('metric')}
      >
        km·m
      </button>
      <button
        className={units === 'imperial' ? 'on' : ''}
        onClick={() => setUnits('imperial')}
      >
        mi·ft
      </button>
    </div>
  )

  const searchAndLocateEl = (
    <>
      <button
        type="button"
        className="gpx-locate-btn"
        title="Pick or drop a GPX, KML, or KMZ file to build and center the terrain around it"
        onClick={() => {
          setPeakIndex(null)
          setResults([])
          setSearched(false)
          centerTrackInput.current?.click()
        }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault()
          e.stopPropagation()
          handleDropFiles(Array.from(e.dataTransfer.files), true)
        }}
      >
        Center on GPX Track
      </button>
      <div className="search-wrap" ref={searchWrapRef}>
        <form onSubmit={onSearch} className="search-row">
          <input
            value={q}
            onChange={(e) => {
              setQ(e.target.value)
              setSearched(false)
            }}
            placeholder={
              peakIndex
                ? 'Filter the list'
                : worldwide
                  ? 'Peak name (worldwide) or "lat, lon"'
                  : 'Peak name or "lat, lon"'
            }
            aria-label="Search for a peak"
          />
          <button type="submit" disabled={searching}>
            {searching ? '...' : 'Find'}
          </button>
        </form>
        <label className="worldwide-row" hidden={!caps}>
          <input
            type="checkbox"
            checked={worldwide}
            onChange={(e) => {
              setWorldwide(e.target.checked)
              setResults([])
              setSearched(false)
            }}
          />
          <span>Search worldwide</span>
        </label>
        {worldwide && (
          <p className="worldwide-note">
            Worldwide search queries komoot's public Photon service instead of
            the bundled USGS index. It is a demo endpoint with no uptime
            guarantee - heavy use is throttled or blocked, and results outside
            the US only get ~30 m elevation anyway. Leave it off unless you
            need a peak beyond the United States.
          </p>
        )}
        <div className="index-row">
          <span className="index-label">Colorado index</span>
          <button
            className={peakIndex === '14' ? 'active' : ''}
            onClick={() => toggleIndex('14')}
          >
            14ers
          </button>
          <button
            className={peakIndex === '13' ? 'active' : ''}
            onClick={() => toggleIndex('13')}
          >
            13ers
          </button>
        </div>
        {(peakIndex !== null || results.length > 0 || (searched && results.length === 0)) && (
          <ul className="results">
            {peakIndex !== null && (
              <>
                <li className="list-head mono">
                  {shownPeaks.length === classPeaks.length
                    ? `${classPeaks.length} peaks`
                    : `${shownPeaks.length} of ${classPeaks.length} peaks`}
                  {peakIndex === '14' ? ' ≥ 14,000 ft' : ' 13,000-13,999 ft'} · USGS GNIS
                </li>
                {shownPeaks.map((p) => (
                  <li key={`${p.n}:${p.lat}`}>
                    <button
                      onClick={() => {
                        setPeakIndex(null)
                        setQ(p.n)
                        void loadAreaAt(p.lat, p.lon, p.n, undefined, undefined, {
                          isPeak: true,
                          primaryKind: 'summit',
                        })
                      }}
                    >
                      <span className="result-name">{p.n}</span>
                      <span className="result-detail">{fmtElev(p.e, units)}</span>
                    </button>
                  </li>
                ))}
                {shownPeaks.length === 0 && (
                  <li className="no-hit">No peaks match that filter.</li>
                )}
              </>
            )}
            {results.map((r, i) => (
              <li key={i}>
                <button
                  onClick={() => {
                    setResults([])
                    setSearched(false)
                    setQ(shortName(r.name))
                    const kind = searchTypeToPrimaryKind(r.type)
                    void loadAreaAt(r.lat, r.lon, shortName(r.name), undefined, undefined, {
                      isPeak: kind !== null,
                      primaryKind: kind,
                      skipPrebake: kind !== 'summit',
                    })
                  }}
                >
                  <span className="result-name">{shortName(r.name)}</span>
                  <span className="result-detail">
                    {r.type} · {r.name.split(',').slice(1, 3).join(',')}
                  </span>
                </button>
              </li>
            ))}
            {searched && results.length === 0 && (
              <li className="no-hit">
                No mountains or terrain features found. Try a peak name, or
                paste "lat, lon".
              </li>
            )}
          </ul>
        )}
      </div>
    </>
  )

  const areaDataEl = meta ? (
    <div className="sheet-block">
      <h2>
        {center?.primaryKind === 'summit'
          ? 'Peak Data'
          : center?.primaryKind === 'pass'
            ? 'Pass Data'
            : 'Area'}
      </h2>
      <div className="sheet-name">{center?.name ?? 'Unnamed area'}</div>
      <div className="mono sheet-line">{formatDMS(meta.lat, meta.lon)}</div>
      <div className="mono sheet-line">
        {meta.dem_source === 'usgs-3dep' ? 'USGS 3DEP lidar/DEM' : 'Terrarium 30 m (non-US)'}
        {' · '}
        {fmtRes(meta.resolution_m, units)}
      </div>
      <HypsoStrip min={meta.min_elev} max={meta.max_elev} units={units} />
    </div>
  ) : null

  const terrainControlsEl = (
    <>
      <label className="field">
        <span>
          Radius <em className="mono">{fmtDistKm(radiusKm, units)}</em>
        </span>
        <input
          type="range"
          min={1}
          max={15}
          step={0.5}
          value={radiusKm}
          onChange={(e) => setRadiusKm(parseFloat(e.target.value))}
        />
      </label>
      <label className="field">
        <span>Grid detail</span>
        <select value={size} onChange={(e) => setSize(parseInt(e.target.value))}>
          {SIZES.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </select>
      </label>
      {center && (
        <button
          className="primary"
          onClick={() =>
            void loadAreaAt(center.lat, center.lon, center.name, radiusKm, size, {
              isPeak: center.isPeak,
              primaryKind: center.primaryKind,
              skipPrebake: center.primaryKind !== 'summit',
            })
          }
        >
          Rebuild terrain
        </button>
      )}
    </>
  )

  const layersControlsEl = (
    <>
      {isMobile && !meta && (
        <div className="empty">
          Load a peak or GPX track in Find first to adjust map layers.
        </div>
      )}
      <div className="layer-list" role="radiogroup" aria-label="Base layer">
        {(
          [
            ['shaded', 'Shaded relief'],
            ['topo', 'USGS topo'],
            ['imagery', 'Satellite (NAIP)'],
          ] as [BaseLayer, string][]
        )
          .concat(customLayers.map((c) => [`custom:${c.id}` as BaseLayer, c.name]))
          .map(([value, label]) => (
            <label key={value} className={layer === value ? 'layer on' : 'layer'}>
              <input
                type="radio"
                name="layer"
                checked={layer === value}
                disabled={!meta}
                onChange={() => setLayer(value)}
              />
              {label}
            </label>
          ))}
      </div>
      {/* Only when a backend actually reported it. A null caps means no
          backend at all, and the upload would have nowhere to go. */}
      {caps?.geotiff === true && (
        <button disabled={!meta} onClick={() => tiffInput.current?.click()}>
          Add GeoTIFF layer
        </button>
      )}
      <label className="field">
        <span>
          Relief <em className="mono">{relief}%</em>
        </span>
        <input
          type="range"
          min={0}
          max={100}
          step={1}
          value={relief}
          disabled={!meta || layer === 'shaded' || layer.startsWith('custom:')}
          onChange={(e) => setRelief(parseInt(e.target.value, 10))}
        />
      </label>
      <label className="field">
        <span>
          Ambient occlusion <em className="mono">{ao}%</em>
        </span>
        <input
          type="range"
          min={0}
          max={100}
          step={1}
          value={ao}
          disabled={!meta || layer === 'shaded' || layer.startsWith('custom:')}
          onChange={(e) => setAo(parseInt(e.target.value, 10))}
        />
      </label>
      {/* Slope and contours are shader-computed from the mesh, not from a
          bake keyed to the base drape, so unlike relief and AO they work
          over a custom GeoTIFF layer too - only the untextured shaded
          layer has nothing to draw them on. */}
      <label className="field">
        <span>
          Slope shading <em className="mono">{slope}%</em>
        </span>
        <input
          type="range"
          min={0}
          max={100}
          step={1}
          value={slope}
          disabled={!meta}
          onChange={(e) => setSlope(parseInt(e.target.value, 10))}
        />
      </label>
      <label className="field">
        <span>Contours</span>
        <select
          value={contours}
          disabled={!meta}
          onChange={(e) => setContours(parseFloat(e.target.value))}
        >
          <option value={0}>Off</option>
          {contourChoices(units).map((c) => (
            <option key={c.label} value={c.meters}>
              {c.label}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        <span>
          Sun direction{' '}
          <em className="mono">
            {compassPoint(sunAz)} · {sunAz}°
          </em>
        </span>
        <input
          type="range"
          min={90}
          max={270}
          step={1}
          value={sunAz}
          disabled={!meta}
          onChange={(e) => setSunAz(parseInt(e.target.value, 10))}
        />
      </label>
      <label className="field">
        <span>
          Sun height <em className="mono">{sunAlt}°</em>
        </span>
        <input
          type="range"
          min={5}
          max={85}
          step={1}
          value={sunAlt}
          disabled={!meta}
          onChange={(e) => setSunAlt(parseInt(e.target.value, 10))}
        />
      </label>
      <div className="label-toggles">
        <span className="label-toggles-head">Labels</span>
        <div className="label-toggles-group">
          <label className="label-check">
            <input
              type="checkbox"
              checked={showPeaks}
              disabled={!meta}
              onChange={(e) => setShowPeaks(e.target.checked)}
            />
            <span>Peaks</span>
          </label>
          <label className="label-check">
            <input
              type="checkbox"
              checked={showPasses}
              disabled={!meta}
              onChange={(e) => setShowPasses(e.target.checked)}
            />
            <span>Passes</span>
          </label>
        </div>
      </div>
    </>
  )

  const tripListEl = (
    <>
      <div className="btn-row">
        <button onClick={() => trackInput.current?.click()}>Tracks</button>
        <button disabled={!meta} onClick={() => photoInput.current?.click()}>
          Photos
        </button>
        <button
          disabled={!meta}
          className={mode.type === 'place-note' ? 'active' : ''}
          onClick={() => startPlacementMode({ type: 'place-note' })}
        >
          Note
        </button>
      </div>
      <a
        className="tool-link"
        href={
          location.pathname.startsWith('/mtnmkr')
            ? '/demos/gpxkit.html'
            : 'https://tgeddes.dev/demos/gpxkit.html'
        }
        target="_blank"
        rel="noopener"
      >
        Trim or simplify a GPX in GPXkit &rarr;
      </a>
      {overlays.length === 0 ? (
        <div className="empty">
          {isMobile
            ? 'Import GPX/KML/KMZ tracks, geotagged photos, or drop trip notes on the terrain.'
            : 'Drop GPX, KML/KMZ, photos, or a GeoTIFF anywhere - a track outside the current area builds new terrain around it.'}
        </div>
      ) : (
        <ul className="data-list">
          {grouped.map((g) => {
            const rows = g.items.map((o) => (
              <li key={o.id} className={o.id === selectedId ? 'selected' : ''}>
                <button
                  className="eye"
                  title={o.visible ? 'Hide' : 'Show'}
                  onClick={() => updateOverlay(o.id, { visible: !o.visible })}
                >
                  {o.visible ? '●' : '○'}
                </button>
                <button className="data-name" onClick={() => setSelectedId(o.id)}>
                  {o.kind === 'track' && (
                    <span className="chip" style={{ background: o.color }} />
                  )}
                  {o.kind === 'photo' && <span className="glyph">▣</span>}
                  {o.kind === 'note' && <span className="glyph">✚</span>}
                  <span className="label">{o.name}</span>
                  {o.kind === 'photo' && o.lon == null && (
                    <span className="unplaced">unplaced</span>
                  )}
                </button>
                <button
                  className="del"
                  title="Remove"
                  onClick={() => {
                    setOverlays((prev) => prev.filter((x) => x.id !== o.id))
                    if (selectedId === o.id) setSelectedId(null)
                  }}
                >
                  ✕
                </button>
              </li>
            ))
            if (g.source === null) return <Fragment key="ungrouped">{rows}</Fragment>
            const waypoints = g.items.filter((o) => o.kind !== 'track') as (
              | NoteOverlay
              | PhotoOverlay
            )[]
            const allWptsVisible =
              waypoints.length > 0 && waypoints.every((o) => o.visible)
            return (
              <Fragment key={`g:${g.source}`}>
                <li className="group-head">
                  {waypoints.length > 0 && (
                    <button
                      className="eye"
                      title={
                        allWptsVisible
                          ? 'Hide all waypoints from this file'
                          : 'Show all waypoints from this file'
                      }
                      onClick={() =>
                        setGroupWaypointsVisible(g.source!, !allWptsVisible)
                      }
                    >
                      {allWptsVisible ? '●' : '○'}
                    </button>
                  )}
                  <span className="group-name">{g.source}</span>
                  {waypoints.length > 0 && (
                    <input
                      type="range"
                      min={0.1}
                      max={2}
                      step={0.05}
                      value={waypoints[0].scale ?? 1}
                      onChange={(e) =>
                        setGroupScale(g.source!, parseFloat(e.target.value))
                      }
                      title="Waypoint marker size"
                      aria-label={`Waypoint marker size for ${g.source}`}
                    />
                  )}
                </li>
                {rows}
              </Fragment>
            )
          })}
        </ul>
      )}
    </>
  )

  const renderOverlayEditor = (item: Overlay) => (
    <>
      {item.kind === 'photo' && (
        <>
          <img
            src={item.dataUrl}
            alt={item.name}
            className="ins-photo"
            title={isCoarsePointer ? 'Tap to enlarge' : 'Click to enlarge'}
            onClick={() => setLightbox(item.dataUrl)}
          />
          <div className="ins-name">{item.name}</div>
          {item.lon != null && item.lat != null ? (
            <div className="mono ins-line">
              {formatDMS(item.lat, item.lon)}
              {elevOf(item.lon, item.lat) != null &&
                ` · ${fmtElev(elevOf(item.lon, item.lat)!, units)}`}
            </div>
          ) : (
            <div className="ins-line">Not placed yet</div>
          )}
          <div className="btn-row">
            <button
              onClick={() =>
                startPlacementMode({
                  type: item.lon == null ? 'place-photo' : 'move',
                  id: item.id,
                })
              }
            >
              {item.lon == null ? 'Place on terrain' : 'Move'}
            </button>
            {item.lon != null && (
              <label className="marker-size" title="Adjust marker size">
                <span>Size</span>
                <input
                  type="range"
                  min={0.1}
                  max={2}
                  step={0.05}
                  value={item.scale ?? 1}
                  onChange={(e) =>
                    updateOverlay(item.id, { scale: parseFloat(e.target.value) })
                  }
                  aria-label="Marker size"
                />
              </label>
            )}
          </div>
        </>
      )}
      {item.kind === 'note' && (
        <>
          <input
            className="ins-title"
            value={item.name}
            onChange={(e) => updateOverlay(item.id, { name: e.target.value })}
          />
          <textarea
            placeholder="Trip report, conditions, beta..."
            value={item.body}
            onChange={(e) => updateOverlay(item.id, { body: e.target.value })}
            rows={isMobile ? 4 : 5}
          />
          <div className="mono ins-line">
            {formatDMS(item.lat, item.lon)}
            {elevOf(item.lon, item.lat) != null &&
              ` · ${fmtElev(elevOf(item.lon, item.lat)!, units)}`}
          </div>
          <div className="btn-row">
            <button onClick={() => startPlacementMode({ type: 'move', id: item.id })}>
              Move
            </button>
            <label className="marker-size" title="Adjust marker size">
              <span>Size</span>
              <input
                type="range"
                min={0.1}
                max={2}
                step={0.05}
                value={item.scale ?? 1}
                onChange={(e) =>
                  updateOverlay(item.id, { scale: parseFloat(e.target.value) })
                }
                aria-label="Marker size"
              />
            </label>
          </div>
        </>
      )}
      {item.kind === 'track' && selectedTrackStats && (
        <>
          <div className="ins-name">{item.name}</div>
          <div className="mono ins-line">
            {fmtDistKm(selectedTrackStats.km, units)}
            {selectedTrackStats.gainM != null &&
              ` · ↑ ${fmtElev(selectedTrackStats.gainM, units)}`}
            {selectedTrackStats.lossM != null &&
              ` · ↓ ${fmtElev(selectedTrackStats.lossM, units)}`}
          </div>
          <div className="mono ins-line">
            {selectedTrackStats.minElev != null &&
              selectedTrackStats.maxElev != null &&
              `low ${fmtElev(selectedTrackStats.minElev, units)} · high ${fmtElev(
                selectedTrackStats.maxElev,
                units,
              )} · `}
            {selectedTrackStats.points} points
          </div>
          <label className="field">
            <span>Color</span>
            <input
              type="color"
              value={item.color}
              onChange={(e) => updateOverlay(item.id, { color: e.target.value })}
            />
          </label>
          <div className="btn-row">
            <button onClick={() => void fitTerrainToOverlays([item], item.name)}>
              Fit terrain to track
            </button>
          </div>
        </>
      )}
    </>
  )

  const offlineSectionEl = (
    <>
      <h2>Offline</h2>
      <p className="offline-note">
        Peaks you open are cached on this device, and your tracks, photos, and
        notes are saved as you go - so a reload with no signal still works.
        On iPhone, use Share &rarr; Add to Home Screen: Safari wipes cached
        data after 7 days without a visit, and home-screen apps are exempt.
        Tap "My Position (GPS)" once while online to grant location
        permission - your phone's GPS chip still works offline with no cell
        signal.
      </p>
      <div className="offline-stat mono">
        {storage?.usageBytes != null
          ? `${fmtBytes(storage.usageBytes)} cached${
              storage.quotaBytes ? ` of ${fmtBytes(storage.quotaBytes)} available` : ''
            }`
          : 'Storage use unavailable'}
        {storage?.persisted ? ' · protected from eviction' : ''}
      </div>
      <div className="btn-row">
        {!storage?.persisted && (
          <button
            onClick={() =>
              void requestPersistence().then(() => storageInfo().then(setStorage))
            }
          >
            Keep offline data
          </button>
        )}
        <button
          onClick={() => {
            void (async () => {
              await clearCachedTerrain()
              await clearSession()
              setStorage(await storageInfo())
            })()
          }}
        >
          Clear cache
        </button>
      </div>
    </>
  )

  const projectSectionEl = (
    <>
      <h2>Project Data</h2>
      <div className="btn-row">
        <button disabled={!meta} onClick={exportProject}>
          Export
        </button>
        <button onClick={() => projectInput.current?.click()}>Import</button>
      </div>
      <h3>Offline Map Export</h3>
      <div className="btn-stack">
        <button
          disabled={!meta}
          onClick={openExportDialog}
          title="Self-contained interactive 3D map (.html for browsers or .epub for Apple Books)"
        >
          Export HTML/EPUB
        </button>
        <button
          disabled={!meta}
          onClick={() => void exportUsdzFile()}
          title="View-only 3D model (.usdz) for Apple AR Quick Look on iPhone, iPad, and Mac"
        >
          Export USDZ (3D/AR)
        </button>
      </div>
      <p className="offline-note">
        HTML/EPUB exports an interactive offline map. USDZ exports a
        view-only 3D model for Apple AR Quick Look (iPhone, iPad, Mac) -
        opens natively with no app, with the active layer and tracks baked
        in.
      </p>
    </>
  )

  // ---- render -----------------------------------------------------------

  return (
    <div
      className={`app${isMobile ? ' app--mobile' : ''}${kbOpen ? ' app--kb' : ''}`}
      style={isMobile && vvh ? ({ '--vvh': `${vvh}px` } as CSSProperties) : undefined}
      onDragOver={(e) => e.preventDefault()}
      onDrop={onDrop}
    >
      {!isMobile && (
        <aside className={panelOpen ? 'panel' : 'panel closed'}>
          <header className="masthead">
            <h1>MtnMkr</h1>
          </header>

          {offline && (
            <div className="banner offline-banner">
              Offline - cached peaks still work. Search and new terrain need a
              connection.
            </div>
          )}
          {updateReady && (
            <div className="banner update-banner">
              <span>A new version is ready.</span>
              <button onClick={applyUpdate}>Reload</button>
            </div>
          )}

          <section>
            <div className="sec-head">
              <h2>Locate</h2>
              {unitsToggleEl}
            </div>
            {searchAndLocateEl}
          </section>

          {areaDataEl && <section className="sheet">{areaDataEl}</section>}

          <section>
            <h2>Terrain</h2>
            {terrainControlsEl}
          </section>

          <section>
            <h2>Layers</h2>
            {layersControlsEl}
          </section>

          <section>
            <h2>Trip data</h2>
            {tripListEl}
          </section>

          <section>{offlineSectionEl}</section>

          <section>{projectSectionEl}</section>

          <footer className="credits mono">
            Elevation USGS 3DEP · Topo and NAIP USGS · Search Photon/OSM · Peak index USGS GNIS
          </footer>
        </aside>
      )}

      <main className="stage">
        <canvas ref={canvasRef} />
        {!isMobile && (
          <button
            className="panel-toggle"
            title={panelOpen ? 'Hide panel' : 'Show panel'}
            aria-label={panelOpen ? 'Hide the side panel' : 'Show the side panel'}
            aria-expanded={panelOpen}
            onClick={() => {
              const next = !panelOpen
              setPanelOpen(next)
              localStorage.setItem('mtnmkr-panel', next ? 'open' : 'closed')
            }}
          >
            {panelOpen ? '◂' : '▸'}
          </button>
        )}
        {isMobile && meta && mode.type === 'idle' && (
          <button
            type="button"
            className="mobile-title-pill"
            title="View terrain details and settings"
            onClick={() => {
              setGpsOpen(false)
              setTerrainSettingsOpen(true)
              setMobileSheet('find')
              setTerrainSettingsRequest((request) => request + 1)
            }}
          >
            {center?.name ?? 'Unnamed area'}
          </button>
        )}
        <button
          className="compass"
          title="Face north"
          aria-label="Face north"
          onClick={() => viewerRef.current?.faceNorth()}
        >
          <div className="rose" ref={roseRef}>
            <svg viewBox="0 0 44 44" aria-hidden="true">
              <circle cx="22" cy="22" r="20" fill="none" stroke="#cdc3ac" strokeWidth="1" />
              {/* E / S / W ticks; north gets the letter */}
              <line x1="37" y1="22" x2="41" y2="22" stroke="#6b5f4d" strokeWidth="1.5" />
              <line x1="22" y1="37" x2="22" y2="41" stroke="#6b5f4d" strokeWidth="1.5" />
              <line x1="3" y1="22" x2="7" y2="22" stroke="#6b5f4d" strokeWidth="1.5" />
              <text
                x="22"
                y="13"
                textAnchor="middle"
                fontSize="12"
                fontFamily="Barlow Semi Condensed, sans-serif"
                fontWeight="700"
                fill="#2a2118"
              >
                N
              </text>
              <polygon
                points="22,15 17,23 27,23"
                fill="#7a4a21"
                stroke="#2a2118"
                strokeWidth="1"
              />
              <polygon
                points="17,23 27,23 22,31"
                fill="#f6f2e8"
                stroke="#2a2118"
                strokeWidth="1"
              />
            </svg>
          </div>
        </button>
        <button
          type="button"
          className={
            gpsBusy
              ? 'here-btn locating'
              : gpsWatching
                ? 'here-btn watching'
                : gpsFix
                  ? 'here-btn has-fix'
                  : 'here-btn'
          }
          title="Show my position on the map (GPS or manual coordinates)"
          aria-label="My Position (GPS)"
          aria-expanded={gpsOpen}
          onClick={onHereToggle}
        >
          <span className="here-glyph" aria-hidden="true">
            ◎
          </span>
          <span>My Position (GPS)</span>
        </button>
        {gpsOpen && (
          <div className="here-panel" role="dialog" aria-label="My position">
            <button
              className="here-close"
              aria-label="Close position panel"
              onClick={() => setGpsOpen(false)}
            >
              ×
            </button>
            <div className="here-title">My position</div>
            {gpsFix ? (
              <div className="here-stat mono">
                <div>{formatDMS(gpsFix.lat, gpsFix.lon)}</div>
                <div>
                  {gpsDemElev != null
                    ? `${fmtElev(gpsDemElev, units)} (DEM)`
                    : gpsFix.altitudeM != null
                      ? `${fmtElev(gpsFix.altitudeM, units)} (GPS)`
                      : 'Elevation unavailable'}
                  {gpsFix.accuracyM != null && ` · ±${fmtElev(gpsFix.accuracyM, units)}`}
                  {' · '}
                  {gpsFix.source === 'gps'
                    ? `GPS ${new Date(gpsFix.timestamp).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}`
                    : 'Manual'}
                </div>
                {gpsDistKm != null && gpsBearing != null && gpsDistKm > 0.02 && gpsRefTarget && (
                  <div className="here-stat-muted">
                    {fmtDistKm(gpsDistKm, units)} {gpsBearing} to {gpsRefTarget.name}
                  </div>
                )}
                {meta ? (
                  gpsInBounds ? (
                    <div className="here-stat-muted">Marked on map</div>
                  ) : (
                    <div className="here-stat-muted">Outside this map</div>
                  )
                ) : (
                  <div className="here-stat-muted">No terrain loaded</div>
                )}
              </div>
            ) : (
              <div className="here-stat here-stat-muted">
                {gpsBusy
                  ? 'Waiting for satellite fix (up to 30 s offline)...'
                  : 'Ping your GPS chip or paste coordinates to mark where you are.'}
              </div>
            )}
            <div className="here-actions">
              {canGps && (
                <>
                  <button className="primary" disabled={gpsBusy} onClick={pingGps}>
                    {gpsBusy ? 'Locating...' : 'Ping GPS'}
                  </button>
                  <button
                    className={gpsWatching ? 'active' : ''}
                    onClick={toggleWatchGps}
                    title="Keep updating position while this screen stays awake"
                  >
                    {gpsWatching ? 'Stop live' : 'Live'}
                  </button>
                </>
              )}
              {gpsFix && gpsInBounds && (
                <button
                  onClick={() => {
                    viewerRef.current?.focusLonLat(gpsFix.lon, gpsFix.lat)
                    setGpsOpen(false)
                  }}
                >
                  Center
                </button>
              )}
              {gpsFix && !gpsInBounds && !offline && (
                <button
                  onClick={() => {
                    setGpsOpen(false)
                    void loadAreaAt(gpsFix.lat, gpsFix.lon, null, undefined, undefined, {
                      isPeak: false,
                      primaryKind: null,
                      skipPrebake: true,
                    })
                  }}
                >
                  Build terrain here
                </button>
              )}
              {gpsFix && <button onClick={clearGps}>Clear</button>}
            </div>
            <div className="here-manual">
              <label className="here-manual-label" htmlFor="here-manual-input">
                Or enter coordinates manually
              </label>
              <div className="here-manual-row">
                <input
                  id="here-manual-input"
                  type="text"
                  value={gpsInput}
                  onChange={(e) => {
                    setGpsInput(e.target.value)
                    if (gpsMsg) setGpsMsg(null)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') commitManualHere()
                  }}
                  placeholder="40.2548, -105.6162"
                />
                <button
                  type="button"
                  disabled={!gpsInput.trim()}
                  onClick={commitManualHere}
                >
                  Set
                </button>
              </div>
            </div>
            {gpsMsg && <div className="here-msg mono">{gpsMsg}</div>}
          </div>
        )}
        {(!isMobile || (!mobileSheet && !gpsOpen && mode.type === 'idle')) && (
          <div className="hud mono">{hint}</div>
        )}
        {isMobile && !mobileSheet && mode.type === 'idle' && (offline || updateReady) && (
          <div className="mobile-banners">
            {offline && (
              <div className="banner offline-banner">
                Offline - cached peaks still work. Search and new terrain need a
                connection.
              </div>
            )}
            {updateReady && (
              <div className="banner update-banner">
                <span>A new version is ready.</span>
                <button onClick={applyUpdate}>Reload</button>
              </div>
            )}
          </div>
        )}
        {busy && (
          <div className="busy" role="status">
            <div className="spinner" />
            <div>{busy}</div>
          </div>
        )}
        {error && (
          <button className="toast" onClick={() => setError(null)}>
            {error}
          </button>
        )}

        {!isMobile && selected && (
          <div className="inspector">{renderOverlayEditor(selected)}</div>
        )}

        {isMobile && mobileSheet && mode.type === 'idle' && (
          <div
            key={mobileSheet}
            ref={mobileSheetElement}
            className={
              mobileSheet === 'layers'
                ? 'mobile-sheet mobile-sheet--layers'
                : 'mobile-sheet'
            }
            role="dialog"
            aria-label={
              mobileSheet === 'find'
                ? 'Find'
                : mobileSheet === 'layers'
                  ? 'Layers'
                  : mobileSheet === 'trip'
                    ? selected
                      ? selected.name
                      : 'Trip'
                    : 'More'
            }
          >
            <div className="mobile-sheet-head">
              {mobileSheet === 'trip' && selected ? (
                <button
                  type="button"
                  className="mobile-sheet-back"
                  onClick={() => setSelectedId(null)}
                >
                  &larr; Trip items
                </button>
              ) : (
                <span className="mobile-sheet-title">
                  {mobileSheet === 'find'
                    ? 'Find'
                    : mobileSheet === 'layers'
                      ? 'Layers'
                      : mobileSheet === 'trip'
                        ? 'Trip'
                        : 'More'}
                </span>
              )}
              <button
                type="button"
                className="mobile-sheet-close"
                onClick={closeMobileSheet}
              >
                Close
              </button>
            </div>
            <div className="mobile-sheet-body">
              {mobileSheet === 'find' && (
                <>
                  {searchAndLocateEl}
                  <div className="mobile-disclosure" ref={terrainSettingsRef}>
                    <button
                      type="button"
                      className="disclosure-btn"
                      aria-expanded={terrainSettingsOpen}
                      onClick={() => setTerrainSettingsOpen((v) => !v)}
                    >
                      <span>Terrain settings</span>
                      <span className="disclosure-meta mono">
                        {meta ? `${fmtDistKm(meta.radius_km, units)} · ${meta.size} ` : ''}
                        {terrainSettingsOpen ? '▴' : '▾'}
                      </span>
                    </button>
                    {terrainSettingsOpen && (
                      <div className="disclosure-body">
                        {areaDataEl}
                        {terrainControlsEl}
                      </div>
                    )}
                  </div>
                </>
              )}
              {mobileSheet === 'layers' && layersControlsEl}
              {mobileSheet === 'trip' &&
                (selected ? (
                  <div className="mobile-editor">{renderOverlayEditor(selected)}</div>
                ) : (
                  tripListEl
                ))}
              {mobileSheet === 'more' && (
                <>
                  <div className="mobile-more-head">
                    <span className="mobile-brand">MtnMkr</span>
                    {unitsToggleEl}
                  </div>
                  {offline && (
                    <div className="banner offline-banner">
                      Offline - cached peaks still work. Search and new terrain need a
                      connection.
                    </div>
                  )}
                  {updateReady && (
                    <div className="banner update-banner">
                      <span>A new version is ready.</span>
                      <button onClick={applyUpdate}>Reload</button>
                    </div>
                  )}
                  <div className="mobile-sheet-sec">{offlineSectionEl}</div>
                  <div className="mobile-sheet-sec">{projectSectionEl}</div>
                  <footer className="credits mono">
                    Elevation USGS 3DEP · Topo and NAIP USGS · Search Photon/OSM · Peak index USGS GNIS
                  </footer>
                </>
              )}
            </div>
          </div>
        )}

        {isMobile &&
          (mode.type !== 'idle' ? (
            <div className="placement-bar" role="status">
              <span className="placement-msg">
                {mode.type === 'place-note'
                  ? 'Tap the terrain to place note'
                  : mode.type === 'place-photo'
                    ? 'Tap the terrain to place photo'
                    : 'Tap the terrain to move pin'}
              </span>
              <button
                type="button"
                className="primary"
                onClick={cancelPlacement}
              >
                Cancel
              </button>
            </div>
          ) : (
            <nav className="mobile-tabbar" aria-label="Map tools">
              <button
                type="button"
                className={mobileSheet === 'find' ? 'on' : ''}
                aria-pressed={mobileSheet === 'find'}
                onClick={() => openMobileSheet('find')}
              >
                Find
              </button>
              <button
                type="button"
                className={mobileSheet === 'layers' ? 'on' : ''}
                aria-pressed={mobileSheet === 'layers'}
                onClick={() => openMobileSheet('layers')}
              >
                Layers
              </button>
              <button
                type="button"
                className={mobileSheet === 'trip' ? 'on' : ''}
                aria-pressed={mobileSheet === 'trip'}
                onClick={() => openMobileSheet('trip')}
              >
                <span>Trip</span>
                {overlays.length > 0 && (
                  <span className="tab-count mono">{overlays.length}</span>
                )}
              </button>
              <button
                type="button"
                className={mobileSheet === 'more' ? 'on' : ''}
                aria-pressed={mobileSheet === 'more'}
                onClick={() => openMobileSheet('more')}
              >
                More
              </button>
            </nav>
          ))}
      </main>

      {lightbox && (
        <div
          className="lightbox"
          role="dialog"
          aria-label="Photo at full size"
          onClick={() => setLightbox(null)}
        >
          <img src={lightbox} alt="" />
        </div>
      )}

      {exportDialog && meta && (
        <div
          className="export-scrim"
          role="dialog"
          aria-label="Export web page"
          onClick={() => setExportDialog(false)}
        >
          <div className="export-dialog" onClick={(e) => e.stopPropagation()}>
            <h2>Export web page</h2>
            <div className="export-caption">
              One self-contained file - works offline, share it anywhere.
            </div>
            <span className="export-label">Format</span>
            <label className="export-check">
              <input
                type="radio"
                name="export-format"
                checked={exportFormat === 'web'}
                onChange={() => setExportFormat('web')}
              />
              Web page (.html) - any browser
            </label>
            <label className="export-check">
              <input
                type="radio"
                name="export-format"
                checked={exportFormat === 'epub'}
                onChange={() => setExportFormat('epub')}
              />
              Apple Books (.epub) - opens on iPhone/iPad
            </label>
            <span className="export-label">Layers</span>
            <div className="export-muted">Shaded relief is always included.</div>
            {(
              [
                ['topo', 'USGS topo'],
                ['imagery', 'Satellite (NAIP)'],
              ] as [string, string][]
            )
              .concat(customLayers.map((c) => [`custom:${c.id}`, c.name]))
              .map(([value, label]) => (
                <label key={value} className="export-check">
                  <input
                    type="checkbox"
                    checked={exportLayerIds.includes(value)}
                    onChange={() => toggleExportLayer(value)}
                  />
                  {label}
                </label>
              ))}
            <span className="export-label">Quality</span>
            <label className="export-check">
              <input
                type="radio"
                name="export-quality"
                checked={exportQuality === 'phone'}
                onChange={() => setExportQuality('phone')}
              />
              Phone-friendly (1024 grid)
            </label>
            {meta.width > 1024 && (
              <>
                <label className="export-check">
                  <input
                    type="radio"
                    name="export-quality"
                    checked={exportQuality === 'full'}
                    onChange={() => setExportQuality('full')}
                  />
                  Full detail ({meta.width} grid)
                </label>
                <div className="export-muted">Larger file, may strain phones.</div>
              </>
            )}
            <div className="mono export-muted">~{exportEstMb.toFixed(1)} MB</div>
            <div className="btn-row">
              <button className="primary" onClick={() => void exportPage()}>
                Export
              </button>
              <button onClick={() => setExportDialog(false)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      <input
        ref={trackInput}
        type="file"
        accept=".gpx,.kml,.kmz"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files) void addTrackFiles(e.target.files)
          e.target.value = ''
        }}
      />
      <input
        ref={centerTrackInput}
        type="file"
        accept=".gpx,.kml,.kmz"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files) void addTrackFiles(e.target.files, { alwaysFit: true })
          e.target.value = ''
        }}
      />
      <input
        ref={photoInput}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files) void addPhotoFiles(e.target.files)
          e.target.value = ''
        }}
      />
      <input
        ref={tiffInput}
        type="file"
        accept=".tif,.tiff"
        hidden
        onChange={(e) => {
          if (e.target.files?.[0]) void addGeoTiff(e.target.files[0])
          e.target.value = ''
        }}
      />
      <input
        ref={projectInput}
        type="file"
        accept=".json"
        hidden
        onChange={(e) => {
          if (e.target.files?.[0]) void importProject(e.target.files[0])
          e.target.value = ''
        }}
      />
    </div>
  )
}

/** Live elevation ramp for the loaded DEM: the sheet legend. */
function HypsoStrip({ min, max, units }: { min: number; max: number; units: Units }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    const draw = () => {
      const dpr = window.devicePixelRatio || 1
      const w = Math.round(canvas.clientWidth * dpr)
      const h = Math.round(canvas.clientHeight * dpr)
      if (w === 0 || h === 0) return
      canvas.width = w
      canvas.height = h
      const ctx = canvas.getContext('2d')!
      const grad = ctx.createLinearGradient(0, 0, w, 0)
      grad.addColorStop(0, '#4A7A52')
      grad.addColorStop(0.35, '#97A567')
      grad.addColorStop(0.6, '#C8B78A')
      grad.addColorStop(0.82, '#9C7B52')
      grad.addColorStop(1, '#EDEAE2')
      ctx.fillStyle = grad
      ctx.fillRect(0, 0, w, h)
      // Ticks in the display unit: every 500 m, or every 1000 ft
      ctx.strokeStyle = 'rgba(42,33,24,0.55)'
      ctx.lineWidth = dpr
      const lo = elevDisplay(min, units)
      const hi = elevDisplay(max, units)
      const step = elevTickStep(units)
      const range = Math.max(hi - lo, 1)
      for (let e = Math.ceil(lo / step) * step; e < hi; e += step) {
        const x = ((e - lo) / range) * w
        ctx.beginPath()
        ctx.moveTo(x, 0)
        ctx.lineTo(x, h * 0.45)
        ctx.stroke()
      }
      ctx.strokeStyle = 'rgba(42,33,24,0.9)'
      ctx.strokeRect(0.5 * dpr, 0.5 * dpr, w - dpr, h - dpr)
    }
    draw()
    const ro = new ResizeObserver(draw)
    ro.observe(canvas)
    return () => ro.disconnect()
  }, [min, max, units])
  return (
    <div className="hypso">
      <canvas ref={ref} />
      <div className="hypso-labels mono">
        <span>{fmtElev(min, units)}</span>
        <span>{fmtElev(max, units)}</span>
      </div>
    </div>
  )
}
