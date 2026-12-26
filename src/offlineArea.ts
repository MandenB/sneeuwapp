import type { Map as MapLibreMap, VectorTileSource } from 'maplibre-gl'
import { listSavedSkiRuns, loadSkiRuns, skiRunsKey, skiRunsMaxZoom, skiRunsMinZoom } from './skiRuns.ts'
import { findSkiArea, loadAreas } from './search.ts'
import type { RouteArea } from './routing.ts'

type Bounds = RouteArea['bounds']
export type OfflineArea = { name: string; bounds: Bounds; routeFile?: string }
/** `absent` counts parts that the map servers do not have, so they are not seen as lost. */
export type SavedArea = { name: string; complete: boolean; absent: number; bounds?: Bounds }
export type AreaState = { status: 'none' | 'saved' | 'incomplete'; missingMegabytes: number }
type Tile = [z: number, x: number, y: number]

export const terrainTiles = 'https://tiles.mapterhorn.com/{z}/{x}/{y}.webp'
/** Beyond this zoom the 3D mountains are drawn from the same data instead of downloading more. */
export const terrainMaxZoom = 12
const baseMinZoom = 5
const baseMaxZoom = 14
const horizonMaxZoom = 10
const minHalfSizeKm = 4
const parallelDownloads = 4
const maxMapWaitMs = 15_000
// Average download size per tile, measured for Les 3 Vallées.
const averageKb = { terrain: 175, base: 26, runs: 8, other: 1350 }
const savedAreasKey = 'alpine-report-saved-areas'
const savedCacheName = 'saved-v1'
const savedListKey = `${import.meta.env.BASE_URL}saved-areas.json`
const baseTilesKey = 'https://tiles.openfreemap.org/planet/{z}/{x}/{y}.pbf'
const dataUrl = `${import.meta.env.BASE_URL}data/`

const kmPerDegree = 111.32

function kmPerLongitude(latitude: number) {
  return kmPerDegree * Math.cos(latitude * Math.PI / 180)
}

/** The ski area around a place, or simply its surroundings when there is none. */
export async function findOfflineArea(name: string, latitude: number, longitude: number): Promise<OfflineArea> {
  const routeAreas = await fetch(`${dataUrl}routes/index.json`).then((response) => response.json()) as RouteArea[]
  const routeArea = routeAreas.find(({ bounds }) =>
    latitude >= bounds.south && latitude <= bounds.north && longitude >= bounds.west && longitude <= bounds.east)
  if (routeArea) return { name: routeArea.name, bounds: routeArea.bounds, routeFile: `${routeArea.id}.json` }

  const around = findSkiArea(await loadAreas(), { latitude, longitude })
  const { latitude: lat, longitude: lng } = around ?? { latitude, longitude }
  const halfKm = Math.max(minHalfSizeKm, (around?.sizeKm ?? 0) / 2)
  const bounds = {
    south: Math.min(latitude, lat - halfKm / kmPerDegree),
    north: Math.max(latitude, lat + halfKm / kmPerDegree),
    west: Math.min(longitude, lng - halfKm / kmPerLongitude(lat)),
    east: Math.max(longitude, lng + halfKm / kmPerLongitude(lat)),
  }
  return { name: around?.name ?? name, bounds }
}

function listTiles({ south, west, north, east }: Bounds, minZoom: number, maxZoom: number, margin = 0): Tile[] {
  const tiles: Tile[] = []
  for (let z = minZoom; z <= maxZoom; z += 1) {
    const size = 2 ** z
    const column = (longitude: number) => Math.floor((longitude + 180) / 360 * size)
    const row = (latitude: number) =>
      Math.floor((1 - Math.asinh(Math.tan(latitude * Math.PI / 180)) / Math.PI) / 2 * size)
    // Looking at the mountains at an angle also shows what lies around the area.
    const extra = z >= 9 && z <= horizonMaxZoom ? margin : 0
    for (let x = column(west) - extra; x <= column(east) + extra; x += 1) {
      for (let y = row(north) - extra; y <= row(south) + extra; y += 1) tiles.push([z, x, y])
    }
  }
  return tiles
}

function listAreaTiles(bounds: Bounds) {
  return {
    terrain: listTiles(bounds, baseMinZoom, terrainMaxZoom, 1),
    base: listTiles(bounds, baseMinZoom, baseMaxZoom, 1),
    runs: listTiles(bounds, skiRunsMinZoom, skiRunsMaxZoom, 1),
  }
}

/** Looks at what is really stored, because a browser can clear files or a download can be cut off. */
async function findMissing({ bounds }: OfflineArea) {
  const { terrain, base, runs } = listAreaTiles(bounds)
  const [mapFiles, runFiles] = await Promise.all([
    caches.has(savedCacheName)
      .then((exists) => exists ? caches.open(savedCacheName).then((cache) => cache.keys()) : [])
      .then((keys) => new Set(keys.map(({ url }) => url))),
    listSavedSkiRuns(),
  ])
  // public/sw.js stores base map tiles without the release in their address.
  const count = {
    terrain: terrain.filter((tile) => !mapFiles.has(fillTemplate(terrainTiles, tile))).length,
    base: base.filter((tile) => !mapFiles.has(fillTemplate(baseTilesKey, tile))).length,
    runs: runs.filter((tile) => !runFiles.has(skiRunsKey(...tile))).length,
  }
  const kilobytes = count.terrain * averageKb.terrain + count.base * averageKb.base + count.runs * averageKb.runs
  return { total: count.terrain + count.base + count.runs, kilobytes }
}

export async function checkArea(area: OfflineArea): Promise<AreaState> {
  const saved = (await loadSavedAreas()).find(({ name }) => name === area.name)
  const { total, kilobytes } = await findMissing(area)
  // Lists saved by the first version have no bounds yet.
  if (saved && !saved.bounds) await storeSavedArea({ ...saved, bounds: area.bounds })
  const status = !saved ? 'none' : saved.complete && total <= saved.absent ? 'saved' : 'incomplete'
  return { status, missingMegabytes: Math.max(1, Math.round((kilobytes + (saved ? 0 : averageKb.other)) / 1000)) }
}

function fillTemplate(template: string, [z, x, y]: Tile) {
  return template.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y))
}

/** The service worker (public/sw.js) stores a map file for good when asked with ?save. */
async function saveMapFile(url: string) {
  const response = await fetch(`${url}?save`)
  if (!response.ok) throw new Error(`Saving a map part returned ${response.status}.`)
}

async function saveApp() {
  const response = await fetch(`${import.meta.env.BASE_URL}?save-app`)
  if (!response.ok) throw new Error(`Saving the app returned ${response.status}.`)
}

async function loadIntoCache(url: string) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Saving the app returned ${response.status}.`)
  await response.arrayBuffer()
}

function listMapFiles(map: MapLibreMap): string[] {
  const { glyphs, sprite } = map.getStyle()
  const files = ['https://tiles.openfreemap.org/styles/positron', 'https://tiles.openfreemap.org/planet']
  if (typeof sprite === 'string') {
    const scale = window.devicePixelRatio > 1 ? '@2x' : ''
    files.push(`${sprite}${scale}.json`, `${sprite}${scale}.png`)
  }
  if (glyphs) {
    ['Noto Sans Regular', 'Noto Sans Italic', 'Noto Sans Bold'].forEach((font) => {
      ['0-255', '256-511'].forEach((range) => {
        files.push(glyphs.replace('{fontstack}', encodeURIComponent(font)).replace('{range}', range))
      })
    })
  }
  return files
}

/** What someone is looking at goes first; saving continues when that is there. */
async function waitForMap(map: MapLibreMap) {
  const until = Date.now() + maxMapWaitMs
  const busy = () => {
    try {
      return !map.areTilesLoaded()
    } catch {
      // The map was closed in the meantime.
      return false
    }
  }
  while (busy() && Date.now() < until) await new Promise((resolve) => window.setTimeout(resolve, 250))
}

/** Downloads everything the map needs for one ski area. Parts that are already saved are skipped. */
export async function saveArea(map: MapLibreMap, area: OfflineArea, onProgress: (share: number) => void) {
  const baseTemplate = (map.getSource('openmaptiles') as VectorTileSource | undefined)?.tiles?.[0]
  if (!baseTemplate) throw new Error('The map is not loaded yet.')
  // Ask the browser not to clear this when the device runs low on space.
  await navigator.storage?.persist?.().catch(() => false)

  // Noted before the download starts, so it can continue after the page was closed.
  await storeSavedArea({ name: area.name, complete: false, absent: 0, bounds: area.bounds })
  const { terrain, base, runs } = listAreaTiles(area.bounds)
  const dataFiles = ['ski-areas.geojson', 'food.geojson', 'routes/index.json', ...(area.routeFile ? [`routes/${area.routeFile}`] : [])]
  const jobs = [
    ...listMapFiles(map).map((url) => () => saveMapFile(url)),
    saveApp,
    ...dataFiles.map((file) => () => loadIntoCache(dataUrl + file)),
    ...runs.map((tile) => async () => { await loadSkiRuns(...tile) }),
    ...terrain.map((tile) => () => saveMapFile(fillTemplate(terrainTiles, tile))),
    ...base.map((tile) => () => saveMapFile(fillTemplate(baseTemplate, tile))),
  ]

  let next = 0
  let finished = 0
  const work = async () => {
    while (next < jobs.length) {
      const job = jobs[next]
      next += 1
      await waitForMap(map)
      try {
        await job()
      } catch {
        // One dropped connection should not throw away the whole download.
        await job()
      }
      finished += 1
      onProgress(finished / jobs.length)
    }
  }
  try {
    await Promise.all(Array.from({ length: parallelDownloads }, work))
  } catch (error) {
    next = jobs.length
    throw error
  }
  const { total } = await findMissing(area)
  await storeSavedArea({ name: area.name, complete: true, absent: total, bounds: area.bounds })
}

function parseSavedAreas(text: string | null | undefined): SavedArea[] {
  try {
    const saved: unknown = JSON.parse(text ?? '[]')
    return Array.isArray(saved) ? saved.filter((area) => typeof area?.name === 'string') : []
  } catch {
    return []
  }
}

/** The saved areas as far as they are known without waiting. */
export function readSavedAreas(): SavedArea[] {
  try {
    return parseSavedAreas(window.localStorage.getItem(savedAreasKey))
  } catch {
    // Storage is blocked: the copy next to the map files may still be there.
    return []
  }
}

export function isInSavedArea(areas: SavedArea[], latitude: number, longitude: number): boolean {
  return areas.some(({ complete, bounds }) => complete && bounds !== undefined &&
    latitude >= bounds.south && latitude <= bounds.north && longitude >= bounds.west && longitude <= bounds.east)
}

/** The list is kept in two places, so losing one of them does not lose the saved map. */
export async function loadSavedAreas(): Promise<SavedArea[]> {
  const local = readSavedAreas()
  if (local.length > 0) return local
  const copy = await caches.match(savedListKey, { cacheName: savedCacheName })
  return parseSavedAreas(await copy?.text())
}

async function storeSavedArea(area: SavedArea) {
  const others = (await loadSavedAreas()).filter(({ name }) => name !== area.name)
  const text = JSON.stringify([...others, area])
  try {
    window.localStorage.setItem(savedAreasKey, text)
  } catch {
    // The copy below is enough.
  }
  await (await caches.open(savedCacheName)).put(savedListKey, new Response(text))
}

export async function removeSavedAreas() {
  window.localStorage.removeItem(savedAreasKey)
  await caches.delete(savedCacheName)
}
