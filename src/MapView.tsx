import { useEffect, useRef, useState } from 'react'
import { LngLat, Map as MapLibreMap, Marker, NavigationControl, Popup, setWorkerUrl } from 'maplibre-gl'
import type { ExpressionSpecification, GeoJSONSource, VectorTileSource } from 'maplibre-gl'
import type { Feature, FeatureCollection, Polygon } from 'geojson'
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url'
import 'maplibre-gl/dist/maplibre-gl.css'
import { findFood, loadPlacesVisible, openFoodPopup, placeIcons, reloadFood, showPlaces, storePlacesVisible } from './foodLayer.ts'
import type { PlaceLayer } from './foodLayer.ts'
import MyLocation from './MyLocation.tsx'
import RoutePlanner from './RoutePlanner.tsx'
import SaveArea from './SaveArea.tsx'
import { isInSavedArea, loadSavedAreas, readSavedAreas, terrainMaxZoom, terrainTiles } from './offlineArea.ts'
import { skiRunsMaxZoom, skiRunsMinZoom, skiRunsTiles } from './skiRuns.ts'

setWorkerUrl(workerUrl)

export type SkiArea = {
  name: string
  latitude: number
  longitude: number
}

type MapViewProps = {
  onSelectArea: (area: SkiArea) => Promise<void>
  active: boolean
  latitude: number
  longitude: number
  resortName: string
  /** Goes up each time the map should fly back to the resort. */
  focusRequest: number
}

type SlopeFeatureProperties = {
  slopeDegrees: number
  slopeClass: 'gentle' | 'moderate' | 'steep' | 'very-steep'
}

type LoadState = 'loading' | 'ready' | 'failed'

type SlopeFeatureCollection = FeatureCollection<Polygon, SlopeFeatureProperties>

const emptySlopeFeatures: SlopeFeatureCollection = { type: 'FeatureCollection', features: [] }
const skiAreasUrl = `${import.meta.env.BASE_URL}data/ski-areas.geojson`
const skiLinesMinZoom = 8
const freerideColor = '#e0368c'
const pisteColor: ExpressionSpecification = [
  'match',
  ['get', 'difficulty'],
  'novice', '#27864b',
  'easy', '#287cc2',
  'intermediate', '#d94b43',
  'expert', '#343a35',
  'freeride', freerideColor,
  '#c98432',
]
const liftLabel: ExpressionSpecification = [
  'case',
  ['==', ['get', 'name'], ''], ['get', 'liftType'],
  ['concat', ['get', 'name'], '\n', ['get', 'liftType']],
]
const skiAreaLayerIds = ['ski-area-dots', 'ski-area-names']
const alpsBounds: [[number, number], [number, number]] = [[5, 43.7], [16.2, 48.1]]
const dataSaverStorageKey = 'alpine-report-save-data'
const minAreaZoom = 9
const firstRetryMs = 5_000
const maxRetryMs = 60_000
const stuckMs = 12_000
const maxTerrainPitch = 85

/** Off until someone turns it on. */
function loadDataSaver(): boolean {
  try {
    return window.localStorage.getItem(dataSaverStorageKey) === 'on'
  } catch {
    // Storage is blocked: use the default.
    return false
  }
}

/** The elevation tiles are by far the largest part of the map's downloads. */
function addTerrain(map: MapLibreMap) {
  map.addSource('terrain', {
    type: 'raster-dem',
    tiles: [terrainTiles],
    maxzoom: terrainMaxZoom,
    tileSize: 512,
    encoding: 'terrarium',
    attribution: '<a href="https://mapterhorn.com/attribution" target="_blank" rel="noreferrer">Mapterhorn terrain data sources</a>',
  })
  map.addLayer({
    id: 'terrain-hillshade',
    type: 'hillshade',
    source: 'terrain',
    paint: {
      'hillshade-accent-color': '#98a99b',
      'hillshade-exaggeration': 0.3,
      'hillshade-highlight-color': '#dce6dc',
      'hillshade-illumination-direction': 315,
      'hillshade-shadow-color': '#718174',
    },
  }, 'waterway')
  map.setTerrain({ source: 'terrain', exaggeration: 1 })
  map.setMaxPitch(maxTerrainPitch)
}

function removeTerrain(map: MapLibreMap) {
  if (!map.getSource('terrain')) return
  map.setTerrain(null)
  map.removeLayer('terrain-hillshade')
  map.removeSource('terrain')
  map.setMaxPitch(0)
}

function flyToResort(map: MapLibreMap | null, latitude: number, longitude: number) {
  map?.flyTo({
    center: [longitude, latitude],
    zoom: 11,
    ...(map.getMaxPitch() > 0 ? { pitch: 60, bearing: 20 } : { bearing: 0 }),
    duration: 1200,
  })
}

function getGeoJSONSource(map: MapLibreMap, id: string): GeoJSONSource | null {
  const source = map.getSource(id)
  return source?.type === 'geojson' ? source as GeoJSONSource : null
}

function slopeClass(degrees: number): SlopeFeatureProperties['slopeClass'] {
  if (degrees < 25) return 'gentle'
  if (degrees < 30) return 'moderate'
  if (degrees < 35) return 'steep'
  return 'very-steep'
}

function createSlopeFeatures(map: MapLibreMap): SlopeFeatureCollection {
  const canvas = map.getCanvas()
  const width = canvas.clientWidth
  const height = canvas.clientHeight
  const columns = Math.max(32, Math.min(88, Math.ceil(width / 12)))
  const rows = Math.max(20, Math.min(48, Math.ceil(height / 12)))
  const samples = Array.from({ length: rows + 1 }, (_, row) =>
    Array.from({ length: columns + 1 }, (_, column) => {
      const point = map.unproject([
        (column / columns) * width,
        (row / rows) * height,
      ])
      const position: [number, number] = [point.lng, point.lat]
      return {
        position,
        elevation: map.queryTerrainElevation(position),
      }
    }),
  )
  const features: Feature<Polygon, SlopeFeatureProperties>[] = []

  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      const northwest = samples[row][column]
      const northeast = samples[row][column + 1]
      const southeast = samples[row + 1][column + 1]
      const southwest = samples[row + 1][column]
      const corners = [northwest, northeast, southeast, southwest]
      if (corners.some((corner) => corner.elevation === null)) continue

      const centerLongitude = corners.reduce((sum, corner) => sum + corner.position[0], 0) / 4
      const centerLatitude = corners.reduce((sum, corner) => sum + corner.position[1], 0) / 4
      const meanElevation = corners.reduce((sum, corner) => sum + (corner.elevation ?? 0), 0) / 4
      const metersPerLongitude = 111_320 * Math.cos(centerLatitude * (Math.PI / 180))
      let sumXX = 0
      let sumYY = 0
      let sumXY = 0
      let sumXZ = 0
      let sumYZ = 0

      corners.forEach((corner) => {
        const x = (corner.position[0] - centerLongitude) * metersPerLongitude
        const y = (corner.position[1] - centerLatitude) * 111_320
        const z = (corner.elevation ?? meanElevation) - meanElevation
        sumXX += x * x
        sumYY += y * y
        sumXY += x * y
        sumXZ += x * z
        sumYZ += y * z
      })

      const determinant = sumXX * sumYY - sumXY * sumXY
      if (determinant < 1e-8) continue

      const gradientX = (sumXZ * sumYY - sumYZ * sumXY) / determinant
      const gradientY = (sumYZ * sumXX - sumXZ * sumXY) / determinant
      const degrees = Math.atan(Math.hypot(gradientX, gradientY)) * (180 / Math.PI)
      features.push({
        type: 'Feature',
        properties: { slopeDegrees: Math.round(degrees), slopeClass: slopeClass(degrees) },
        geometry: {
          type: 'Polygon',
          coordinates: [[
            northwest.position,
            northeast.position,
            southeast.position,
            southwest.position,
            northwest.position,
          ]],
        },
      })
    }
  }

  return { type: 'FeatureCollection', features }
}

function PlaceIcon({ name }: { name: keyof typeof placeIcons }) {
  const { path, fill, line } = placeIcons[name]
  return (
    <svg className="place-icon" viewBox="0 0 24 24" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="11.5" fill={fill} />
      <path d={path} stroke={line} strokeWidth="1.6" />
    </svg>
  )
}

function MapView({ active, latitude, longitude, resortName, focusRequest, onSelectArea }: MapViewProps) {
  const onSelectAreaRef = useRef(onSelectArea)
  const planningRef = useRef(false)
  const [planning, setPlanning] = useState(false)
  const [loadedMap, setLoadedMap] = useState<MapLibreMap | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const mapRef = useRef<MapLibreMap | null>(null)
  const markerRef = useRef<Marker | null>(null)
  const initialCenterRef = useRef({ latitude, longitude })
  const initialResortNameRef = useRef(resortName)
  const [mapLoaded, setMapLoaded] = useState(false)
  const [mapError, setMapError] = useState('')
  const [pistesVisible, setPistesVisible] = useState(true)
  const [placesVisible, setPlacesVisible] = useState(loadPlacesVisible)
  const [tilesState, setTilesState] = useState<LoadState>('loading')
  const [slopeLoading, setSlopeLoading] = useState(false)
  const [layersOpen, setLayersOpen] = useState(false)
  const [slopeWanted, setSlopeWanted] = useState(false)
  const [zoomedOut, setZoomedOut] = useState(false)
  const [dataSaver, setDataSaver] = useState(loadDataSaver)
  const [savedAreas, setSavedAreas] = useState(readSavedAreas)
  const [inSavedArea, setInSavedArea] = useState(() => isInSavedArea(savedAreas, latitude, longitude))
  // Saved areas are in 3D even with the data saver on, because that costs no data there.
  const flat = dataSaver && !inSavedArea
  const flatRef = useRef(flat)
  const goToResortRef = useRef(goToResort)
  const [mapAttempt, setMapAttempt] = useState(0)
  const cameraRef = useRef<{ center: [number, number]; zoom: number; pitch: number; bearing: number } | null>(null)
  const [awayFromResort, setAwayFromResort] = useState(false)
  const [slopeStatus, setSlopeStatus] = useState('')

  const slopeVisible = slopeWanted && !flat

  useEffect(() => {
    goToResortRef.current = goToResort
  })

  useEffect(() => {
    onSelectAreaRef.current = onSelectArea
  }, [onSelectArea])

  useEffect(() => {
    if (!containerRef.current) return

    const camera = cameraRef.current
    cameraRef.current = null
    const map = new MapLibreMap({
      container: containerRef.current,
      style: 'https://tiles.openfreemap.org/styles/positron',
      center: camera?.center ?? [initialCenterRef.current.longitude, initialCenterRef.current.latitude],
      zoom: camera?.zoom ?? 11,
      pitch: flatRef.current ? 0 : camera?.pitch ?? 60,
      bearing: flatRef.current ? 0 : camera?.bearing ?? 20,
      maxPitch: flatRef.current ? 0 : maxTerrainPitch,
      maxZoom: 17,
      attributionControl: { compact: false },
    })

    map.once('style.load', () => {
      const winterColors = [
        ['background', 'background-color', '#cbd8cc'],
        ['park', 'fill-color', '#b1c7b2'],
        ['water', 'fill-color', '#97b9c8'],
        ['landcover_wood', 'fill-color', '#98b29c'],
        ['landuse_residential', 'fill-color', '#c1d0c3'],
        ['building', 'fill-color', '#aab9ae'],
        ['waterway', 'line-color', '#7599a5'],
        ['highway_path', 'line-color', '#a5b2a5'],
        ['highway_minor', 'line-color', '#a2b0a3'],
        ['highway_major_casing', 'line-color', '#879587'],
        ['highway_major_inner', 'line-color', '#c3d1c5'],
      ] as const
      winterColors.forEach(([layerId, property, color]) => {
        if (map.getLayer(layerId)) map.setPaintProperty(layerId, property, color)
      })
      const roadOpacities = [
        ['highway_path', 0.25],
        ['highway_minor', 0.25],
        ['highway_major_casing', 0.22],
        ['highway_major_inner', 0.3],
      ] as const
      roadOpacities.forEach(([layerId, opacity]) => {
        if (map.getLayer(layerId)) map.setPaintProperty(layerId, 'line-opacity', opacity)
      })
      if (!flatRef.current) addTerrain(map)

      map.addSource('ski-overlays', {
        type: 'vector',
        tiles: [skiRunsTiles],
        minzoom: skiRunsMinZoom,
        maxzoom: skiRunsMaxZoom,
        attribution: '© OpenStreetMap contributors',
      })
      map.addSource('slope-angle-data', {
        type: 'geojson',
        data: emptySlopeFeatures,
      })

      const firstSymbolLayerId = map.getStyle().layers.find((layer) => layer.type === 'symbol')?.id
      map.addLayer({
        id: 'slope-angle-fill',
        type: 'fill',
        source: 'slope-angle-data',
        layout: { visibility: 'none' },
        paint: {
          'fill-color': [
            'match',
            ['get', 'slopeClass'],
            'moderate', '#f0ce5a',
            'steep', '#e88b3b',
            'very-steep', '#cc5148',
            '#6daf87',
          ],
          'fill-opacity': 0.4,
        },
      }, map.getLayer('highway_path') ? 'highway_path' : firstSymbolLayerId)
      map.addLayer({
        id: 'ski-piste-areas',
        type: 'fill',
        source: 'ski-overlays',
        'source-layer': 'lines',
        filter: ['==', ['get', 'kind'], 'piste-area'],
        layout: { visibility: 'none' },
        paint: { 'fill-color': pisteColor, 'fill-opacity': 0.2 },
      }, firstSymbolLayerId)
      map.addLayer({
        id: 'ski-piste-area-edges',
        type: 'line',
        source: 'ski-overlays',
        'source-layer': 'lines',
        minzoom: 11,
        filter: ['==', ['get', 'kind'], 'piste-area'],
        layout: { visibility: 'none', 'line-join': 'round' },
        paint: { 'line-color': pisteColor, 'line-opacity': 0.75, 'line-width': 1.2 },
      }, firstSymbolLayerId)
      map.addLayer({
        id: 'ski-pistes',
        type: 'line',
        source: 'ski-overlays',
        'source-layer': 'lines',
        filter: ['all', ['==', ['get', 'kind'], 'piste'], ['!=', ['get', 'difficulty'], 'freeride']],
        layout: { visibility: 'none', 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': pisteColor,
          'line-width': ['interpolate', ['linear'], ['zoom'], 8, 0.8, 11, 2, 13, 3.5],
        },
      }, firstSymbolLayerId)
      map.addLayer({
        id: 'ski-freeride',
        type: 'line',
        source: 'ski-overlays',
        'source-layer': 'lines',
        filter: ['all', ['==', ['get', 'kind'], 'piste'], ['==', ['get', 'difficulty'], 'freeride']],
        layout: { visibility: 'none', 'line-join': 'round' },
        paint: {
          'line-color': freerideColor,
          'line-width': ['interpolate', ['linear'], ['zoom'], 8, 0.8, 11, 1.6, 13, 2.8],
          'line-dasharray': [1.5, 1],
        },
      }, firstSymbolLayerId)
      map.addLayer({
        id: 'ski-lifts',
        type: 'line',
        source: 'ski-overlays',
        'source-layer': 'lines',
        filter: ['==', ['get', 'kind'], 'lift'],
        layout: { visibility: 'none', 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#813b9b',
          'line-dasharray': [1.5, 1.5],
          'line-width': ['interpolate', ['linear'], ['zoom'], 8, 0.6, 11, 1.6, 13, 2.8],
        },
      }, firstSymbolLayerId)
      map.addLayer({
        id: 'ski-piste-names',
        type: 'symbol',
        source: 'ski-overlays',
        'source-layer': 'lines',
        minzoom: 12,
        filter: ['all',
          ['==', ['get', 'kind'], 'piste'],
          ['!=', ['get', 'name'], ''],
        ],
        layout: {
          visibility: 'none',
          'symbol-placement': 'line',
          'text-field': ['get', 'name'],
          'text-font': ['Noto Sans Regular'],
          'text-size': 11,
          'text-letter-spacing': 0.05,
          'text-max-angle': 30,
        },
        paint: {
          'text-color': '#26352b',
          'text-halo-color': '#ffffff',
          'text-halo-width': 1.5,
        },
      }, firstSymbolLayerId)
      map.addLayer({
        id: 'ski-lift-names',
        type: 'symbol',
        source: 'ski-overlays',
        'source-layer': 'lines',
        minzoom: 12,
        filter: ['all',
          ['==', ['get', 'kind'], 'lift'],
          ['!=', ['get', 'name'], ''],
          // Close up, the label halfway can be out of view. Tiles saved by an older version have no such label.
          ['any', ['>=', ['zoom'], 15], ['!', ['has', 'liftType']]],
        ],
        layout: {
          visibility: 'none',
          'symbol-placement': 'line',
          'text-field': ['get', 'name'],
          'text-font': ['Noto Sans Regular'],
          'text-size': 11,
          'text-letter-spacing': 0.03,
          'text-max-angle': 30,
        },
        paint: {
          'text-color': '#813b9b',
          'text-halo-color': '#ffffff',
          'text-halo-width': 1.5,
        },
      }, firstSymbolLayerId)

      map.addLayer({
        id: 'ski-lift-labels',
        type: 'symbol',
        source: 'ski-overlays',
        'source-layer': 'lines',
        minzoom: 12,
        filter: ['==', ['get', 'kind'], 'lift-label'],
        layout: {
          visibility: 'none',
          'text-field': liftLabel,
          'text-font': ['Noto Sans Regular'],
          'text-size': 11,
          'text-max-width': 12,
          'text-padding': 1,
        },
        paint: {
          'text-color': '#813b9b',
          'text-halo-color': '#ffffff',
          'text-halo-width': 1.5,
        },
      }, firstSymbolLayerId)

      map.addSource('ski-areas', {
        type: 'geojson',
        data: skiAreasUrl,
        attribution: '© OpenStreetMap contributors',
      })
      map.addLayer({
        id: 'ski-area-dots',
        type: 'circle',
        source: 'ski-areas',
        maxzoom: 12,
        paint: {
          'circle-color': '#1f6f9f',
          'circle-radius': [
            'interpolate', ['linear'], ['zoom'],
            5, ['interpolate', ['linear'], ['get', 'sizeKm'], 0, 1.5, 15, 5],
            10, ['interpolate', ['linear'], ['get', 'sizeKm'], 0, 5, 15, 10],
          ],
          'circle-stroke-color': '#ffffff',
          'circle-stroke-width': 1.2,
        },
      })
      map.addLayer({
        id: 'ski-area-names',
        type: 'symbol',
        source: 'ski-areas',
        maxzoom: 12,
        layout: {
          'symbol-sort-key': ['-', 0, ['get', 'sizeKm']],
          'text-field': ['get', 'name'],
          'text-font': ['Noto Sans Regular'],
          'text-size': 11,
          'text-anchor': 'top',
          'text-offset': [0, 0.7],
          'text-max-width': 9,
        },
        paint: {
          'text-color': '#174f72',
          'text-halo-color': '#ffffff',
          'text-halo-width': 1.5,
        },
      })
    })

    map.on('click', (event) => {
      if (planningRef.current) return
      const food = findFood(map, event.point)
      if (food) {
        openFoodPopup(map, food)
        return
      }
      const layers = skiAreaLayerIds.filter((layerId) => map.getLayer(layerId))
      if (layers.length === 0) return
      // The dots are small when zoomed out, so also accept taps close to one.
      const { x, y } = event.point
      const distanceTo = (feature: Feature) => {
        if (feature.geometry.type !== 'Point') return Infinity
        const position = map.project(feature.geometry.coordinates as [number, number])
        return Math.hypot(position.x - x, position.y - y)
      }
      const feature = map.queryRenderedFeatures(event.point, { layers })[0]
        ?? map.queryRenderedFeatures([[x - 14, y - 14], [x + 14, y + 14]], { layers })
          .sort((a, b) => distanceTo(a) - distanceTo(b))[0]
      if (feature?.geometry.type !== 'Point') return
      const [areaLongitude, areaLatitude] = feature.geometry.coordinates
      const area = { name: String(feature.properties.name), latitude: areaLatitude, longitude: areaLongitude }

      const content = document.createElement('div')
      content.className = 'ski-area-popup'
      const title = document.createElement('strong')
      title.textContent = area.name
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = 'View snow forecast'
      const popup = new Popup({ offset: 12 })
        .setLngLat([areaLongitude, areaLatitude])
        .setDOMContent(content)
      button.addEventListener('click', () => {
        button.disabled = true
        button.textContent = 'Loading…'
        void onSelectAreaRef.current(area).finally(() => popup.remove())
      })
      content.append(title, button)
      popup.addTo(map)
      map.flyTo({ center: [areaLongitude, areaLatitude], zoom: Math.max(map.getZoom(), 12.5), pitch: 60 })
    })
    map.on('mouseenter', skiAreaLayerIds, () => { map.getCanvas().style.cursor = 'pointer' })
    map.on('mouseleave', skiAreaLayerIds, () => { map.getCanvas().style.cursor = '' })
    map.addControl(
      new NavigationControl({ showZoom: true, showCompass: true, visualizePitch: true }),
      'top-right',
    )
    markerRef.current = new Marker({ color: '#b7792e' })
      .setLngLat([initialCenterRef.current.longitude, initialCenterRef.current.latitude])
      .addTo(map)
    markerRef.current.getElement().setAttribute('aria-label', `Selected location: ${initialResortNameRef.current}`)
    markerRef.current.getElement().setAttribute('title', initialResortNameRef.current)
    let loaded = false
    map.once('load', () => {
      loaded = true
      setMapError('')
      setMapLoaded(true)
      setLoadedMap(map)
    })
    let tilesFailed = false
    let retryMs = firstRetryMs
    let retryTimer: number | undefined
    // The map never asks again for a part that failed, so do that here.
    const retry = () => {
      window.clearTimeout(retryTimer)
      if (!tilesFailed) return
      if (!loaded || !(map.getSource('openmaptiles') as VectorTileSource | undefined)?.tiles) {
        setMapAttempt((attempt) => attempt + 1)
        return
      }
      tilesFailed = false
      setTilesState('loading')
      ;['openmaptiles', 'ski-overlays', 'terrain'].forEach((source) => {
        if (map.getSource(source)) map.refreshTiles(source)
      })
      getGeoJSONSource(map, 'ski-areas')?.setData(skiAreasUrl)
      reloadFood(map)
    }
    // When a file with letters fails, the map waits for it forever and only a new map helps.
    let stuckTimer: number | undefined
    let closed = false
    const watch = () => {
      window.clearTimeout(stuckTimer)
      stuckTimer = window.setTimeout(async () => {
        const online = await fetch(`${import.meta.env.BASE_URL}manifest.webmanifest`, { method: 'HEAD', cache: 'no-store' })
          .then((response) => response.ok, () => false)
        if (closed) return
        if (!online || map.isMoving() || map.areTilesLoaded()) {
          watch()
          return
        }
        if (loaded) {
          const { lng, lat } = map.getCenter()
          cameraRef.current = { center: [lng, lat], zoom: map.getZoom(), pitch: map.getPitch(), bearing: map.getBearing() }
        }
        setMapAttempt((attempt) => attempt + 1)
      }, stuckMs)
    }
    watch()
    map.on('data', watch)
    map.on('dataloading', watch)
    map.on('idle', () => window.clearTimeout(stuckTimer))
    const retryNow = () => {
      retryMs = firstRetryMs
      retry()
    }
    window.addEventListener('online', retryNow)
    map.on('moveend', retryNow)
    map.on('movestart', () => setTilesState('loading'))
    map.on('dataloading', () => setTilesState('loading'))
    map.on('idle', () => {
      setTilesState(tilesFailed ? 'failed' : 'ready')
      if (!tilesFailed) retryMs = firstRetryMs
      setZoomedOut(map.getZoom() < skiLinesMinZoom)
    })
    map.on('error', () => {
      if (!loaded) {
        setTilesState('failed')
        setMapError('The map could not be loaded yet. It keeps trying; check your connection.')
      }
      if (tilesFailed) return
      tilesFailed = true
      window.clearTimeout(retryTimer)
      retryTimer = window.setTimeout(retry, retryMs)
      retryMs = Math.min(retryMs * 2, maxRetryMs)
    })
    mapRef.current = map

    return () => {
      closed = true
      window.clearTimeout(stuckTimer)
      window.clearTimeout(retryTimer)
      window.removeEventListener('online', retryNow)
      setLoadedMap(null)
      setMapLoaded(false)
      map.remove()
      mapRef.current = null
      markerRef.current = null
    }
  }, [mapAttempt])

  useEffect(() => {
    const map = mapRef.current
    flatRef.current = flat
    if (!map || !mapLoaded || flat === !map.getSource('terrain')) return

    const moving = map.isMoving()
    if (flat) {
      removeTerrain(map)
      if (!moving) map.easeTo({ bearing: 0, duration: 400 })
    } else {
      addTerrain(map)
      if (!moving) map.easeTo({ pitch: 60, bearing: 20, duration: 800 })
    }
  }, [flat, mapLoaded])

  useEffect(() => {
    if (!loadedMap) return
    const update = () => {
      const { lng, lat } = loadedMap.getCenter()
      setInSavedArea(loadedMap.getZoom() >= minAreaZoom && isInSavedArea(savedAreas, lat, lng))
    }
    update()
    loadedMap.on('moveend', update)
    return () => { loadedMap.off('moveend', update) }
  }, [loadedMap, savedAreas])

  useEffect(() => {
    const map = mapRef.current
    if (!map || !mapLoaded) return

    const layerIds = ['ski-piste-areas', 'ski-piste-area-edges', 'ski-pistes', 'ski-freeride', 'ski-lifts', 'ski-piste-names', 'ski-lift-names', 'ski-lift-labels']
    layerIds.forEach((layerId) => {
      if (map.getLayer(layerId)) {
        map.setLayoutProperty(layerId, 'visibility', pistesVisible ? 'visible' : 'none')
      }
    })
  }, [mapLoaded, pistesVisible])

  useEffect(() => {
    if (loadedMap) showPlaces(loadedMap, placesVisible)
  }, [loadedMap, placesVisible])

  function togglePlaces(layer: PlaceLayer, on: boolean) {
    setPlacesVisible((current) => ({ ...current, [layer]: on }))
    storePlacesVisible(layer, on)
  }

  useEffect(() => {
    const map = mapRef.current
    if (!map || !mapLoaded) return

    const source = getGeoJSONSource(map, 'slope-angle-data')
    if (!source) {
      setSlopeStatus('The slope-angle layer is unavailable.')
      return
    }

    map.setLayoutProperty('slope-angle-fill', 'visibility', slopeVisible ? 'visible' : 'none')
    if (!slopeVisible) {
      source.setData(emptySlopeFeatures)
      setSlopeStatus('')
      setSlopeLoading(false)
      return
    }

    let debounceTimer: number | undefined
    let retryTimer: number | undefined
    let pendingFrame: number | undefined
    let generation = 0
    let retries = 0

    function calculate() {
      const currentGeneration = generation
      setSlopeStatus('Calculating slope angles from terrain…')
      pendingFrame = window.requestAnimationFrame(() => {
        if (currentGeneration !== generation) return
        const features = createSlopeFeatures(map)
        if (currentGeneration !== generation) return
        source.setData(features)

        if (features.features.length === 0 && retries < 2) {
          retries += 1
          setSlopeStatus('Waiting for terrain elevation data…')
          retryTimer = window.setTimeout(calculate, 700)
          return
        }
        setSlopeLoading(false)
        setSlopeStatus(features.features.length
          ? `${features.features.length.toLocaleString()} approximate terrain cells · not avalanche hazard`
          : 'No terrain elevations available in this view. Try panning or zooming.')
      })
    }

    function scheduleCalculation() {
      generation += 1
      retries = 0
      window.clearTimeout(debounceTimer)
      window.clearTimeout(retryTimer)
      if (map.getZoom() < 10.5) {
        source.setData(emptySlopeFeatures)
        setSlopeLoading(false)
        setSlopeStatus('Zoom in closer to calculate slope angles.')
        return
      }
      setSlopeLoading(true)
      debounceTimer = window.setTimeout(calculate, 300)
    }

    map.on('moveend', scheduleCalculation)
    scheduleCalculation()
    return () => {
      generation += 1
      map.off('moveend', scheduleCalculation)
      window.clearTimeout(debounceTimer)
      window.clearTimeout(retryTimer)
      if (pendingFrame !== undefined) window.cancelAnimationFrame(pendingFrame)
    }
  }, [mapLoaded, slopeVisible])

  useEffect(() => {
    const map = mapRef.current
    if (!map || !active) return

    const frame = window.requestAnimationFrame(() => map.resize())
    return () => window.cancelAnimationFrame(frame)
  }, [active])

  useEffect(() => {
    initialCenterRef.current = { latitude, longitude }
    initialResortNameRef.current = resortName
    goToResortRef.current()
    markerRef.current?.setLngLat([longitude, latitude])
    markerRef.current?.getElement().setAttribute('aria-label', `Selected location: ${resortName}`)
    markerRef.current?.getElement().setAttribute('title', resortName)
  }, [latitude, longitude, resortName, focusRequest])

  useEffect(() => {
    if (!loadedMap) return
    const checkDistance = () => {
      const { clientWidth, clientHeight } = loadedMap.getContainer()
      const metersPerPixel = 78271.5 * Math.cos(latitude * Math.PI / 180) / 2 ** loadedMap.getZoom()
      const pixelsAway = loadedMap.getCenter().distanceTo(new LngLat(longitude, latitude)) / metersPerPixel
      setAwayFromResort(loadedMap.getZoom() < 10 || pixelsAway > Math.min(clientWidth, clientHeight) * 0.4)
    }
    checkDistance()
    loadedMap.on('moveend', checkDistance)
    return () => {
      loadedMap.off('moveend', checkDistance)
    }
  }, [loadedMap, latitude, longitude])

  /** Go flat before leaving, so no 3D is downloaded for a place that will be shown flat. */
  function leaveSavedArea(map: MapLibreMap, toLatitude: number, toLongitude: number) {
    if (!dataSaver || isInSavedArea(savedAreas, toLatitude, toLongitude)) return
    removeTerrain(map)
    setInSavedArea(false)
  }

  function goToResort() {
    if (loadedMap) leaveSavedArea(loadedMap, latitude, longitude)
    flyToResort(mapRef.current, latitude, longitude)
  }

  function changeDataSaver(on: boolean) {
    setDataSaver(on)
    try {
      window.localStorage.setItem(dataSaverStorageKey, on ? 'on' : 'off')
    } catch {
      // Storage is blocked: the choice then only lasts until the page is closed.
    }
  }

  const loadState: LoadState = slopeLoading ? 'loading' : tilesState
  const loadLabel = loadState === 'loading'
    ? slopeLoading ? 'Loading slope angles…' : 'Loading map…'
    : loadState === 'failed'
      ? 'Part of the map not loaded · trying again'
      : pistesVisible && zoomedOut ? 'All loaded · zoom in for runs' : 'Everything loaded'

  return (
    <div className={`map-view${planning ? ' planning' : ''}`}>
      <div className={`map-load-indicator ${loadState}`}>
        <i aria-hidden="true">{loadState === 'ready' ? '✓' : loadState === 'failed' ? '!' : ''}</i>
        <span role="status">{loadLabel}</span>
      </div>
      <div
        ref={containerRef}
        className="map-canvas"
        role="region"
        aria-label={`Interactive map around ${resortName}`}
      />
      <div id="map-options" className={`map-overlay-controls${layersOpen ? ' open' : ''}`} role="group" aria-label="Map overlays">
        <button
          type="button"
          className="map-overview-button"
          onClick={() => {
            if (dataSaver && loadedMap) removeTerrain(loadedMap)
            mapRef.current?.fitBounds(alpsBounds, { pitch: 0, bearing: 0 })
          }}
        >
          Show all ski areas
        </button>
        <button
          type="button"
          className="map-layers-toggle"
          aria-expanded={layersOpen}
          aria-controls="map-options"
          onClick={() => setLayersOpen((open) => !open)}
        >
          Options {layersOpen ? '▴' : '▾'}
        </button>
        {awayFromResort && (
          <button
            type="button"
            className="map-back-button"
            onClick={goToResort}
          >
            ← Back to {resortName}
          </button>
        )}
        <label className="map-data-saver">
          <input
            type="checkbox"
            checked={dataSaver}
            onChange={(event) => changeDataSaver(event.target.checked)}
          />
          <span>Data saver<small>3D only in saved areas</small></span>
        </label>
        {loadedMap && (
          <SaveArea
            map={loadedMap}
            latitude={latitude}
            longitude={longitude}
            resortName={resortName}
            onAreasChange={() => void loadSavedAreas().then(setSavedAreas)}
          />
        )}
        <div className="map-layers">
        <label>
          <input
            type="checkbox"
            checked={pistesVisible}
            onChange={(event) => setPistesVisible(event.target.checked)}
          />
          <span>Ski runs and lifts</span>
        </label>
        {pistesVisible && (
          <>
            <p className="map-overlay-status" role="status">
              {zoomedOut
                ? 'Zoom in or click a ski area to see its runs and lifts.'
                : '© OpenStreetMap contributors'}
            </p>
            <div className="map-overlay-legend" aria-label="Ski piste difficulty legend">
              <span><i className="legend-line piste-novice" />Novice</span>
              <span><i className="legend-line piste-easy" />Easy</span>
              <span><i className="legend-line piste-intermediate" />Intermediate</span>
              <span><i className="legend-line piste-expert" />Advanced</span>
              <span><i className="legend-line piste-ungraded" />Not graded</span>
              <span><i className="legend-line piste-freeride" />Freeride, not groomed</span>
              <span><i className="legend-line lift-line" />Lift</span>
              <span><i className="legend-piste-area" />Mapped piste edges</span>
            </div>
          </>
        )}
        <label>
          <input
            type="checkbox"
            checked={placesVisible.eat}
            onChange={(event) => togglePlaces('eat', event.target.checked)}
          />
          <PlaceIcon name="food-eat" />
          <span>Places to eat<small>Shown when zoomed in</small></span>
        </label>
        <label>
          <input
            type="checkbox"
            checked={placesVisible.drinks}
            onChange={(event) => togglePlaces('drinks', event.target.checked)}
          />
          <PlaceIcon name="drinks-bar" />
          <span>Drinks & après-ski<small>Shown when zoomed in</small></span>
        </label>
        {placesVisible.drinks && (
          <div className="map-overlay-legend" aria-label="Drinks legend">
            <span><PlaceIcon name="drinks-bar" />Bar or club</span>
            <span><PlaceIcon name="drinks-apres" />Après-ski</span>
          </div>
        )}
        <label>
          <input
            type="checkbox"
            checked={slopeVisible}
            disabled={flat}
            onChange={(event) => setSlopeWanted(event.target.checked)}
          />
          <span>Slope angle{flat && <small>Only with 3D mountains</small>}</span>
        </label>
        {slopeVisible && (
          <>
            <p className="map-overlay-status" role="status">{slopeStatus}</p>
            <div className="map-overlay-legend" aria-label="Slope angle legend">
              <span><i className="legend-swatch slope-gentle" />0–25°</span>
              <span><i className="legend-swatch slope-moderate" />25–30°</span>
              <span><i className="legend-swatch slope-steep" />30–35°</span>
              <span><i className="legend-swatch slope-very-steep" />35°+</span>
            </div>
            <p className="map-overlay-warning">Terrain slope only — not avalanche danger or safety advice.</p>
          </>
        )}
        </div>
      </div>
      {loadedMap && (
        <MyLocation
          map={loadedMap}
          active={active}
          onGoTo={(toLatitude, toLongitude) => leaveSavedArea(loadedMap, toLatitude, toLongitude)}
        />
      )}
      {loadedMap && (
        <RoutePlanner
          map={loadedMap}
          onOpenChange={(open) => {
            planningRef.current = open
            setPlanning(open)
          }}
        />
      )}
      <div className="map-location-chip">{resortName}</div>
      {!mapLoaded && !mapError && <div className="map-status" role="status">{flat ? 'Loading map…' : 'Loading 3D terrain…'}</div>}
      {mapError && <div className="map-error" role="alert">{mapError}</div>}
      <p className="map-hint">Drag to pan · Right-drag to rotate{flat ? '' : ' and tilt'} · Scroll to zoom</p>
    </div>
  )
}

export default MapView
