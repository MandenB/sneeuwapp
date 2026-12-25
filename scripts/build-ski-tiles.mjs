// Cuts all Alpine ski runs and lifts into vector tiles, so the map only downloads
// what is in view, simplified for the zoom level.
//   npm run data:ski-tiles    cut the tiles from the saved lines, without any download
//   npm run data:ski-refresh  first fetch what changed in OpenStreetMap since last time
import { readFile, writeFile } from 'node:fs/promises'
import { gunzipSync, gzipSync } from 'node:zlib'
import { GeoJSONVT } from '@maplibre/geojson-vt'
import { fromGeojsonVt } from '@maplibre/vt-pbf'
import { bounds, fetchAllLines, fetchChangedLines } from './fetch-ski-lines.mjs'
import { createPMTiles } from './write-pmtiles.mjs'

const linesUrl = new URL('../public/data/ski-lines.json.gz', import.meta.url)
const outputUrl = new URL('../public/data/ski-lines.pmtiles', import.meta.url)
const minZoom = 8
const namesFromZoom = 12
const maxZoom = 13
const extent = 4096
const minimumLines = 10_000

function tileRange(zoom) {
  const count = 2 ** zoom
  const column = (longitude) => Math.floor(((longitude + 180) / 360) * count)
  const row = (latitude) => {
    const radians = latitude * (Math.PI / 180)
    return Math.floor(((1 - Math.asinh(Math.tan(radians)) / Math.PI) / 2) * count)
  }
  return {
    minX: column(bounds.west), maxX: column(bounds.east), minY: row(bounds.north), maxY: row(bounds.south),
  }
}

async function readLines() {
  try {
    return JSON.parse(gunzipSync(await readFile(linesUrl)).toString())
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

async function loadLines(refresh) {
  const saved = await readLines()
  if (saved && !refresh) return saved
  let updated
  try {
    updated = saved ? await fetchChangedLines(saved) : await fetchAllLines()
  } catch (error) {
    if (!saved) throw error
    console.warn(`Could not refresh, using the lines from ${saved.checkedAt}: ${error.message}`)
    return saved
  }
  if (updated.lines.length < minimumLines) {
    throw new Error(`Only ${updated.lines.length} runs and lifts found; keeping the existing files.`)
  }
  await writeFile(linesUrl, gzipSync(JSON.stringify(updated), { level: 9 }))
  return updated
}

const { lines } = await loadLines(process.argv.includes('--refresh'))
const features = lines
  .filter(({ coordinates }) => coordinates.length > 1)
  .map(({ id, kind, difficulty, name, coordinates }) => ({
    type: 'Feature',
    id,
    properties: { kind, difficulty, name },
    geometry: kind === 'piste-area'
      ? { type: 'Polygon', coordinates: [coordinates] }
      : { type: 'LineString', coordinates },
  }))

const options = { maxZoom, extent, buffer: 64, indexMaxZoom: 8 }
const detailed = new GeoJSONVT({ type: 'FeatureCollection', features }, options)
// Names are not drawn when zoomed out, so leave them out to keep those tiles small.
const overview = new GeoJSONVT({
  type: 'FeatureCollection',
  features: features.map(({ properties: { kind, difficulty }, ...feature }) => ({
    ...feature, properties: { kind, difficulty },
  })),
}, options)

const tiles = []
for (let z = minZoom; z <= maxZoom; z += 1) {
  const index = z < namesFromZoom ? overview : detailed
  const { minX, maxX, minY, maxY } = tileRange(z)
  let largest = 0
  const before = tiles.length
  for (let x = minX; x <= maxX; x += 1) {
    for (let y = minY; y <= maxY; y += 1) {
      const tile = index.getTile(z, x, y)
      if (!tile?.features.length) continue
      const data = fromGeojsonVt({ lines: tile }, { version: 2, extent })
      largest = Math.max(largest, data.length)
      tiles.push({ z, x, y, data })
    }
  }
  console.log(`zoom ${z}: ${tiles.length - before} tiles, largest ${Math.round(largest / 1024)} KB uncompressed`)
}

const archive = createPMTiles(tiles, {
  bounds,
  minZoom,
  maxZoom,
  metadata: {
    name: 'Alpine ski runs and lifts',
    attribution: '© OpenStreetMap contributors',
    vector_layers: [{ id: 'lines', fields: { kind: 'String', difficulty: 'String', name: 'String' }, minzoom: minZoom, maxzoom: maxZoom }],
  },
})
await writeFile(outputUrl, archive)
console.log(`${features.length} runs and lifts, ${tiles.length} tiles, ${(archive.length / 1024 / 1024).toFixed(1)} MB`)
