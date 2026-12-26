// Fetches every named ski area in the Alps from OpenStreetMap and writes a small
// overview file for the map, with the lowest and highest lift station of each area.
// Run with: npm run data:ski-areas
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { gunzipSync } from 'node:zlib'
import { lookUpElevations } from './elevation.mjs'
import { queryOverpass } from './overpass.mjs'

const alpsBounds = '43,5,48.7,17.5'
const linesUrl = new URL('../public/data/ski-lines.json.gz', import.meta.url)
const outputUrl = new URL('../public/data/ski-areas.geojson', import.meta.url)
const duplicateDistanceKm = 5

const query = `[out:json][timeout:150];(
way["landuse"="winter_sports"]["name"](${alpsBounds});
relation["landuse"="winter_sports"]["name"](${alpsBounds});
relation["site"="piste"]["name"](${alpsBounds});
);out geom;`

function distanceKm(a, b) {
  const y = (a.latitude - b.latitude) * 111.32
  const x = (a.longitude - b.longitude) * 111.32 * Math.cos(a.latitude * (Math.PI / 180))
  return Math.hypot(x, y)
}

// Sites list their runs and lifts, or only the runs: then lifts that start or end about 100 m away belong too.
const cell = ([longitude, latitude]) => [Math.floor(longitude / 0.001), Math.floor(latitude / 0.001)]
const around = [-1, 0, 1].flatMap((x) => [-1, 0, 1].map((y) => [x, y]))

/** The pieces of outline or, for a site, the runs and lifts that belong to an area. */
function getShapes({ geometry, members = [] }) {
  return [geometry, ...members.map((member) => member.geometry)]
    .filter(Boolean)
    .map((points) => points.filter(Boolean).map(({ lon, lat }) => [lon, lat]))
}

/** Counts how often a line to the east crosses the outline, so its pieces can be in any order. */
function isInside([x, y], shapes) {
  let inside = false
  shapes.forEach((points) => points.slice(1).forEach(([bx, by], index) => {
    const [ax, ay] = points[index]
    if ((ay > y) !== (by > y) && x < ax + ((y - ay) / (by - ay)) * (bx - ax)) inside = !inside
  }))
  return inside
}

function findStations({ bounds, tags, ...element }, lifts) {
  const shapes = getShapes(element)
  const nearby = lifts.filter((ends) => ends.some(([longitude, latitude]) =>
    longitude >= bounds.minlon && longitude <= bounds.maxlon && latitude >= bounds.minlat && latitude <= bounds.maxlat))
  if (tags.site === 'piste') {
    const members = new Set(shapes.flatMap((points) => points.map((point) => cell(point).join())))
    const isClose = (end) => {
      const [x, y] = cell(end)
      return around.some(([dx, dy]) => members.has([x + dx, y + dy].join()))
    }
    return nearby.filter((ends) => ends.every(isClose)).flat()
  }
  return nearby.filter((ends) => ends.some((end) => isInside(end, shapes))).flat()
}

const { lines } = JSON.parse(gunzipSync(await readFile(linesUrl)).toString())
const lifts = lines
  .filter(({ kind, coordinates }) => kind === 'lift' && coordinates.length > 1)
  .map(({ coordinates }) => [coordinates[0], coordinates.at(-1)])
const elements = await queryOverpass(query)

const candidates = elements
  .filter(({ bounds, tags }) =>
    bounds && tags.leisure !== 'stadium' && !/ski_jumping/.test(tags.sport ?? ''))
  .map(({ bounds, tags, ...element }) => ({
    name: tags.name.trim(),
    stations: findStations({ bounds, tags, ...element }, lifts),
    latitude: (bounds.minlat + bounds.maxlat) / 2,
    longitude: (bounds.minlon + bounds.maxlon) / 2,
    sizeKm: distanceKm(
      { latitude: bounds.minlat, longitude: bounds.minlon },
      { latitude: bounds.maxlat, longitude: bounds.maxlon },
    ),
  }))
  .sort((a, b) => b.sizeKm - a.sizeKm)

// The same area is often mapped both as land use and as a site relation; keep the largest.
const areas = []
for (const area of candidates) {
  const duplicate = areas.find((kept) =>
    kept.name.toLowerCase() === area.name.toLowerCase() &&
    distanceKm(kept, area) < Math.max(duplicateDistanceKm, kept.sizeKm / 2))
  if (!duplicate) areas.push(area)
  else if (duplicate.stations.length === 0) duplicate.stations = area.stations
}
if (areas.length < 100) throw new Error(`Only ${areas.length} ski areas found; keeping the existing file.`)

const heights = await lookUpElevations(areas.flatMap(({ stations }) => stations))
let position = 0
areas.forEach((area) => {
  const own = heights.slice(position, position += area.stations.length).map((height) => Math.round(height / 10) * 10)
  if (own.length > 0) area.heights = { bottom: Math.min(...own), top: Math.max(...own) }
})

const round = (value, digits) => Number(value.toFixed(digits))
await mkdir(new URL('.', outputUrl), { recursive: true })
await writeFile(outputUrl, JSON.stringify({
  type: 'FeatureCollection',
  features: areas.map((area) => ({
    type: 'Feature',
    properties: { name: area.name, sizeKm: round(area.sizeKm, 1), ...area.heights },
    geometry: { type: 'Point', coordinates: [round(area.longitude, 5), round(area.latitude, 5)] },
  })),
}))
console.log(`${areas.length} ski areas written, ${areas.filter(({ heights: found }) => found).length} with heights.`)
