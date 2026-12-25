import { useEffect, useRef, useState } from 'react'
import type { Map as MapLibreMap } from 'maplibre-gl'
import { checkArea, findOfflineArea, loadSavedAreas, removeSavedAreas, saveArea } from './offlineArea.ts'
import type { AreaState, OfflineArea } from './offlineArea.ts'

type SaveAreaProps = {
  map: MapLibreMap
  latitude: number
  longitude: number
  resortName: string
  onAreasChange: () => void
}

function hasServiceWorker() {
  return 'serviceWorker' in navigator && navigator.serviceWorker.controller !== null
}

/** Saves the whole ski area on the device, so the map needs hardly any data on the mountain. */
function SaveArea({ map, latitude, longitude, resortName, onAreasChange }: SaveAreaProps) {
  const [ready, setReady] = useState(hasServiceWorker)
  const [area, setArea] = useState<OfflineArea | null>(null)
  const [state, setState] = useState<AreaState | null>(null)
  const [savedCount, setSavedCount] = useState(0)
  const [removing, setRemoving] = useState(false)
  const [progress, setProgress] = useState<{ name: string; share: number } | null>(null)
  const [message, setMessage] = useState('')
  const [checks, setChecks] = useState(0)
  const onAreasChangeRef = useRef(onAreasChange)

  useEffect(() => {
    onAreasChangeRef.current = onAreasChange
  }, [onAreasChange])

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return
    const update = () => setReady(hasServiceWorker())
    navigator.serviceWorker.addEventListener('controllerchange', update)
    return () => navigator.serviceWorker.removeEventListener('controllerchange', update)
  }, [])

  useEffect(() => {
    let current = true
    setArea(null)
    setState(null)
    setRemoving(false)
    findOfflineArea(resortName, latitude, longitude)
      .then(async (found) => {
        const foundState = await checkArea(found)
        const saved = await loadSavedAreas()
        if (!current) return
        onAreasChangeRef.current()
        setArea(found)
        setState(foundState)
        setSavedCount(saved.length)
      })
      // Without the list of areas there is simply no button; the map still works.
      .catch(() => undefined)
    return () => { current = false }
  }, [resortName, latitude, longitude, checks])

  useEffect(() => {
    if (progress === null) return
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [progress])


  if (progress !== null) {
    return (
      <div className="map-save-area">
        <progress value={progress.share} aria-label={`Saving ${progress.name}`} />
        <small>Saving {progress.name}: {Math.floor(progress.share * 100)}%. Keep this page open.</small>
      </div>
    )
  }
  if (!ready || !area || !state) return null

  // Someone can be looking at another area by the time this is done.
  const refresh = () => setChecks((count) => count + 1)
  const save = () => {
    setProgress({ name: area.name, share: 0 })
    setMessage('')
    saveArea(map, area, (share) => setProgress({ name: area.name, share }))
      .catch(() => setMessage(`Saving ${area.name} stopped. Try again; it continues where it left off.`))
      .finally(() => {
        setProgress(null)
        refresh()
      })
  }
  const remove = () => {
    setRemoving(false)
    removeSavedAreas()
      .then(refresh)
      .catch(() => setMessage('The saved map could not be removed.'))
  }

  return (
    <div className="map-save-area">
      {state.status === 'saved' && !removing && (
        <small role="status">
          ✓ {area.name} is saved, also in 3D.{' '}
          <button type="button" onClick={() => setRemoving(true)}>Remove…</button>
        </small>
      )}
      {state.status === 'saved' && removing && (
        <small role="alert">
          {savedCount > 1 ? `Remove all ${savedCount} saved areas?` : `Remove ${area.name}?`} You need internet to save it again.{' '}
          <button type="button" onClick={() => setRemoving(false)}>Keep</button>{' '}
          <button type="button" onClick={remove}>Yes, remove</button>
        </small>
      )}
      {state.status !== 'saved' && (
        <button type="button" className="map-save-button" onClick={save}>
          {state.status === 'none' ? `Save ${area.name}` : `Finish saving ${area.name}`}
          <small>
            {state.status === 'none'
              ? `Whole area in 3D · about ${state.missingMegabytes} MB, use Wi-Fi`
              : `Part of the saved map is missing · about ${state.missingMegabytes} MB`}
          </small>
        </button>
      )}
      {message && <small role="alert">{message}</small>}
    </div>
  )
}

export default SaveArea
