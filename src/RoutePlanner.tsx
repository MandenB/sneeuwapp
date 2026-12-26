import { useEffect, useRef, useState } from 'react'
import { LngLatBounds, Marker } from 'maplibre-gl'
import type { GeoJSONSource, Map as MapLibreMap, MapMouseEvent } from 'maplibre-gl'
import type { FeatureCollection, LineString } from 'geojson'
import { findNearestNode, findRoute, listSteps } from './routing.ts'
import type { MaxDifficulty, Position, Route, RouteArea, RouteNetwork, RouteStep } from './routing.ts'

type RoutePlannerProps = {
  map: MapLibreMap
  onOpenChange: (open: boolean) => void
}

type Stop = { node: number; position: Position; label: string }
type StopName = 'start' | 'end'

const routesUrl = `${import.meta.env.BASE_URL}data/routes/`
const minAreaZoom = 10
const maxTapDistance = 400
const savedPlanKey = 'alpine-report-route'
const maxPlanAgeMs = 12 * 60 * 60 * 1000
const noRoute: FeatureCollection<LineString> = { type: 'FeatureCollection', features: [] }
const difficultyLabels: Record<string, string> = {
  novice: 'novice', easy: 'easy', intermediate: 'intermediate', expert: 'advanced', freeride: 'freeride', unknown: 'difficulty unknown',
}

async function loadJson<T>(file: string): Promise<T> {
  const response = await fetch(`${routesUrl}${file}`)
  if (!response.ok) throw new Error(`Route data returned ${response.status}.`)
  return (await response.json()) as T
}

type SavedPlan = { areaId: string; savedAt: number; stops: Partial<Record<StopName, Position>>; maxDifficulty: MaxDifficulty }

/** The route someone was following, so a refresh on the mountain does not lose it. */
function loadPlan(): SavedPlan | null {
  try {
    const plan = JSON.parse(window.localStorage.getItem(savedPlanKey) ?? 'null') as SavedPlan | null
    return plan && Date.now() - plan.savedAt < maxPlanAgeMs ? plan : null
  } catch {
    return null
  }
}

function storePlan(plan: SavedPlan | null) {
  try {
    if (plan) window.localStorage.setItem(savedPlanKey, JSON.stringify(plan))
    else window.localStorage.removeItem(savedPlanKey)
  } catch {
    // Storage is blocked: the route is then gone after a refresh.
  }
}

function toStop(network: RouteNetwork, position: Position): Stop {
  const { node } = findNearestNode(network, position)
  const [longitude, latitude] = network.nodes[node]
  return { node, position: [longitude, latitude], label: describeNode(network, node) }
}

function isInside({ bounds }: RouteArea, [longitude, latitude]: Position) {
  return latitude >= bounds.south && latitude <= bounds.north && longitude >= bounds.west && longitude <= bounds.east
}

function describeNode(network: RouteNetwork, node: number) {
  const named = network.edges.filter((edge) => edge.name && (edge.from === node || edge.to === node))
  const edge = named.find(({ kind }) => kind === 'lift') ?? named[0]
  if (!edge) return 'Selected point'
  if (edge.kind === 'piste') return `On ${edge.name}`
  return `${edge.from === node ? 'Start' : 'End'} of lift ${edge.name}`
}

function formatDistance(meters: number) {
  return meters < 1000 ? `${Math.round(meters / 10) * 10} m` : `${(meters / 1000).toFixed(1)} km`
}

// Longer than this is through a village, not across the snow between two lifts.
const villageWalkMeters = 200

function describeStep({ kind, type, name, difficulty, length, climb }: RouteStep) {
  if (kind === 'walk') {
    const title = name ? `Walk through ${name}` : length > villageWalkMeters ? 'Walk to the lift' : 'Walk or push'
    return { title, detail: formatDistance(length) }
  }
  if (kind === 'piste') {
    return { title: name || 'Connecting run', detail: `${difficultyLabels[difficulty]} · ${formatDistance(length)}` }
  }
  return {
    title: name || 'Lift',
    detail: `${type.replaceAll('_', ' ')} · ${climb < 0 ? 'ride down' : 'up'} ${Math.abs(climb)} m`,
  }
}

function RoutePlanner({ map, onOpenChange }: RoutePlannerProps) {
  const [areas, setAreas] = useState<RouteArea[]>([])
  const [areaInView, setAreaInView] = useState<RouteArea | null>(null)
  const [openArea, setOpenArea] = useState<RouteArea | null>(null)
  const [network, setNetwork] = useState<RouteNetwork | null>(null)
  const [stops, setStops] = useState<Partial<Record<StopName, Stop>>>({})
  const [picking, setPicking] = useState<StopName | null>(null)
  const [maxDifficulty, setMaxDifficulty] = useState<MaxDifficulty>('all')
  const [route, setRoute] = useState<Route | null>(null)
  const [message, setMessage] = useState('')
  const [locating, setLocating] = useState(false)
  const sessionRef = useRef(0)
  const chooseStopRef = useRef(chooseStop)
  const openRef = useRef(open)

  useEffect(() => {
    // Without the list there is simply no route button; the map itself still works.
    let current = true
    loadJson<RouteArea[]>('index.json')
      .then((loaded) => {
        if (!current) return
        setAreas(loaded)
        const plan = loadPlan()
        const area = plan && loaded.find(({ id }) => id === plan.areaId)
        const { lng, lat } = map.getCenter()
        if (area && isInside(area, [lng, lat])) openRef.current(area, plan)
      })
      .catch(() => setAreas([]))
    return () => { current = false }
  }, [map])

  useEffect(() => {
    const update = () => {
      const { lng, lat } = map.getCenter()
      setAreaInView(map.getZoom() < minAreaZoom ? null : areas.find((area) => isInside(area, [lng, lat])) ?? null)
    }
    update()
    map.on('moveend', update)
    return () => { map.off('moveend', update) }
  }, [areas, map])

  useEffect(() => {
    if (map.getSource('route')) return
    const firstSymbolLayerId = map.getStyle().layers.find((layer) => layer.type === 'symbol')?.id
    map.addSource('route', { type: 'geojson', data: noRoute })
    map.addLayer({
      id: 'route-outline',
      type: 'line',
      source: 'route',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#4a2a00', 'line-width': 9, 'line-opacity': 0.75 },
    }, firstSymbolLayerId)
    map.addLayer({
      id: 'route-line',
      type: 'line',
      source: 'route',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': ['match', ['get', 'kind'], 'lift', '#ffe08a', '#ff9d00'], 'line-width': 5 },
    }, firstSymbolLayerId)
  }, [map])

  useEffect(() => {
    const markers = (['start', 'end'] as const).flatMap((name) => {
      const stop = stops[name]
      if (!stop) return []
      const element = document.createElement('div')
      element.className = `route-marker ${name}`
      element.textContent = name === 'start' ? 'A' : 'B'
      return [new Marker({ element }).setLngLat(stop.position).addTo(map)]
    })
    return () => markers.forEach((marker) => marker.remove())
  }, [map, stops])

  useEffect(() => {
    const { start, end } = stops
    const found = network && start && end ? findRoute(network, start.node, end.node, maxDifficulty) : null
    setRoute(found)
    if (network && start && end) {
      setMessage(found
        ? found.steps.length === 0 ? 'Start and destination are the same point.' : ''
        : maxDifficulty === 'freeride'
          ? 'No route found between these points.'
          : 'No route found with these runs. Try allowing harder runs.')
    }
    const source = map.getSource('route') as GeoJSONSource
    source.setData({
      type: 'FeatureCollection',
      features: (found?.steps ?? []).map(({ kind, points }) => ({
        type: 'Feature', properties: { kind }, geometry: { type: 'LineString', coordinates: points },
      })),
    })
    if (found && found.steps.length > 0) showPoints(found.steps.flatMap(({ points }) => points))
    // Only a new route should move the map.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, network, stops, maxDifficulty])

  useEffect(() => {
    chooseStopRef.current = chooseStop
  })

  useEffect(() => {
    if (!openArea || !network || (!stops.start && !stops.end)) return
    storePlan({
      areaId: openArea.id,
      savedAt: Date.now(),
      stops: { start: stops.start?.position, end: stops.end?.position },
      maxDifficulty,
    })
  }, [openArea, network, stops, maxDifficulty])

  useEffect(() => {
    if (!network || !picking) return
    const pick = (event: MapMouseEvent) => chooseStopRef.current(picking, [event.lngLat.lng, event.lngLat.lat])
    map.on('click', pick)
    map.getCanvas().style.cursor = 'crosshair'
    return () => {
      map.off('click', pick)
      map.getCanvas().style.cursor = ''
    }
  }, [map, network, picking])

  function showPoints(points: Position[]) {
    const bounds = points.reduce((box, point) => box.extend(point), new LngLatBounds(points[0], points[0]))
    const { clientWidth, clientHeight } = map.getCanvas()
    // Keep the route clear of the panel: on the right, or at the bottom on a phone.
    const padding = clientWidth <= 700
      ? { top: 60, right: 40, bottom: clientHeight * 0.48 + 70, left: 40 }
      : { top: 60, right: 330, bottom: 60, left: 60 }
    map.fitBounds(bounds, { padding, pitch: 30, maxZoom: 15 })
  }

  function chooseStop(name: StopName, position: Position) {
    if (!network) return
    const { distance } = findNearestNode(network, position)
    if (distance > maxTapDistance) {
      setMessage('That is too far from a run or lift. Choose a point closer to one.')
      return
    }
    const next = { ...stops, [name]: toStop(network, position) }
    setMessage('')
    setStops(next)
    setPicking(next.start ? next.end ? null : 'end' : 'start')
  }

  function useMyLocation() {
    if (!openArea) return
    if (!('geolocation' in navigator)) {
      setMessage('This browser cannot share your location. Tap your position on the map.')
      return
    }
    const session = sessionRef.current
    setLocating(true)
    setMessage('')
    navigator.geolocation.getCurrentPosition(({ coords }) => {
      if (session !== sessionRef.current) return
      setLocating(false)
      const position: Position = [coords.longitude, coords.latitude]
      if (isInside(openArea, position)) chooseStop('start', position)
      else setMessage(`You are not in ${openArea.name} right now. Tap a start point on the map.`)
    }, () => {
      if (session !== sessionRef.current) return
      setLocating(false)
      setMessage('Your location is not available. Tap your position on the map.')
    }, { enableHighAccuracy: true, timeout: 15_000 })
  }

  function open(area: RouteArea, plan?: SavedPlan) {
    const session = sessionRef.current + 1
    sessionRef.current = session
    setOpenArea(area)
    setPicking('start')
    setMessage('')
    onOpenChange(true)
    loadJson<RouteNetwork>(`${area.id}.json`)
      .then((loaded) => {
        if (session !== sessionRef.current) return
        setNetwork(loaded)
        if (!plan) return
        const { start, end } = plan.stops
        setMaxDifficulty(plan.maxDifficulty)
        setStops({ start: start && toStop(loaded, start), end: end && toStop(loaded, end) })
        setPicking(start ? end ? null : 'end' : 'start')
      })
      .catch(() => { if (session === sessionRef.current) setMessage('The route data could not be loaded. Close this and try again.') })
  }

  function close() {
    storePlan(null)
    sessionRef.current += 1
    setOpenArea(null)
    setNetwork(null)
    setStops({})
    setPicking(null)
    setMessage('')
    setLocating(false)
    onOpenChange(false)
  }

  if (!openArea) {
    return areaInView && (
      <button type="button" className="route-open-button" onClick={() => open(areaInView)}>
        Plan a route
      </button>
    )
  }

  const steps = route ? listSteps(route) : []
  return (
    <section className="route-panel" aria-label={`Route planner for ${openArea.name}`}>
      <header>
        <strong>Route · {openArea.name}</strong>
        <button type="button" className="route-close" aria-label="Close route planner" onClick={close}>×</button>
      </header>
      {(['start', 'end'] as const).map((name) => (
        <button
          type="button"
          key={name}
          className={`route-stop${picking === name ? ' picking' : ''}`}
          aria-pressed={picking === name}
          onClick={() => setPicking(name)}
        >
          <i className={`route-marker ${name}`} aria-hidden="true">{name === 'start' ? 'A' : 'B'}</i>
          <span>
            <small>{name === 'start' ? 'Where you are' : 'Destination'}</small>
            {picking === name
              ? network ? 'Tap a point on the map' : 'Loading…'
              : stops[name]?.label ?? 'Not chosen yet'}
          </span>
        </button>
      ))}
      <div className="route-options">
        <button type="button" disabled={!network || locating} onClick={useMyLocation}>
          {locating ? 'Finding you…' : 'My location'}
        </button>
        <label>
          <span>Runs</span>
          <select value={maxDifficulty} onChange={(event) => setMaxDifficulty(event.target.value as MaxDifficulty)}>
            <option value="all">All runs</option>
            <option value="intermediate">Up to red</option>
            <option value="easy">Only green and blue</option>
            <option value="freeride">Include freeride</option>
          </select>
        </label>
      </div>
      {maxDifficulty === 'freeride' && (
        <p className="route-message">Freeride routes are not groomed and may not be patrolled or secured against avalanches.</p>
      )}
      {message && <p className="route-message" role="status">{message}</p>}
      {route && steps.length > 0 && (
        <>
          <p className="route-summary" role="status">
            <strong>About {route.minutes} min</strong>
            {` · ${route.liftCount} ${route.liftCount === 1 ? 'lift' : 'lifts'} · ${formatDistance(route.pisteLength)} skiing · ${route.descent.toLocaleString()} m down`}
          </p>
          <p className="route-warning">
            <strong>Runs and lifts can be closed.</strong> This route does not check that.{' '}
            <a href={openArea.statusUrl} target="_blank" rel="noreferrer">See what is open today</a>
          </p>
          <ol className="route-steps">
            {steps.map((step, index) => {
              const { title, detail } = describeStep(step)
              return (
                <li key={index}>
                  <button type="button" onClick={() => showPoints(step.points)}>
                    <i className={`route-step-line ${step.kind} ${step.difficulty}`} aria-hidden="true" />
                    <span>{title}<small>{detail}</small></span>
                  </button>
                </li>
              )
            })}
          </ol>
        </>
      )}
      <p className="route-note">
        Planning aid only. Always follow the signs on the mountain.
      </p>
    </section>
  )
}

export default RoutePlanner
