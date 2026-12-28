// Downloads downhill runs and lifts in the Alps from OpenStreetMap.
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { queryOverpass } from './overpass.mjs'

export const bounds = { south: 43, west: 5, north: 48.7, east: 17.5 }
const cellSize = { latitude: 1, longitude: 1.25 }
const cacheDirectory = new URL('../node_modules/.cache/ski-lines/', import.meta.url)
const dayMs = 24 * 60 * 60 * 1000
const liftTypes = 'chair_lift|gondola|cable_car|drag_lift|t-bar|j-bar|platter|magic_carpet|mixed_lift|rope_tow'

const selectLines = (bbox) =>
  `(way["piste:type"="downhill"](${bbox});way["aerialway"~"^(${liftTypes})$"](${bbox});)`

const difficulties = {
  novice: 'novice',
  easy: 'easy',
  intermediate: 'intermediate',
  advanced: 'expert',
  expert: 'expert',
  freeride: 'freeride',
}

// Most runs are mapped as a centre line; some (also) as an area with their real edges.
function lineKind(tags, points) {
  if (tags.aerialway) return 'lift'
  const [first, last] = [points[0], points.at(-1)]
  const closed = points.length > 3 && first.lat === last.lat && first.lon === last.lon
  return closed && tags.area === 'yes' ? 'piste-area' : 'piste'
}

function toLine({ id, tags = {}, geometry }) {
  const points = geometry.filter(Boolean)
  return {
    id,
    kind: lineKind(tags, points),
    difficulty: difficulties[tags['piste:difficulty'] ?? tags.difficulty] ?? 'unknown',
    ...(tags.aerialway && { liftType: tags.aerialway }),
    name: tags.name ?? tags['name:en'] ?? tags['piste:ref'] ?? tags.ref ?? tags.local_ref ?? '',
    coordinates: points.map(({ lon, lat }) => [
      Number(lon.toFixed(6)), Number(lat.toFixed(6)),
    ]),
  }
}

// A day of overlap, so changes that reach the Overpass server late are not missed.
const checkedAt = (time) => new Date(time - dayMs).toISOString().replace(/\.\d+Z$/, 'Z')

async function readCache(file) {
  try {
    const { mtimeMs } = await stat(file)
    return Date.now() - mtimeMs > dayMs ? null : { time: mtimeMs, elements: JSON.parse(await readFile(file, 'utf8')) }
  } catch {
    return null
  }
}

/** Downloads everything, one grid cell at a time. Finished cells are cached for a day. */
export async function fetchAllLines() {
  await mkdir(cacheDirectory, { recursive: true })
  const lines = new Map()
  let oldest = Date.now()
  for (let south = bounds.south; south < bounds.north; south += cellSize.latitude) {
    for (let west = bounds.west; west < bounds.east; west += cellSize.longitude) {
      const north = Math.min(south + cellSize.latitude, bounds.north)
      const east = Math.min(west + cellSize.longitude, bounds.east)
      const bbox = `${south},${west},${north},${east}`
      const cacheFile = new URL(`${bbox}.json`, cacheDirectory)
      let cell = await readCache(cacheFile)
      if (!cell) {
        cell = {
          time: Date.now(),
          elements: await queryOverpass(`[out:json][timeout:150];${selectLines(bbox)};out tags geom;`),
        }
        await writeFile(cacheFile, JSON.stringify(cell.elements))
        // Leave the shared public server some room between requests.
        await new Promise((resolve) => setTimeout(resolve, 2_000))
      }
      oldest = Math.min(oldest, cell.time)
      // Ways that cross a cell border are returned by both cells.
      cell.elements.forEach((element) => lines.set(element.id, toLine(element)))
      console.log(`${bbox}: ${cell.elements.length} lines, ${lines.size} in total`)
    }
  }
  return { checkedAt: checkedAt(oldest), lines: [...lines.values()] }
}

/** Downloads only what was added or changed since the last check, and drops what is gone. */
export async function fetchChangedLines(previous) {
  const startedAt = Date.now()
  const bbox = `${bounds.south},${bounds.west},${bounds.north},${bounds.east}`
  const since = `(newer:"${previous.checkedAt}")`
  // First the ids of all current lines, to spot removals. Then the full changed lines:
  // edited ones, and ones with a moved point, which does not count as an edit of the line.
  const elements = await queryOverpass(`[out:json][timeout:150];
${selectLines(bbox)}->.all;
.all out ids;
node(w.all)${since}->.moved;
(way.all${since};way.all(bn.moved););
out tags geom;`)

  const currentIds = new Set(elements.map(({ id }) => id))
  const changed = elements.filter(({ geometry }) => geometry).map(toLine)
  const known = new Map(previous.lines.map((line) => [line.id, line]))
  const removed = previous.lines.filter(({ id }) => !currentIds.has(id)).length
  if (removed > previous.lines.length * 0.1) {
    throw new Error(`${removed} of ${previous.lines.length} lines seem to be gone; not trusting this update.`)
  }
  const added = changed.filter(({ id }) => !known.has(id)).length
  changed.forEach((line) => known.set(line.id, line))
  const lines = [...known.values()].filter(({ id }) => currentIds.has(id))
  const missing = currentIds.size - lines.length
  console.log(`${added} added, ${changed.length - added} checked again, ${removed} removed${missing ? `, ${missing} without shape` : ''}`)
  return { checkedAt: checkedAt(startedAt), lines }
}
