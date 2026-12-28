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
const liftLabels = {
  gondola: 'Gondola',
  cable_car: 'Cable car',
  chair_lift: 'Chairlift',
  mixed_lift: 'Gondola and chairlift',
  drag_lift: 'Drag lift',
  't-bar': 'Drag lift',
  'j-bar': 'Drag lift',
  platter: 'Drag lift',
  rope_tow: 'Rope tow',
  magic_carpet: 'Magic carpet',
}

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

/** The point halfway along a line, measured over its length. */
function middleOf(coordinates) {
  const scaleX = Math.cos(coordinates[0][1] * (Math.PI / 180))
  const lengths = coordinates.slice(1).map(([x, y], index) =>
    Math.hypot((x - coordinates[index][0]) * scaleX, y - coordinates[index][1]))
  let left = lengths.reduce((sum, length) => sum + length, 0) / 2
  const index = Math.max(0, lengths.findIndex((length) => {
    if (left <= length) return true
    left -= length
    return false
  }))
  const [from, to] = [coordinates[index], coordinates[index + 1]]
  const share = lengths[index] ? left / lengths[index] : 0
  return [from[0] + (to[0] - from[0]) * share, from[1] + (to[1] - from[1]) * share]
}

const { lines } = await loadLines(process.argv.includes('--refresh'))
const features = lines
  .filter(({ coordinates }) => coordinates.length > 1)
  .map(({ id, kind, difficulty, liftType, name, coordinates }) => ({
    type: 'Feature',
    id,
    properties: { kind, difficulty, name, ...(liftLabels[liftType] && { liftType: liftLabels[liftType] }) },
    geometry: kind === 'piste-area'
      ? { type: 'Polygon', coordinates: [coordinates] }
      : { type: 'LineString', coordinates },
  }))

// Many lifts are too short for a text along the line, so each gets one point for its label.
const liftLabelPoints = features
  .filter(({ properties }) => properties.kind === 'lift' && properties.liftType)
  .map(({ id, properties: { name, liftType }, geometry }) => ({
    type: 'Feature',
    id,
    properties: { kind: 'lift-label', name, liftType },
    geometry: { type: 'Point', coordinates: middleOf(geometry.coordinates) },
  }))

const options = { maxZoom, extent, buffer: 64, indexMaxZoom: 8 }
const detailed = new GeoJSONVT({ type: 'FeatureCollection', features: [...features, ...liftLabelPoints] }, options)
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
    vector_layers: [{ id: 'lines', fields: { kind: 'String', difficulty: 'String', name: 'String', liftType: 'String' }, minzoom: minZoom, maxzoom: maxZoom }],
  },
})
await writeFile(outputUrl, archive)
console.log(`${features.length} runs and lifts, ${tiles.length} tiles, ${(archive.length / 1024 / 1024).toFixed(1)} MB`)
