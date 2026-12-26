import { Popup } from 'maplibre-gl'
import type { GeoJSONSource, Map as MapLibreMap, MapGeoJSONFeature } from 'maplibre-gl'

type FoodKind = 'hut' | 'restaurant' | 'cafe' | 'snack' | 'bar'

const foodUrl = `${import.meta.env.BASE_URL}data/food.geojson`
const storageKey = 'alpine-report-food'
const layerId = 'food-places'
const iconSize = 24

const labels: Record<FoodKind, string> = {
  hut: 'Mountain hut',
  restaurant: 'Restaurant',
  cafe: 'Café',
  snack: 'Snacks',
  bar: 'Bar',
}

const icons = {
  'food-eat': 'M8 5v5M10 5v5M6 5v4a2 2 0 0 0 4 0M8 11v8M16 19V5c-2 .8-3 3-3 5.5s1 2.5 3 2.5',
  'food-drink': 'M7 8h8v5a4 4 0 0 1-8 0zM15 9h1.5a2 2 0 0 1 0 4H15M7 19h8',
}

export function loadFoodVisible(): boolean {
  try {
    return window.localStorage.getItem(storageKey) === 'on'
  } catch {
    return false
  }
}

export function storeFoodVisible(on: boolean) {
  try {
    window.localStorage.setItem(storageKey, on ? 'on' : 'off')
  } catch {
    // Storage is blocked: the choice then only lasts until the page is closed.
  }
}

async function addIcon(map: MapLibreMap, name: string, path: string) {
  const image = new Image(iconSize * 2, iconSize * 2)
  image.src = `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${iconSize * 2}" height="${iconSize * 2}" viewBox="0 0 24 24" fill="none" stroke-linecap="round" stroke-linejoin="round">` +
    `<circle cx="12" cy="12" r="11" fill="#6b4226" stroke="#fff" stroke-width="1.5"/><path d="${path}" stroke="#fff" stroke-width="1.6"/></svg>`,
  )}`
  await image.decode()
  if (!map.hasImage(name)) map.addImage(name, image, { pixelRatio: 2 })
}

/** The places are only downloaded when someone turns this layer on. */
export function showFood(map: MapLibreMap, visible: boolean) {
  if (map.getLayer(layerId)) {
    map.setLayoutProperty(layerId, 'visibility', visible ? 'visible' : 'none')
    return
  }
  if (!visible) return
  Object.entries(icons).forEach(([name, path]) => {
    addIcon(map, name, path).catch((error: unknown) => console.warn('A food icon could not be drawn.', error))
  })
  map.addSource('food', { type: 'geojson', data: foodUrl, attribution: '© OpenStreetMap contributors' })
  map.addLayer({
    id: layerId,
    type: 'symbol',
    source: 'food',
    minzoom: 11,
    layout: {
      'icon-image': ['match', ['get', 'kind'], ['cafe', 'bar'], 'food-drink', 'food-eat'],
      'icon-size': ['interpolate', ['linear'], ['zoom'], 11, 0.7, 14, 1],
      'icon-padding': 1,
      // Where they do not all fit: huts first, then restaurants.
      'symbol-sort-key': ['match', ['get', 'kind'], 'hut', 0, 'restaurant', 1, 'snack', 2, 3],
      'text-field': ['step', ['zoom'], '', 13.5, ['coalesce', ['get', 'name'], '']],
      'text-font': ['Noto Sans Regular'],
      'text-size': 11,
      'text-anchor': 'top',
      'text-offset': [0, 1.1],
      'text-max-width': 9,
      'text-optional': true,
    },
    paint: { 'text-color': '#55331c', 'text-halo-color': '#ffffff', 'text-halo-width': 1.5 },
  })
}

export function reloadFood(map: MapLibreMap) {
  void (map.getSource('food') as GeoJSONSource | undefined)?.setData(foodUrl)
}

/** The place at or right next to a tapped point. */
export function findFood(map: MapLibreMap, { x, y }: { x: number; y: number }): MapGeoJSONFeature | undefined {
  if (!map.getLayer(layerId)) return undefined
  return map.queryRenderedFeatures([[x - 4, y - 4], [x + 4, y + 4]], { layers: [layerId] })[0]
}

export function openFoodPopup(map: MapLibreMap, { geometry, properties }: MapGeoJSONFeature) {
  if (geometry.type !== 'Point') return
  const { name, kind, ele, hours } = properties as { name?: string; kind: FoodKind; ele?: number; hours?: string }
  const content = document.createElement('div')
  content.className = 'ski-area-popup food-popup'
  const add = (tag: string, text: string) => {
    const element = document.createElement(tag)
    element.textContent = text
    content.append(element)
  }
  add('strong', name ?? labels[kind])
  const details = [name && labels[kind], ele && `${ele.toLocaleString()} m`].filter(Boolean).join(' · ')
  if (details) add('span', details)
  if (hours) add('span', `Hours: ${hours}`)
  add('small', 'Can be closed today')
  new Popup({ offset: 14 }).setLngLat(geometry.coordinates as [number, number]).setDOMContent(content).addTo(map)
}
