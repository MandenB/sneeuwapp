import { Popup } from 'maplibre-gl'
import type { ExpressionSpecification, GeoJSONSource, Map as MapLibreMap, MapGeoJSONFeature } from 'maplibre-gl'

type FoodKind = 'hut' | 'restaurant' | 'cafe' | 'snack' | 'bar' | 'club'
export type PlaceLayer = 'eat' | 'drinks'
export type PlacesVisible = Record<PlaceLayer, boolean>

const foodUrl = `${import.meta.env.BASE_URL}data/food.geojson`
const storageKeys: Record<PlaceLayer, string> = { eat: 'alpine-report-food', drinks: 'alpine-report-drinks' }
const layerIds: Record<PlaceLayer, string> = { eat: 'food-places', drinks: 'drinks-places' }
const iconSize = 24

const labels: Record<FoodKind, string> = {
  hut: 'Mountain hut',
  restaurant: 'Restaurant',
  cafe: 'Café',
  snack: 'Snacks',
  bar: 'Bar',
  club: 'Nightclub',
}

const eatColors = { fill: '#6b4226', line: '#ffffff' }
const drinksColors = { fill: '#f5b400', line: '#3a2600' }

export const placeIcons = {
  'food-eat': { ...eatColors, path: 'M8 5v5M10 5v5M6 5v4a2 2 0 0 0 4 0M8 11v8M16 19V5c-2 .8-3 3-3 5.5s1 2.5 3 2.5' },
  'food-cafe': { ...eatColors, path: 'M7 8h8v5a4 4 0 0 1-8 0zM15 9h1.5a2 2 0 0 1 0 4H15M7 19h8' },
  'drinks-bar': { ...drinksColors, path: 'M6.5 6h11L12 12.5zM12 12.5V18M9 18h6' },
  'drinks-apres': { ...drinksColors, path: 'M9.5 16.5V7l7-1.5V15M9.5 16.5a1.8 1.8 0 1 1-3.6 0a1.8 1.8 0 1 1 3.6 0M16.5 15a1.8 1.8 0 1 1-3.6 0a1.8 1.8 0 1 1 3.6 0' },
}

const isDrinksOnly: ExpressionSpecification = ['in', ['get', 'kind'], ['literal', ['bar', 'club']]]
const hasDrinks: ExpressionSpecification = ['any', isDrinksOnly, ['has', 'bar'], ['has', 'apres']]

export function loadPlacesVisible(): PlacesVisible {
  try {
    return {
      eat: window.localStorage.getItem(storageKeys.eat) === 'on',
      drinks: window.localStorage.getItem(storageKeys.drinks) === 'on',
    }
  } catch {
    return { eat: false, drinks: false }
  }
}

export function storePlacesVisible(layer: PlaceLayer, on: boolean) {
  try {
    window.localStorage.setItem(storageKeys[layer], on ? 'on' : 'off')
  } catch {
    // Storage is blocked: the choice then only lasts until the page is closed.
  }
}

async function addIcon(map: MapLibreMap, name: string, { path, fill, line }: { path: string; fill: string; line: string }) {
  const image = new Image(iconSize * 2, iconSize * 2)
  image.src = `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${iconSize * 2}" height="${iconSize * 2}" viewBox="0 0 24 24" fill="none" stroke-linecap="round" stroke-linejoin="round">` +
    `<circle cx="12" cy="12" r="11" fill="${fill}" stroke="#fff" stroke-width="1.5"/><path d="${path}" stroke="${line}" stroke-width="1.6"/></svg>`,
  )}`
  await image.decode()
  if (!map.hasImage(name)) map.addImage(name, image, { pixelRatio: 2 })
}

function addPlaceLayer(map: MapLibreMap, layer: PlaceLayer, icon: ExpressionSpecification, sortKey: ExpressionSpecification) {
  map.addLayer({
    id: layerIds[layer],
    type: 'symbol',
    source: 'food',
    minzoom: 11,
    layout: {
      'icon-image': icon,
      'icon-size': ['interpolate', ['linear'], ['zoom'], 11, 0.7, 14, 1],
      'icon-padding': 1,
      'symbol-sort-key': sortKey,
      'text-field': ['step', ['zoom'], '', 13.5, ['coalesce', ['get', 'name'], '']],
      'text-font': ['Noto Sans Regular'],
      'text-size': 11,
      'text-anchor': 'top',
      'text-offset': [0, 1.1],
      'text-max-width': 9,
      'text-optional': true,
    },
    paint: { 'text-color': layer === 'eat' ? '#55331c' : '#6b4a00', 'text-halo-color': '#ffffff', 'text-halo-width': 1.5 },
  })
}

/** Both layers use one file, which is only downloaded when someone turns one of them on. */
export function showPlaces(map: MapLibreMap, visible: PlacesVisible) {
  if (!map.getSource('food')) {
    if (!visible.eat && !visible.drinks) return
    Object.entries(placeIcons).forEach(([name, icon]) => {
      addIcon(map, name, icon).catch((error: unknown) => console.warn('A food icon could not be drawn.', error))
    })
    map.addSource('food', { type: 'geojson', data: foodUrl, attribution: '© OpenStreetMap contributors' })
    // Where they do not all fit: huts first, then restaurants. For drinks: après-ski first.
    addPlaceLayer(map, 'eat', ['match', ['get', 'kind'], 'cafe', 'food-cafe', 'food-eat'],
      ['match', ['get', 'kind'], 'hut', 0, 'restaurant', 1, 'snack', 2, 3])
    addPlaceLayer(map, 'drinks', ['case', ['has', 'apres'], 'drinks-apres', 'drinks-bar'],
      ['case', ['has', 'apres'], 0, isDrinksOnly, 1, 2])
    map.setFilter(layerIds.drinks, hasDrinks)
  }
  // A restaurant with a bar is in both layers, but is drawn once when both are on.
  map.setFilter(layerIds.eat, ['!', visible.drinks ? hasDrinks : isDrinksOnly])
  map.setLayoutProperty(layerIds.eat, 'visibility', visible.eat ? 'visible' : 'none')
  map.setLayoutProperty(layerIds.drinks, 'visibility', visible.drinks ? 'visible' : 'none')
}

export function reloadFood(map: MapLibreMap) {
  void (map.getSource('food') as GeoJSONSource | undefined)?.setData(foodUrl)
}

/** The place at or right next to a tapped point. */
export function findFood(map: MapLibreMap, { x, y }: { x: number; y: number }): MapGeoJSONFeature | undefined {
  const layers = Object.values(layerIds).filter((id) => map.getLayer(id))
  if (layers.length === 0) return undefined
  return map.queryRenderedFeatures([[x - 4, y - 4], [x + 4, y + 4]], { layers })[0]
}

export function openFoodPopup(map: MapLibreMap, { geometry, properties }: MapGeoJSONFeature) {
  if (geometry.type !== 'Point') return
  const { name, kind, ele, hours, bar, apres } = properties as {
    name?: string; kind: FoodKind; ele?: number; hours?: string; bar?: number; apres?: number
  }
  const content = document.createElement('div')
  content.className = 'ski-area-popup food-popup'
  const add = (tag: string, text: string) => {
    const element = document.createElement(tag)
    element.textContent = text
    content.append(element)
  }
  add('strong', name ?? labels[kind])
  const details = [name && labels[kind], apres ? 'Après-ski' : bar && 'With a bar', ele && `${ele.toLocaleString()} m`].filter(Boolean).join(' · ')
  if (details) add('span', details)
  if (hours) add('span', `Hours: ${hours}`)
  add('small', 'Can be closed today')
  new Popup({ offset: 14 }).setLngLat(geometry.coordinates as [number, number]).setDOMContent(content).addTo(map)
}
