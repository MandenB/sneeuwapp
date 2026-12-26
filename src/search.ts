import type { SkiArea } from './MapView.tsx'

export type Resort = {
  id: string
  name: string
  country: string
  countryCode: string
  admin1?: string
  latitude: number
  longitude: number
  elevation: number
}

export type SearchOption =
  | { kind: 'place'; id: string; name: string; resort: Resort; skiArea: string }
  | { kind: 'area'; id: string; name: string; area: SkiArea }

type GeocodingResult = {
  id: number
  name: string
  country: string
  country_code: string
  admin1?: string
  latitude: number
  longitude: number
  elevation: number
  feature_code?: string
  population?: number
}
type Place = Resort & { settlement: boolean; population: number }
/** `bottom` and `top` are the heights of the lowest and highest lift station, when known. */
type ListedArea = SkiArea & { sizeKm: number; bottom?: number; top?: number }
type Ranked = { option: SearchOption; score: number; size: number }

const maxOptions = 8
const maxAreaKm = 45
const smallAreaKm = 2
/** Smaller areas are usually a single slope, not what a whole resort is about. */
export const realAreaKm = 5
const nearbyKm = 10
const alpineCountries = new Set(['FR', 'CH', 'IT', 'AT', 'DE', 'SI', 'LI'])
// People write these differently from the names on the map.
const sameWords: Record<string, string> = {
  three: '3', trois: '3', drei: '3', tre: '3', four: '4', quatre: '4', vier: '4', quattro: '4',
  valleys: 'vallees', valley: 'vallees', vallee: 'vallees', valli: 'vallees',
  saint: 'st', sankt: 'st', sainte: 'st', dolomites: 'dolomiti', dolomieten: 'dolomiti', the: '',
}

function toWords(text: string, umlautAsE = false): string[] {
  const spelled = umlautAsE
    ? text.toLowerCase().replaceAll('ä', 'ae').replaceAll('ö', 'oe').replaceAll('ü', 'ue')
    : text.toLowerCase()
  return spelled
    .replaceAll('ß', 'ss')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z0-9]+/)
    .map((word) => sameWords[word] ?? word)
    .filter(Boolean)
}

/** 0 is the same name, 1 the start of it, 2 other words in it; null is no match. */
function matchName(name: string, query: string): number | null {
  const wanted = toWords(query)
  if (wanted.length === 0) return null
  const scores = [toWords(name), toWords(name, true)].map((words) => {
    const joined = words.join('')
    const wantedJoined = wanted.join('')
    if (joined === wantedJoined) return 0
    if (joined.startsWith(wantedJoined)) return 1
    return wanted.every((word) => words.some((part) => part.startsWith(word))) ? 2 : Infinity
  })
  const best = Math.min(...scores)
  return Number.isFinite(best) ? best : null
}

function countTypos(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let row = 1; row <= a.length; row += 1) {
    const current = [row]
    for (let column = 1; column <= b.length; column += 1) {
      current[column] = Math.min(
        previous[column] + 1,
        current[column - 1] + 1,
        previous[column - 1] + (a[row - 1] === b[column - 1] ? 0 : 1),
      )
    }
    previous = current
  }
  return previous[b.length]
}

function almostMatches(name: string, query: string): boolean {
  const words = toWords(name)
  const wanted = toWords(query)
  return wanted.length > 0 && wanted.every((word) => {
    const allowed = word.length >= 7 ? 2 : word.length >= 5 ? 1 : 0
    return words.some((part) => countTypos(word, part) <= allowed)
  })
}

function distanceKm(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }) {
  return Math.hypot(
    (a.latitude - b.latitude) * 111.32,
    (a.longitude - b.longitude) * 111.32 * Math.cos(a.latitude * (Math.PI / 180)),
  )
}

/** The ski area a place belongs to: large, and with the place well inside it rather than at the edge. */
export function findSkiArea(areas: ListedArea[], place: { latitude: number; longitude: number }): ListedArea | undefined {
  const depth = (area: ListedArea) => Math.max(area.sizeKm, 6) - 2 * distanceKm(place, area)
  return areas
    .filter((area) => area.sizeKm <= maxAreaKm && depth(area) >= 0)
    .sort((a, b) => depth(b) - depth(a))[0]
}

let listedAreas: Promise<ListedArea[]> | null = null

export function loadAreas(): Promise<ListedArea[]> {
  listedAreas ??= fetch(`${import.meta.env.BASE_URL}data/ski-areas.geojson`)
    .then(async (response) => {
      if (!response.ok) throw new Error(`Ski areas returned ${response.status}.`)
      const { features } = await response.json() as {
        features: { properties: { name: string; sizeKm: number; bottom?: number; top?: number }; geometry: { coordinates: [number, number] } }[]
      }
      return features.map(({ properties, geometry: { coordinates: [longitude, latitude] } }) =>
        ({ ...properties, latitude, longitude }))
    })
    .catch(() => {
      listedAreas = null
      return []
    })
  return listedAreas
}

async function fetchPlaces(query: string, signal: AbortSignal): Promise<Place[]> {
  const url = new URL('https://geocoding-api.open-meteo.com/v1/search')
  url.search = new URLSearchParams({ name: query, count: '100', language: 'en', format: 'json' }).toString()
  const response = await fetch(url, { signal })
  if (!response.ok) throw new Error('Location search is unavailable right now. Please try again.')
  const data = (await response.json()) as { results?: GeocodingResult[] }
  return (data.results ?? [])
    .filter((location) =>
      alpineCountries.has(location.country_code) &&
      location.latitude >= 43 &&
      location.latitude <= 48.7 &&
      location.longitude >= 5 &&
      location.longitude <= 17.5,
    )
    .map((location) => ({
      id: String(location.id),
      name: location.name,
      country: location.country,
      countryCode: location.country_code,
      admin1: location.admin1,
      latitude: location.latitude,
      longitude: location.longitude,
      elevation: Number.isFinite(location.elevation) ? location.elevation : 0,
      settlement: location.feature_code?.startsWith('PPL') ?? true,
      population: location.population ?? 0,
    }))
}

export async function searchAlpineLocations(query: string, signal: AbortSignal): Promise<Place[]> {
  // The place search only knows "Söll" and "St Anton", not "Soell" and "Sankt Anton".
  const otherSpelling = query
    .replace(/ae/gi, 'ä').replace(/oe/gi, 'ö').replace(/ue/gi, 'ü')
    .replace(/\bsankt\b/gi, 'st')
  const found = await Promise.all([...new Set([query, otherSpelling])].map((name) => fetchPlaces(name, signal)))
  return [...new Map(found.flat().map((place) => [place.id, place])).values()]
}

function rankAreas(areas: ListedArea[], query: string): Ranked[] {
  const matches = areas.flatMap((area) => {
    const match = matchName(area.name, query)
    return match === null ? [] : [{ area, match }]
  })
  const found = matches.length > 0
    ? matches
    : areas.filter(({ name }) => almostMatches(name, query)).map((area) => ({ area, match: 3 }))
  return found
    // Some areas are on the map twice under nearly the same name; the list has the largest first.
    .filter(({ area }, index) => !found.slice(0, index).some(({ area: kept }) =>
      toWords(kept.name).join('') === toWords(area.name).join('') && distanceKm(kept, area) < 10))
    .map(({ area, match }) => ({
      option: {
        kind: 'area',
        id: `area-${area.latitude},${area.longitude}`,
        name: area.name,
        area: { name: area.name, latitude: area.latitude, longitude: area.longitude },
      },
      score: match + 0.5 + (area.sizeKm < smallAreaKm ? 2 : 0),
      size: area.sizeKm,
    }))
}

function rankPlaces(places: Place[], areas: ListedArea[], query: string): Ranked[] {
  const nearSkiing = (place: Place) => areas.length === 0 || areas.some((area) =>
    area.sizeKm >= smallAreaKm && area.sizeKm <= maxAreaKm &&
    distanceKm(place, area) <= Math.max(area.sizeKm / 2, nearbyKm))
  return places.filter(nearSkiing).map(({ settlement, population, ...resort }) => {
    const around = findSkiArea(areas, resort)
    const skiing = around !== undefined && around.sizeKm >= realAreaKm
    return {
      option: { kind: 'place', id: resort.id, name: resort.name, resort, skiArea: skiing ? around.name : '' },
      // Of all villages with this name, the one people ski in comes first.
      score: (matchName(resort.name, query) ?? 2) + (skiing || areas.length === 0 ? 0 : 1.5) + (settlement ? 0 : 3),
      size: population / 1e6 + (around?.sizeKm ?? 0),
    }
  })
}

/** Finds villages and ski areas together, best match first. */
export async function searchLocations(query: string, signal: AbortSignal): Promise<SearchOption[]> {
  const [areas, places] = await Promise.all([
    loadAreas(),
    searchAlpineLocations(query, signal).catch((error: unknown) => error as Error),
  ])
  signal.throwIfAborted()
  const foundAreas = rankAreas(areas, query)
  // Ski areas can still be found when the place search does not answer.
  if (places instanceof Error && foundAreas.length === 0) throw places
  const foundPlaces = places instanceof Error ? [] : rankPlaces(places, areas, query)
  return [...foundPlaces, ...foundAreas]
    .sort((a, b) => a.score - b.score || b.size - a.size)
    .slice(0, maxOptions)
    .map(({ option }) => option)
}
