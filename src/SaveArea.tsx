import { useEffect, useState } from 'react'
import type { Map as MapLibreMap } from 'maplibre-gl'
import { checkArea, findOfflineArea, loadSavedAreas, removeSavedAreas, saveArea } from './offlineArea.ts'
import type { AreaState, OfflineArea } from './offlineArea.ts'

type SaveAreaProps = {
  map: MapLibreMap
  latitude: number
  longitude: number
  resortName: string
  onSaved: () => void
}

function hasServiceWorker() {
  return 'serviceWorker' in navigator && navigator.serviceWorker.controller !== null
}

/** Saves the whole ski area on the device, so the map needs hardly any data on the mountain. */
function SaveArea({ map, latitude, longitude, resortName, onSaved }: SaveAreaProps) {
  const [ready, setReady] = useState(hasServiceWorker)
  const [area, setArea] = useState<OfflineArea | null>(null)
  const [state, setState] = useState<AreaState | null>(null)
  const [savedCount, setSavedCount] = useState(0)
  const [removing, setRemoving] = useState(false)
  const [progress, setProgress] = useState<number | null>(null)
  const [message, setMessage] = useState('')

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
    setMessage('')
    findOfflineArea(resortName, latitude, longitude)
      .then(async (found) => {
        const [foundState, saved] = await Promise.all([checkArea(found), loadSavedAreas()])
        if (!current) return
        setArea(found)
        setState(foundState)
        setSavedCount(saved.length)
      })
      // Without the list of areas there is simply no button; the map still works.
      .catch(() => undefined)
    return () => { current = false }
  }, [resortName, latitude, longitude])

  useEffect(() => {
    if (progress === null) return
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [progress])

  if (!ready || !area || !state) return null

  const refresh = async () => {
    setState(await checkArea(area))
    setSavedCount((await loadSavedAreas()).length)
  }
  const save = () => {
    setProgress(0)
    setMessage('')
    saveArea(map, area, setProgress)
      .then(onSaved)
      .catch(() => setMessage('Saving stopped. Try again; it continues where it left off.'))
      .finally(() => {
        setProgress(null)
        void refresh()
      })
  }
  const remove = () => {
    setRemoving(false)
    removeSavedAreas()
      .then(refresh)
      .catch(() => setMessage('The saved map could not be removed.'))
  }

  if (progress !== null) {
    return (
      <div className="map-save-area">
        <progress value={progress} aria-label={`Saving ${area.name}`} />
        <small>Saving {area.name}: {Math.floor(progress * 100)}%. Keep this page open.</small>
      </div>
    )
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
