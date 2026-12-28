// Fetches places to eat and drink next to the ski runs and lifts in the Alps from OpenStreetMap.
// Run with: npm run data:food
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { gunzipSync } from 'node:zlib'
import { queryOverpass } from './overpass.mjs'

const linesUrl = new URL('../public/data/ski-lines.json.gz', import.meta.url)
const outputUrl = new URL('../public/data/food.geojson', import.meta.url)
const cacheDirectory = new URL('../node_modules/.cache/food/', import.meta.url)
const maxDistanceM = 250
// Bars and clubs are mostly in the village, a bit further from the slope.
const maxDrinksDistanceM = 600
const boxSize = 0.1
const boxesPerQuery = 40
const minimumPlaces = 3_000
const metersPerDegree = 111_320
const amenities = 'restaurant|cafe|fast_food|bar|pub|biergarten'

const kinds = { alpine_hut: 'hut', restaurant: 'restaurant', cafe: 'cafe', fast_food: 'snack', bar: 'bar', pub: 'bar', biergarten: 'bar', nightclub: 'club' }
const apresSki = /apr[eèé]s?[-_\s]*ski/i
const apresSkiNames = /schirm(bar|pub)|umbrella bar|folie douce|mooserwirt|krazy kanguruh/i
const apresSkiTags = ['name', 'alt_name', 'description', 'note', 'cuisine', 'designation', 'tourism', 'website', 'contact:website', 'contact:facebook']
const isApresSki = (tags) => apresSkiNames.test(tags.name ?? '') || apresSkiTags.some((key) => apresSki.test(tags[key] ?? ''))
const servesDrinks = (tags) => ['bar', 'biergarten', 'cocktails', 'nightclub'].some((key) => tags[key] === 'yes')

const { lines } = JSON.parse(gunzipSync(await readFile(linesUrl)).toString())
const segments = new Map()
const boxes = new Map()
const boxOf = (value) => Math.floor(value / boxSize)
const cellOf = (value) => Math.floor(value / 0.01)

for (const { coordinates } of lines) {
  coordinates.forEach(([x, y], index) => {
    const key = `${boxOf(x)},${boxOf(y)}`
    const box = boxes.get(key) ?? [x, y, x, y]
    boxes.set(key, [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x), Math.max(box[3], y)])
    if (index === 0) return
    const previous = coordinates[index - 1]
    for (let cx = cellOf(Math.min(x, previous[0])); cx <= cellOf(Math.max(x, previous[0])); cx += 1) {
      for (let cy = cellOf(Math.min(y, previous[1])); cy <= cellOf(Math.max(y, previous[1])); cy += 1) {
        const cell = `${cx},${cy}`
        if (!segments.has(cell)) segments.set(cell, [])
        segments.get(cell).push([previous, [x, y]])
      }
    }
  })
}

function distanceToSlope([x, y]) {
  const scaleX = metersPerDegree * Math.cos(y * Math.PI / 180)
  let nearest = Infinity
  for (let cx = cellOf(x) - 1; cx <= cellOf(x) + 1; cx += 1) {
    for (let cy = cellOf(y) - 1; cy <= cellOf(y) + 1; cy += 1) {
      for (const [a, b] of segments.get(`${cx},${cy}`) ?? []) {
        const [ax, ay, bx, by] = [(a[0] - x) * scaleX, (a[1] - y) * metersPerDegree, (b[0] - x) * scaleX, (b[1] - y) * metersPerDegree]
        const length = (bx - ax) ** 2 + (by - ay) ** 2
        const along = length === 0 ? 0 : Math.max(0, Math.min(1, -(ax * (bx - ax) + ay * (by - ay)) / length))
        nearest = Math.min(nearest, Math.hypot(ax + along * (bx - ax), ay + along * (by - ay)))
      }
    }
  }
  return nearest
}

function boxesWithMargin(distanceM) {
  const margin = distanceM / metersPerDegree
  return [...boxes.entries()].sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true })).map(([, [west, south, east, north]]) =>
    [south - margin, west - margin * 1.5, north + margin, east + margin * 1.5].map((value) => value.toFixed(4)).join(','))
}

const places = new Map()
await mkdir(cacheDirectory, { recursive: true })

async function fetchPlaces(cachePrefix, distanceM, filters) {
  const bboxes = boxesWithMargin(distanceM)
  const queries = Array.from({ length: Math.ceil(bboxes.length / boxesPerQuery) }, (_, index) =>
    bboxes.slice(index * boxesPerQuery, (index + 1) * boxesPerQuery))
  console.log(`${bboxes.length} boxes, ${queries.length} questions`)
  for (const [index, part] of queries.entries()) {
    // Finished parts are kept, so a run that was stopped can go on. Delete the folder to start over.
    const cacheFile = new URL(`${cachePrefix}${index}-of-${queries.length}.json`, cacheDirectory)
    let elements = await readFile(cacheFile, 'utf8').then(JSON.parse).catch(() => null)
    if (!elements) {
      elements = await queryOverpass(`[out:json][timeout:120];(${part.map((bbox) =>
        filters.map((filter) => `nwr${filter}(${bbox});`).join('')).join('')});out center tags;`)
      await writeFile(cacheFile, JSON.stringify(elements))
      await new Promise((resolve) => setTimeout(resolve, 2_000))
    }
    elements.forEach((element) => places.set(`${element.type}${element.id}`, element))
    console.log(`${index + 1}/${queries.length}: ${elements.length}, ${places.size} in total`)
  }
}

await fetchPlaces('', maxDistanceM, [`["amenity"~"^(${amenities})$"]`, '["tourism"="alpine_hut"]'])
await fetchPlaces('drinks-', maxDrinksDistanceM, ['["amenity"~"^(bar|pub|biergarten|nightclub)$"]'])

const features = [...places.values()].flatMap(({ lon, lat, center, tags }) => {
  const position = [Number((lon ?? center.lon).toFixed(5)), Number((lat ?? center.lat).toFixed(5))]
  const hours = tags.opening_hours ?? ''
  if (tags.access === 'private' || tags.access === 'no' || /^(off|closed)$/i.test(hours)) return []
  const kind = tags.tourism === 'alpine_hut' ? 'hut' : kinds[tags.amenity]
  const drinksOnly = kind === 'bar' || kind === 'club'
  if (distanceToSlope(position) > (drinksOnly ? maxDrinksDistanceM : maxDistanceM)) return []
  const ele = Math.round(Number.parseFloat(tags.ele))
  return [{
    type: 'Feature',
    properties: {
      kind,
      // A restaurant with a bar is in both layers of the map.
      ...(!drinksOnly && servesDrinks(tags) && { bar: 1 }),
      ...(isApresSki(tags) && { apres: 1 }),
      ...(tags.name && { name: tags.name.trim() }),
      ...(ele > 200 && ele < 4500 && { ele }),
      ...(hours && hours.length <= 60 && { hours }),
    },
    geometry: { type: 'Point', coordinates: position },
  }]
})
if (features.length < minimumPlaces) throw new Error(`Only ${features.length} places found; keeping the existing file.`)

await writeFile(outputUrl, `{"type":"FeatureCollection","features":[\n${features.map((feature) => JSON.stringify(feature)).join(',\n')}\n]}\n`)
console.log(`${features.filter(({ properties }) => properties.apres).length} après-ski, ${features.filter(({ properties }) => properties.bar).length} with a bar`)
const count = Object.groupBy(features, ({ properties }) => properties.kind)
console.log(`${features.length} places:`, Object.fromEntries(Object.entries(count).map(([kind, list]) => [kind, list.length])))
