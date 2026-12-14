import { useRef } from 'react'

export default function Help() {
  const buttonRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useRef<HTMLDialogElement>(null)

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="help-button"
        aria-haspopup="dialog"
        onClick={() => {
          const dialog = dialogRef.current
          if (!dialog) return
          dialog.showModal()
          dialog.scrollTop = 0
        }}
      >
        Help
      </button>
      <dialog
        ref={dialogRef}
        className="help-dialog"
        aria-labelledby="help-title"
        onClose={() => buttonRef.current?.focus()}
        onKeyDown={(e) => {
          // Let Escape close Help without also closing the map's open tools.
          if (e.key === 'Escape') e.stopPropagation()
        }}
      >
        <header className="help-header">
          <h2 id="help-title">MtnMkr field guide</h2>
          <form method="dialog">
            <button type="submit">Close</button>
          </form>
        </header>
        <div className="help-body">
          <section>
            <h3>What you can do</h3>
            <p>
              Explore a mountain or route in 3D. Search for a peak, enter coordinates,
              or build a map around a track you already have. Switch between shaded
              terrain, a topographic map, and aerial photos. Add tracks, photos, and notes
              to see them on the map, and check a track’s distance and elevation gain.
            </p>
          </section>

          <section>
            <h3>Before you lose signal</h3>
            <ol>
              <li>
                <strong>Open your trip area while connected.</strong> Switch to each map
                layer you want to use and wait for it to appear. MtnMkr keeps maps you’ve
                opened on that device and saves your current trip as you go. You can
                still browse those maps and add notes offline. New areas and map layers
                you haven’t opened need a connection.
              </li>
              <li>
                <strong>Try My Position (GPS) and allow location access.</strong> A phone
                can get your position without cell service, but it may take longer. Your
                position appears on the map only if you’re inside the area it covers.
                You can also enter coordinates by hand.
              </li>
              <li>
                <strong>Save a separate copy and try it offline.</strong> Your browser can
                free up space by removing saved maps. On iPhone, you can use Safari’s
                Share menu to add MtnMkr to your Home Screen. Open it from that icon to
                prepare your map. Try reloading in airplane mode on the device you’ll
                bring, and open your exported file there too.
              </li>
            </ol>
          </section>

          <section>
            <h3>Which export should I use?</h3>
            <p>
              With a map loaded, find the export buttons under <strong>Project Data</strong>{' '}
              (in <strong>More</strong> on phones). Export before you leave so all the
              layers you choose are available. To include later changes, export again.
            </p>
            <dl>
              <dt>Interactive offline map (HTML or EPUB)</dt>
              <dd>
                Choose <strong>Export HTML/EPUB</strong> to save a separate map with the
                layers you select, visible tracks and notes, and photos you’ve placed and
                left visible. Use HTML in a computer browser or EPUB in Apple Books on
                iPhone or iPad. The Apple Files preview won’t run the HTML map.
                Choose <strong>Phone-friendly</strong> for a smaller file. These files open
                without a connection. To mark your location in a downloaded map, enter
                coordinates by hand.
              </dd>
              <dt>View-only 3D model (USDZ)</dt>
              <dd>
                Choose <strong>Export USDZ (3D/AR)</strong> to look around the terrain in
                Apple’s Quick Look preview. It shows the map layer you’re using, visible
                tracks, and pins as markers. You can’t switch layers, open notes or
                photos, or see your position.
              </dd>
              <dt>Editable project backup</dt>
              <dd>
                Use <strong>Export</strong> under Project Data to save your trip and bring
                it back with <strong>Import</strong>. This saves the area details, tracks,
                photos, and notes, but doesn’t include the mountain map itself. Plan to
                be online when you import it.
              </dd>
            </dl>
          </section>

          <section>
            <h3>Where it helps in the field</h3>
            <p>
              Use it at the trailhead to preview climbs and descents, or at a junction
              or viewpoint to compare the ridges and valleys you see with a route you
              already brought. For navigation, carry a trusted offline map or a paper
              map and compass.
            </p>
            <p>
              MtnMkr doesn’t plan a route for you, give turn-by-turn directions, record
              your track, or call for help. Your location can be off, and the map can’t
              tell you about current snow, trail closures, or whether a crossing is safe.
            </p>
          </section>
        </div>
      </dialog>
    </>
  )
}
