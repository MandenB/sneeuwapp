import { useEffect, useRef, useState } from 'react'
import { LngLat, Marker } from 'maplibre-gl'
import type { GeoJSONSource, Map as MapLibreMap } from 'maplibre-gl'

type Position = { latitude: number; longitude: number; accuracy: number }

type MyLocationProps = {
  map: MapLibreMap
  /** The map is on screen: outside it the location is not followed, to save the battery. */
  active: boolean
  onGoTo: (latitude: number, longitude: number) => void
}

const closeUpZoom = 14
/** Within this distance of the middle of the map, the map keeps moving along. */
const centeredPixels = 60
const followZoom = 12.5

function isCentered(map: MapLibreMap, { latitude, longitude }: Position) {
  if (map.getZoom() < followZoom) return false
  const metersPerPixel = 78271.5 * Math.cos(latitude * Math.PI / 180) / 2 ** map.getZoom()
  return map.getCenter().distanceTo(new LngLat(longitude, latitude)) / metersPerPixel < centeredPixels
}

/** A button that shows a dot where you are. The position stays in the browser. */
function MyLocation({ map, active, onGoTo }: MyLocationProps) {
  const [watching, setWatching] = useState(false)
  const [position, setPosition] = useState<Position | null>(null)
  const [centered, setCentered] = useState(false)
  const [lost, setLost] = useState(false)
  const [message, setMessage] = useState('')
  const centeredRef = useRef(false)
  const onGoToRef = useRef(onGoTo)

  useEffect(() => {
    onGoToRef.current = onGoTo
    centeredRef.current = centered
  }, [onGoTo, centered])

  useEffect(() => {
    if (!watching || !active) return
    let first = true
    const id = navigator.geolocation.watchPosition(({ coords }) => {
      const next = { latitude: coords.latitude, longitude: coords.longitude, accuracy: coords.accuracy }
      setPosition(next)
      setLost(false)
      setMessage('')
      if (first) goTo(map, next, onGoToRef.current)
      else if (centeredRef.current && !map.isMoving()) map.easeTo({ center: [next.longitude, next.latitude], duration: 500 })
      first = false
    }, ({ code }) => {
      if (code === 1) {
        setWatching(false)
        setPosition(null)
        setMessage('Your location is blocked. Allow it for this site in your browser.')
        return
      }
      setLost(true)
      if (first) setMessage('Your location is not found yet. It keeps trying; it works best outside.')
    }, { enableHighAccuracy: true, timeout: 15_000 })
    return () => navigator.geolocation.clearWatch(id)
  }, [map, watching, active])

  useEffect(() => {
    if (!position) {
      setCentered(false)
      return
    }
    const update = () => setCentered(isCentered(map, position))
    if (!map.isMoving()) update()
    map.on('moveend', update)
    return () => { map.off('moveend', update) }
  }, [map, position])

  useEffect(() => {
    if (!position) return
    const element = document.createElement('div')
    element.className = `my-location-dot${lost ? ' lost' : ''}`
    element.setAttribute('aria-label', lost ? 'Your last known location' : 'Your location')
    const marker = new Marker({ element }).setLngLat([position.longitude, position.latitude]).addTo(map)
    return () => { marker.remove() }
  }, [map, position, lost])

  useEffect(() => {
    if (!map.getSource('my-location')) {
      if (!position) return
      map.addSource('my-location', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
      map.addLayer({
        id: 'my-location-accuracy',
        type: 'circle',
        source: 'my-location',
        paint: {
          // A size in meters: twice as many pixels for each zoom level.
          'circle-radius': ['interpolate', ['exponential', 2], ['zoom'], 0, ['get', 'pixelsAtZoom0'], 20, ['*', ['get', 'pixelsAtZoom0'], 2 ** 20]],
          'circle-color': '#1a73e8',
          'circle-opacity': 0.15,
          'circle-pitch-alignment': 'map',
        },
      })
    }
    void (map.getSource('my-location') as GeoJSONSource).setData({
      type: 'FeatureCollection',
      features: position
        ? [{
            type: 'Feature',
            properties: { pixelsAtZoom0: position.accuracy / (78271.5 * Math.cos(position.latitude * Math.PI / 180)) },
            geometry: { type: 'Point', coordinates: [position.longitude, position.latitude] },
          }]
        : [],
    })
  }, [map, position])

  useEffect(() => {
    if (!message) return
    const timer = window.setTimeout(() => setMessage(''), 8_000)
    return () => window.clearTimeout(timer)
  }, [message])

  function handleClick() {
    if (!('geolocation' in navigator)) {
      setMessage('This browser cannot share your location.')
      return
    }
    setMessage('')
    if (watching && position && !centered) {
      goTo(map, position, onGoTo)
      return
    }
    setWatching(!watching)
    setLost(false)
    setPosition(null)
  }

  const label = !watching ? 'Show where I am' : position && !centered ? 'Go to where I am' : 'Hide where I am'
  const state = !watching ? '' : !position ? ' searching' : centered ? ' on centered' : ' on'

  return (
    <>
      <button
        type="button"
        className={`my-location-button${state}`}
        aria-label={label}
        title={label}
        aria-pressed={watching}
        onClick={handleClick}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="12" cy="12" r="6.5" />
          <circle className="middle" cx="12" cy="12" r="2.5" />
          <path d="M12 1.5v4M12 18.5v4M1.5 12h4M18.5 12h4" />
        </svg>
      </button>
      {message && <div className="map-error my-location-message" role="alert">{message}</div>}
    </>
  )
}

function goTo(map: MapLibreMap, { latitude, longitude }: Position, onGoTo: MyLocationProps['onGoTo']) {
  onGoTo(latitude, longitude)
  map.flyTo({ center: [longitude, latitude], zoom: Math.max(map.getZoom(), closeUpZoom), duration: 1200 })
}

export default MyLocation
