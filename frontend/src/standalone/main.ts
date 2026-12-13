// Offline standalone viewer. Boots from the JSON payload inlined in the
// exported html, decodes the heightfield, and drives the shared Viewer
// with vanilla DOM chrome. No React, no network - everything it needs
// ships inside the one file.
import {
  bearingDeg,
  compassPoint,
  distanceKm,
  formatDMS,
  parseLatLon,
  trackStats,
} from '../geo'
import { selectGpsRefTarget } from '../landmarks'
// Base64-inlined into this bundle and spawned from a blob URL, so the
// single-file file:// export keeps cast shadows and ambient occlusion
// without a second file to load. Where blob workers are refused (some
// XHTML/webview hosts), the viewer falls back to the synchronous bake.
import LightingWorker from '../lighting-worker?worker&inline'
import type { Landmark, NoteOverlay, Overlay } from '../types'
import { contourChoices, fmtDistKm, fmtElev, fmtRes, nearestContour, type Units } from '../units'
import { Viewer } from '../viewer'
import { decodeHeights } from './codec'
import { PAYLOAD_SCRIPT_ID, type PayloadLayer, type StandalonePayload } from './payload'
import css from './standalone.css?inline'

// Compass rose copied from the app chrome (App.tsx). The explicit xmlns
// matters: injected via innerHTML in an XHTML document (Apple Books),
// namespace-less svg elements would not render as graphics.
const COMPASS_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 44 44" aria-hidden="true">
  <circle cx="22" cy="22" r="20" fill="none" stroke="#cdc3ac" stroke-width="1" />
  <!-- E / S / W ticks; north gets the letter -->
  <line x1="37" y1="22" x2="41" y2="22" stroke="#6b5f4d" stroke-width="1.5" />
  <line x1="22" y1="37" x2="22" y2="41" stroke="#6b5f4d" stroke-width="1.5" />
  <line x1="3" y1="22" x2="7" y2="22" stroke="#6b5f4d" stroke-width="1.5" />
  <text x="22" y="13" text-anchor="middle" font-size="12" font-family="Barlow Semi Condensed, sans-serif" font-weight="700" fill="#2a2118">N</text>
  <polygon points="22,15 17,23 27,23" fill="#7a4a21" stroke="#2a2118" stroke-width="1" />
  <polygon points="17,23 27,23 22,31" fill="#f6f2e8" stroke="#2a2118" stroke-width="1" />
</svg>`

// Overlay id for the user-entered "you are here" marker. Fixed so setting a
// position twice moves the existing pin instead of stacking new ones.
const HERE_ID = '__here__'

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function boot(): void {
  const app = document.getElementById('app')
  if (!app) return
  // Surface any startup crash as text. Books renders EPUB pages as strict
  // XHTML where more can throw (innerHTML parses as XML), and there is no
  // console to read on an iPhone.
  try {
    bootInner(app)
  } catch (e) {
    app.textContent = `Viewer failed to start (${e instanceof Error ? e.message : String(e)}).`
  }
}

function bootInner(app: HTMLElement): void {
  let payload: StandalonePayload
  let heights: Float32Array
  try {
    // The .html export inlines the payload as a JSON script block; the
    // .epub export ships it as a sibling payload.js that sets a global
    // (XHTML would XML-parse an inline block, so raw & or < would break it)
    const raw = document.getElementById(PAYLOAD_SCRIPT_ID)?.textContent
    const global = (window as { mtnmkrPayload?: StandalonePayload }).mtnmkrPayload
    if (raw) payload = JSON.parse(raw) as StandalonePayload
    else if (global) payload = global
    else throw new Error('payload block not found')
    heights = decodeHeights(payload.heights)
  } catch (e) {
    app.textContent = `Could not read the terrain data embedded in this file (${
      e instanceof Error ? e.message : String(e)
    }).`
    return
  }

  const style = document.createElement('style')
  style.textContent = css
  document.head.appendChild(style)

  let units: Units = payload.units
  let selectedId: string | null = null
  let measure: { lon: number; lat: number } | null = null

  // Unplaced photos (no GPS fix, never placed on the terrain) have
  // nothing to render and nothing useful to show
  const overlays: Overlay[] = payload.overlays.filter(
    (o) => o.kind === 'track' || (o.lon != null && o.lat != null),
  )

  app.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <div class="top-name"></div>
        <div class="top-meta mono"></div>
      </header>
      <main class="stage">
        <canvas></canvas>
        <button class="compass" title="Face north" aria-label="Face north">
          <div class="rose">${COMPASS_SVG}</div>
        </button>
        <button class="here-btn" title="Mark my position (GPS or manual coordinates)" aria-label="My Position"><span class="here-glyph" aria-hidden="true">◎</span><span>My Position</span></button>
        <div class="hud mono">Drag to orbit · pinch to zoom · tap terrain to measure</div>
        <button class="toast" hidden=""></button>
        <div class="card" hidden=""></div>
        <div class="shade-panel" hidden="">
          <button class="shade-close" aria-label="Close">×</button>
          <div class="here-title">Shading</div>
          <label class="shade-row">
            <span>Sun dir</span>
            <input class="sun-az" type="range" min="90" max="270" step="1" aria-label="Sun direction" />
            <span class="shade-val sun-az-val mono"></span>
          </label>
          <label class="shade-row">
            <span>Sun height</span>
            <input class="sun-alt" type="range" min="5" max="85" step="1" aria-label="Sun height above horizon" />
            <span class="shade-val sun-alt-val mono"></span>
          </label>
          <label class="shade-row">
            <span>Ambient</span>
            <input class="ao" type="range" min="0" max="100" step="1" aria-label="Ambient occlusion" />
            <span class="shade-val ao-val mono"></span>
          </label>
          <label class="shade-row">
            <span>Slope</span>
            <input class="slope" type="range" min="0" max="100" step="1" aria-label="Slope-angle shading" />
            <span class="shade-val slope-val mono"></span>
          </label>
          <label class="shade-row">
            <span>Contours</span>
            <select class="contours" aria-label="Contour interval"></select>
          </label>
          <div class="shade-row shade-labels-row" hidden="">
            <span>Labels</span>
            <div class="shade-checks">
              <label class="shade-check">
                <input class="lbl-peaks" type="checkbox" />
                <span>Peaks</span>
              </label>
              <label class="shade-check">
                <input class="lbl-passes" type="checkbox" />
                <span>Passes</span>
              </label>
            </div>
          </div>
        </div>
        <div class="here-panel" hidden="">
          <button class="here-close" aria-label="Close">×</button>
          <div class="here-title">Mark my position</div>
          <p class="here-help">
            Paste coordinates from your phone's compass or map app. Decimal or
            degrees-minutes-seconds both work.
          </p>
          <input class="here-input" type="text" inputmode="text"
                 placeholder="40.2548, -105.6162" aria-label="Coordinates" />
          <div class="here-actions">
            <button class="here-set">Place</button>
            <button class="here-gps" hidden="">Use GPS</button>
            <button class="here-clear" hidden="">Clear</button>
          </div>
          <div class="here-msg mono"></div>
        </div>
      </main>
      <footer class="bottombar">
        <div class="layers"></div>
        <label class="exag">
          <span class="exag-name">Relief</span>
          <input type="range" min="0" max="100" step="1" aria-label="Relief shading strength" />
          <span class="exag-val mono"></span>
        </label>
        <button class="shade-btn">Shading</button>
        <div class="foot mono"></div>
      </footer>
      <div class="lightbox" hidden=""><img alt="Photo at full size" /></div>
    </div>
  `

  const $ = (sel: string): HTMLElement => app.querySelector(sel) as HTMLElement
  const canvas = app.querySelector('canvas') as HTMLCanvasElement
  const rose = $('.rose')
  const card = $('.card')
  const toast = $('.toast') as HTMLButtonElement
  const lightbox = $('.lightbox')
  const lightboxImg = lightbox.querySelector('img') as HTMLImageElement
  const layersEl = $('.layers')
  const exagInput = $('.exag input') as HTMLInputElement
  const exagVal = $('.exag-val')

  // Apple Books wraps the page in its own pan/zoom scroll view that runs
  // native gestures in parallel with ours; touch-action alone does not
  // stop it. Cancelling touch and WebKit gesture events that target the
  // canvas keeps orbit and pinch inside the 3D stage. Pointer events (all
  // the viewer uses) still fire; other controls keep native behavior.
  for (const type of ['touchstart', 'touchmove']) {
    document.addEventListener(
      type,
      (e) => {
        if (e.target === canvas) e.preventDefault()
      },
      { passive: false },
    )
  }
  for (const type of ['gesturestart', 'gesturechange', 'gestureend']) {
    document.addEventListener(type, (e) => {
      if (e.target === canvas) e.preventDefault()
    })
  }

  // ---- static chrome ----------------------------------------------------

  $('.top-name').textContent = payload.center.name ?? 'Terrain'
  const demSource = payload.area.dem_source === 'usgs-3dep' ? 'USGS 3DEP' : 'Terrarium'
  function renderTopMeta(): void {
    $('.top-meta').textContent = [
      formatDMS(payload.center.lat, payload.center.lon),
      demSource,
      fmtRes(payload.area.resolution_m, units),
    ].join(' · ')
  }
  renderTopMeta()

  const exported = new Date(payload.generated)
  $('.foot').textContent = `${payload.attribution} · Exported ${
    isNaN(exported.getTime()) ? payload.generated : exported.toLocaleDateString()
  }`

  let toastTimer = 0
  function showToast(msg: string): void {
    toast.textContent = msg
    toast.hidden = false
    window.clearTimeout(toastTimer)
    toastTimer = window.setTimeout(() => {
      toast.hidden = true
    }, 6000)
  }
  toast.addEventListener('click', () => {
    toast.hidden = true
  })

  // ---- viewer -----------------------------------------------------------

  const viewer = new Viewer(canvas, {
    onPickTerrain: (lon, lat) => {
      measure = { lon, lat }
      if (selectedId) {
        selectedId = null
        viewer.setOverlays(overlays, null)
      }
      renderCard()
    },
    onSelectOverlay: (id) => {
      if (id) measure = null
      selectedId = id
      viewer.setOverlays(overlays, selectedId)
      renderCard()
    },
    onHeadingChange: (roseDeg) => {
      // Direct DOM write - this fires from the render loop
      rose.style.transform = `rotate(${roseDeg}deg)`
    },
  }, {
    lightingWorker: () => new LightingWorker(),
  })

  viewer.setTerrain(payload.area, heights)
  // Fixed at export time - the app pins exaggeration at 1x now, but older
  // project exports may carry another value and should look as they did
  viewer.setExaggeration(payload.exaggeration)
  viewer.setOverlays(overlays, null)

  // Projected landmarks: new exports embed resolved summits & passes; legacy
  // v1 exports fall back to a single summit or area high-point marker.
  const hf = viewer.hf!
  const landmarks: Landmark[] =
    payload.landmarks != null
      ? payload.landmarks
      : (() => {
          const isNamed = payload.center.name != null
          const hp = isNamed
            ? hf.summitFrom(payload.center.lon, payload.center.lat)
            : hf.highPoint()
          return [
            {
              id: `legacy:${payload.center.name ?? 'high'}`,
              name: payload.center.name ?? '',
              kind: 'summit' as const,
              lon: hp.lon,
              lat: hp.lat,
              elev: hp.elev,
              primary: isNamed,
              priority: 1_000_000,
            },
          ]
        })()
  let showPeaks = payload.labels?.peaks ?? true
  let showPasses = payload.labels?.passes ?? true
  function renderLandmarks(): void {
    viewer.setLabelVisibility({ peaks: showPeaks, passes: showPasses })
    viewer.setLandmarks(landmarks, (m) => fmtElev(m, units))
  }
  renderLandmarks()

  // ---- layers -----------------------------------------------------------

  function applyLayer(layer: PayloadLayer): void {
    if (layer.kind === 'texture' && layer.dataUrl) {
      // Relief, AO, and the online zoom-detail patch key off which base
      // drape is showing; custom layers pass null and get shader features
      // (slope, contours) only, same as the app
      viewer.setDrapeKind(
        layer.id === 'topo' || layer.id === 'imagery' ? layer.id : null,
      )
      viewer
        .setTextureUrl(layer.dataUrl)
        .catch(() => showToast(`Could not load the ${layer.name} layer`))
    } else {
      viewer.setShaded()
      viewer.setDrapeKind(null)
    }
    for (const b of layersEl.querySelectorAll('button')) {
      b.classList.toggle('active', b.dataset.id === layer.id)
    }
  }
  for (const layer of payload.layers) {
    const b = el('button', undefined, layer.name)
    b.dataset.id = layer.id
    b.addEventListener('click', () => applyLayer(layer))
    layersEl.appendChild(b)
  }
  const initialLayer =
    payload.layers.find((l) => l.id === payload.initialLayer) ??
    payload.layers.find((l) => l.kind === 'shaded')
  if (initialLayer) applyLayer(initialLayer)
  else viewer.setShaded()

  // ---- relief + shading -------------------------------------------------

  let relief = 35
  exagInput.value = String(relief)
  function applyRelief(): void {
    exagVal.textContent = `${relief}%`
    viewer.setReliefStrength(relief / 100)
  }
  exagInput.addEventListener('input', () => {
    relief = parseInt(exagInput.value, 10)
    applyRelief()
  })
  applyRelief()

  const shadePanel = $('.shade-panel')
  const sunAzInput = $('.sun-az') as HTMLInputElement
  const sunAltInput = $('.sun-alt') as HTMLInputElement
  const aoInput = $('.ao') as HTMLInputElement
  const slopeInput = $('.slope') as HTMLInputElement
  const contourSelect = $('.contours') as HTMLSelectElement
  const labelsRow = $('.shade-labels-row')
  const peaksCheck = $('.lbl-peaks') as HTMLInputElement
  const passesCheck = $('.lbl-passes') as HTMLInputElement

  if (landmarks.length > 0) {
    labelsRow.hidden = false
    peaksCheck.checked = showPeaks
    passesCheck.checked = showPasses
    peaksCheck.addEventListener('change', () => {
      showPeaks = peaksCheck.checked
      viewer.setLabelVisibility({ peaks: showPeaks, passes: showPasses })
      renderCard()
    })
    passesCheck.addEventListener('change', () => {
      showPasses = passesCheck.checked
      viewer.setLabelVisibility({ peaks: showPeaks, passes: showPasses })
      renderCard()
    })
  }

  let sunAz = 135
  let sunAlt = 45
  let ao = 40
  let slope = 0
  let contourM = 0
  sunAzInput.value = String(sunAz)
  sunAltInput.value = String(sunAlt)
  aoInput.value = String(ao)
  slopeInput.value = String(slope)

  function applyShading(): void {
    $('.sun-az-val').textContent = `${compassPoint(sunAz)} ${sunAz}°`
    $('.sun-alt-val').textContent = `${sunAlt}°`
    $('.ao-val').textContent = `${ao}%`
    $('.slope-val').textContent = `${slope}%`
    viewer.setSunPosition(sunAz, sunAlt)
    viewer.setAoStrength(ao / 100)
    viewer.setSlopeShading(slope / 100)
    viewer.setContourInterval(contourM)
  }

  function renderContourOptions(): void {
    contourSelect.replaceChildren()
    const off = el('option', undefined, 'Off')
    off.value = '0'
    contourSelect.appendChild(off)
    for (const c of contourChoices(units)) {
      const o = el('option', undefined, c.label)
      o.value = String(c.meters)
      contourSelect.appendChild(o)
    }
    contourSelect.value = String(contourM)
  }
  renderContourOptions()

  sunAzInput.addEventListener('input', () => {
    sunAz = parseInt(sunAzInput.value, 10)
    applyShading()
  })
  sunAltInput.addEventListener('input', () => {
    sunAlt = parseInt(sunAltInput.value, 10)
    applyShading()
  })
  aoInput.addEventListener('input', () => {
    ao = parseInt(aoInput.value, 10)
    applyShading()
  })
  slopeInput.addEventListener('input', () => {
    slope = parseInt(slopeInput.value, 10)
    applyShading()
  })
  contourSelect.addEventListener('change', () => {
    contourM = parseFloat(contourSelect.value)
    applyShading()
  })
  applyShading()

  ;($('.shade-btn') as HTMLButtonElement).addEventListener('click', () => {
    shadePanel.hidden = !shadePanel.hidden
  })
  ;($('.shade-close') as HTMLButtonElement).addEventListener('click', () => {
    shadePanel.hidden = true
  })

  const compassBtn = $('.compass') as HTMLButtonElement
  compassBtn.addEventListener('click', () => viewer.faceNorth())

  // ---- cards ------------------------------------------------------------

  function elevAt(lon: number, lat: number): number | null {
    const sc = viewer.hf?.sceneFromLonLat(lon, lat)
    return sc ? viewer.hf!.heightAt(sc[0], sc[1]) : null
  }

  function closeCard(): void {
    measure = null
    if (selectedId) {
      selectedId = null
      viewer.setOverlays(overlays, null)
    }
    renderCard()
  }

  function unitsToggle(): HTMLElement {
    const wrap = el('div', 'units-toggle')
    for (const u of ['metric', 'imperial'] as const) {
      const b = el('button', units === u ? 'on' : undefined, u === 'metric' ? 'm' : 'ft')
      b.addEventListener('click', () => {
        if (units === u) return
        units = u
        // Keep the drawn interval and the select's label in agreement:
        // snap to the nearest choice the new unit system offers
        contourM = contourM > 0 ? nearestContour(contourM, u) : 0
        renderContourOptions()
        applyShading()
        renderTopMeta()
        renderLandmarks()
        renderCard()
      })
      wrap.appendChild(b)
    }
    return wrap
  }

  function coordLine(lon: number, lat: number): HTMLElement {
    const elev = elevAt(lon, lat)
    return el(
      'div',
      'card-line mono',
      formatDMS(lat, lon) + (elev != null ? ` · ${fmtElev(elev, units)}` : ''),
    )
  }

  function renderCard(): void {
    card.replaceChildren()
    const ov = selectedId ? overlays.find((o) => o.id === selectedId) : undefined
    if (!ov && !measure) {
      card.hidden = true
      return
    }
    card.hidden = false

    const close = el('button', 'card-close', '×')
    close.setAttribute('aria-label', 'Close')
    close.addEventListener('click', closeCard)
    card.appendChild(close)

    if (ov) {
      card.appendChild(el('div', 'card-name', ov.name))
      if (ov.id === HERE_ID && ov.kind === 'note') {
        card.appendChild(coordLine(ov.lon, ov.lat))
        // Derived here rather than stored, so unit and class toggles update it
        const target = selectGpsRefTarget(
          landmarks,
          { peaks: showPeaks, passes: showPasses },
          { lon: ov.lon, lat: ov.lat },
          { lon: payload.area.lon, lat: payload.area.lat },
        )
        if (target) {
          const d = distanceKm(ov.lon, ov.lat, target.lon, target.lat)
          if (d > 0.02) {
            const b = compassPoint(bearingDeg(ov.lon, ov.lat, target.lon, target.lat))
            card.appendChild(
              el('div', 'card-line mono', `${fmtDistKm(d, units)} ${b} to ${target.name}`),
            )
          }
        }
        card.appendChild(unitsToggle())
      } else if (ov.kind === 'photo') {
        const img = el('img', 'card-photo')
        img.src = ov.dataUrl
        img.alt = ov.name
        img.title = 'Tap to enlarge'
        img.addEventListener('click', () => openLightbox(ov.dataUrl))
        card.appendChild(img)
        if (ov.lon != null && ov.lat != null) card.appendChild(coordLine(ov.lon, ov.lat))
      } else if (ov.kind === 'note') {
        if (ov.body) card.appendChild(el('div', 'card-body', ov.body))
        card.appendChild(coordLine(ov.lon, ov.lat))
      } else {
        const stats = trackStats(ov.segments, (lon, lat) => elevAt(lon, lat))
        const parts = [fmtDistKm(stats.km, units)]
        if (stats.gainM != null) parts.push(`↑ ${fmtElev(stats.gainM, units)}`)
        if (stats.lossM != null) parts.push(`↓ ${fmtElev(stats.lossM, units)}`)
        card.appendChild(el('div', 'card-line mono', parts.join(' · ')))
        const detail: string[] = []
        if (stats.minElev != null && stats.maxElev != null) {
          detail.push(`low ${fmtElev(stats.minElev, units)}`, `high ${fmtElev(stats.maxElev, units)}`)
        }
        detail.push(`${stats.points} points`)
        card.appendChild(el('div', 'card-line mono', detail.join(' · ')))
      }
    } else if (measure) {
      card.appendChild(el('div', 'card-name', 'Measured point'))
      card.appendChild(el('div', 'card-line mono', formatDMS(measure.lat, measure.lon)))
      const elev = elevAt(measure.lon, measure.lat)
      if (elev != null) card.appendChild(el('div', 'card-elev', fmtElev(elev, units)))
      card.appendChild(unitsToggle())
    }
  }

  // ---- my position ------------------------------------------------------
  //
  // Typed, not sensed. navigator.geolocation needs a secure context, and a
  // file:// page (the whole point of this export) is not one - so on a phone
  // opened from Files, AirDrop, or Books there is no GPS to read. Entering
  // coordinates from the phone's own compass app works everywhere and needs
  // no permission. The GPS button below appears only when the page happens
  // to be served over https, where the API does work.

  const hereBtn = $('.here-btn') as HTMLButtonElement
  const herePanel = $('.here-panel')
  const hereInput = $('.here-input') as HTMLInputElement
  const hereMsg = $('.here-msg')
  const hereClear = $('.here-clear') as HTMLButtonElement
  const hereGps = $('.here-gps') as HTMLButtonElement

  function hereOverlay(): NoteOverlay | undefined {
    return overlays.find((o) => o.id === HERE_ID) as NoteOverlay | undefined
  }

  function setHere(lon: number, lat: number): boolean {
    // Outside the exported tile there is no terrain to pin it to
    if (!viewer.hf?.sceneFromLonLat(lon, lat)) return false
    const existing = hereOverlay()
    if (existing) {
      existing.lon = lon
      existing.lat = lat
    } else {
      overlays.push({
        id: HERE_ID,
        kind: 'note',
        name: 'My position',
        visible: true,
        lon,
        lat,
        // Body is derived at render time so it tracks the units toggle
        body: '',
        color: '#B0413E',
      })
    }
    selectedId = HERE_ID
    measure = null
    viewer.setOverlays(overlays, selectedId)
    renderCard()
    hereClear.hidden = false
    return true
  }

  let gpsRequest = 0

  function clearHere(): void {
    ++gpsRequest
    const i = overlays.findIndex((o) => o.id === HERE_ID)
    if (i >= 0) overlays.splice(i, 1)
    if (selectedId === HERE_ID) selectedId = null
    viewer.setOverlays(overlays, selectedId)
    renderCard()
    hereClear.hidden = true
    hereMsg.textContent = ''
    hereInput.value = ''
  }

  function openHere(): void {
    herePanel.hidden = false
    hereClear.hidden = !hereOverlay()
    hereInput.focus()
  }

  hereBtn.addEventListener('click', () => {
    if (herePanel.hidden) openHere()
    else herePanel.hidden = true
  })
  ;($('.here-close') as HTMLButtonElement).addEventListener('click', () => {
    herePanel.hidden = true
  })

  function commitHere(): void {
    const parsed = parseLatLon(hereInput.value)
    if (!parsed) {
      hereMsg.textContent = 'Could not read that. Try "40.2548, -105.6162".'
      return
    }
    ++gpsRequest
    if (!setHere(parsed.lon, parsed.lat)) {
      hereMsg.textContent = 'That point is outside this map.'
      return
    }
    hereMsg.textContent = ''
    herePanel.hidden = true
  }

  ;($('.here-set') as HTMLButtonElement).addEventListener('click', commitHere)
  hereInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') commitHere()
  })
  hereClear.addEventListener('click', clearHere)

  // Only offered where it can actually work: https, not file://
  if (window.isSecureContext && navigator.geolocation) {
    hereGps.hidden = false
    hereGps.addEventListener('click', () => {
      const request = ++gpsRequest
      hereMsg.textContent = 'Locating…'
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          if (request !== gpsRequest) return
          if (setHere(pos.coords.longitude, pos.coords.latitude)) {
            hereMsg.textContent = ''
            herePanel.hidden = true
          } else {
            hereMsg.textContent = 'You are outside this map.'
          }
        },
        (err) => {
          if (request !== gpsRequest) return
          hereMsg.textContent = `GPS unavailable (${err.message}).`
        },
        { enableHighAccuracy: true, timeout: 30000, maximumAge: 10000 },
      )
    })
  }

  // ---- lightbox ---------------------------------------------------------

  function openLightbox(url: string): void {
    lightboxImg.src = url
    lightbox.hidden = false
  }
  lightbox.addEventListener('click', () => {
    lightbox.hidden = true
  })

  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return
    if (!lightbox.hidden) lightbox.hidden = true
    else if (!card.hidden) closeCard()
  })
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot)
} else {
  boot()
}
