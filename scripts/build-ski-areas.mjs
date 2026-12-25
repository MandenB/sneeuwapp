// Fetches every named ski area in the Alps from OpenStreetMap and writes a small
// overview file for the map. Run with: npm run data:ski-areas
import { mkdir, writeFile } from 'node:fs/promises'
import { queryOverpass } from './overpass.mjs'

const alpsBounds = '43,5,48.7,17.5'
const outputUrl = new URL('../public/data/ski-areas.geojson', import.meta.url)
const duplicateDistanceKm = 5

const query = `[out:json][timeout:150];(
way["landuse"="winter_sports"]["name"](${alpsBounds});
relation["landuse"="winter_sports"]["name"](${alpsBounds});
relation["site"="piste"]["name"](${alpsBounds});
);out tags bb;`

function distanceKm(a, b) {
  const y = (a.latitude - b.latitude) * 111.32
  const x = (a.longitude - b.longitude) * 111.32 * Math.cos(a.latitude * (Math.PI / 180))
  return Math.hypot(x, y)
}

const elements = await queryOverpass(query)

const candidates = elements
  .filter(({ bounds, tags }) =>
    bounds && tags.leisure !== 'stadium' && !/ski_jumping/.test(tags.sport ?? ''))
  .map(({ bounds, tags }) => ({
    name: tags.name.trim(),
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
  const duplicate = areas.some((kept) =>
    kept.name.toLowerCase() === area.name.toLowerCase() &&
    distanceKm(kept, area) < Math.max(duplicateDistanceKm, kept.sizeKm / 2))
  if (!duplicate) areas.push(area)
}
if (areas.length < 100) throw new Error(`Only ${areas.length} ski areas found; keeping the existing file.`)

const round = (value, digits) => Number(value.toFixed(digits))
await mkdir(new URL('.', outputUrl), { recursive: true })
await writeFile(outputUrl, JSON.stringify({
  type: 'FeatureCollection',
  features: areas.map((area) => ({
    type: 'Feature',
    properties: { name: area.name, sizeKm: round(area.sizeKm, 1) },
    geometry: { type: 'Point', coordinates: [round(area.longitude, 5), round(area.latitude, 5)] },
  })),
}))
console.log(`${areas.length} ski areas written.`)
