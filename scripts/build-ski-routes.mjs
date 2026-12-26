// Builds the route networks: which run leads to which lift, and the other way around.
// Only for the ski areas listed here, because the result has to be checked per area.
// Run with: npm run data:ski-routes, or for one area: npm run data:ski-routes -- portes-du-soleil
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { queryOverpass } from './overpass.mjs'

const areas = [
  {
    id: 'les-3-vallees',
    name: 'Les 3 Vallées',
    bounds: { south: 45.2, west: 6.47, north: 45.45, east: 6.72 },
    statusUrl: 'https://www.les3vallees.com/en/live/lifts-and-trails-opening',
  },
  {
    id: 'portes-du-soleil',
    name: 'Portes du Soleil',
    bounds: { south: 46.12, west: 6.62, north: 46.35, east: 6.93 },
    statusUrl: 'https://en.portesdusoleil.com/in-winter/openings-slopes-and-lifts/',
    // Lifts on both sides of a village, which people walk between.
    villageWalks: [
      { name: 'Morzine', from: [6.7019, 46.1799], to: [6.7035, 46.1835] },
      { name: 'Les Gets', from: [6.6687, 46.157], to: [6.6698, 46.1608] },
      { name: 'Morgins', from: [6.8581, 46.2367], to: [6.8542, 46.2411] },
    ],
  },
]

const outputDirectory = new URL('../public/data/routes/', import.meta.url)
const cacheDirectory = new URL('../node_modules/.cache/routes/', import.meta.url)
const lifts = new Set([
  'chair_lift', 'gondola', 'cable_car', 'drag_lift', 't-bar', 'j-bar', 'platter', 'magic_carpet', 'mixed_lift', 'rope_tow',
])
const liftsDownToo = new Set(['gondola', 'cable_car', 'mixed_lift'])
const difficulties = {
  novice: 'novice', easy: 'easy', intermediate: 'intermediate', advanced: 'expert', expert: 'expert', freeride: 'freeride', extreme: 'freeride',
}

// Runs and lifts often stop a little short of each other on the map.
const liftGap = 90
const pisteGap = 35
const stationGap = 150
const maxWalkClimb = 20
// The elevation data is a 90 m grid, so it says little about shorter stretches.
const elevationGrid = 90
const flatDrop = 10
const shortFlatDrop = 20
const maxPieceLength = 200
// Runs are drawn downhill. Only believe the elevation data over that when it is this clear.
const wrongWayClimb = 40
const maxVillageSnap = 60
const streetDetour = 1.3
const maxWalkFromRunEnd = 300

const key = ([longitude, latitude]) => `${longitude},${latitude}`
const round = (value) => Number(value.toFixed(6))

function createProjection({ south, north, west }) {
  const scaleY = 111_320
  const scaleX = scaleY * Math.cos(((south + north) / 2) * (Math.PI / 180))
  return ([longitude, latitude]) => [(longitude - west) * scaleX, (latitude - south) * scaleY]
}

function nearestOnLine(point, line, project) {
  const [px, py] = project(point)
  let best = { distance: Infinity }
  for (let index = 1; index < line.length; index += 1) {
    const [ax, ay] = project(line[index - 1])
    const [bx, by] = project(line[index])
    const [dx, dy] = [bx - ax, by - ay]
    const lengthSquared = dx * dx + dy * dy
    const t = lengthSquared ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lengthSquared)) : 0
    const distance = Math.hypot(px - ax - t * dx, py - ay - t * dy)
    if (distance < best.distance) best = { distance, index, t }
  }
  return best
}

async function getElevations(points) {
  const file = new URL('elevations.json', cacheDirectory)
  const known = JSON.parse(await readFile(file, 'utf8').catch(() => '{}'))
  const missing = [...new Set(points.map(key))].filter((point) => !(point in known))
  for (let start = 0; start < missing.length; start += 100) {
    const batch = missing.slice(start, start + 100).map((point) => point.split(','))
    const url = `https://api.open-meteo.com/v1/elevation?latitude=${batch.map((p) => p[1])}&longitude=${batch.map((p) => p[0])}`
    for (let attempt = 1; ; attempt += 1) {
      const response = await fetch(url)
      if (response.ok) {
        const { elevation } = await response.json()
        batch.forEach((point, index) => { known[point.join(',')] = elevation[index] })
        break
      }
      if (attempt === 5) throw new Error(`Elevation request returned ${response.status}.`)
      await new Promise((resolve) => setTimeout(resolve, attempt * 20_000))
    }
    await writeFile(file, JSON.stringify(known))
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
  return points.map((point) => known[key(point)])
}

function isInUse(tags) {
  return tags.abandoned !== 'yes' && tags['piste:abandoned'] !== 'yes' && tags['piste:status'] !== 'closed' &&
    !(tags.aerialway && tags.access === 'private')
}

function buildLines(elements) {
  return elements.flatMap(({ id, tags = {}, geometry = [] }) => {
    const points = geometry.filter(Boolean).map(({ lon, lat }) => [round(lon), round(lat)])
    const isLift = Boolean(tags.aerialway)
    if (points.length < 2 || !isInUse(tags) || tags.area === 'yes' || (isLift && !lifts.has(tags.aerialway))) return []
    return [{
      id,
      kind: isLift ? 'lift' : 'piste',
      type: tags.aerialway ?? '',
      name: tags.name ?? tags['piste:name'] ?? tags['piste:ref'] ?? tags.ref ?? '',
      difficulty: isLift ? '' : difficulties[tags['piste:difficulty']] ?? 'unknown',
      bothWays: isLift
        ? tags.oneway === 'no' || (tags.oneway !== 'yes' && liftsDownToo.has(tags.aerialway))
        : false,
      points,
      stops: new Set([key(points[0]), key(points.at(-1))]),
    }]
  })
}

/** Finds where lines meet, adding a point to a run when something joins it halfway. */
function connectLines(lines, project) {
  const pistes = lines.filter(({ kind }) => kind === 'piste')
  const distance = (a, b) => Math.hypot(project(a)[0] - project(b)[0], project(a)[1] - project(b)[1])
  const ends = lines.flatMap((line) => [line.points[0], line.points.at(-1)].map((point) => ({ line, point })))

  const uses = new Map()
  pistes.forEach(({ points }) => new Set(points.map(key)).forEach((point) => uses.set(point, (uses.get(point) ?? 0) + 1)))
  const endKeys = new Set(ends.map(({ point }) => key(point)))
  pistes.forEach(({ points, stops }) => points.forEach((point) => {
    if (uses.get(key(point)) > 1 || endKeys.has(key(point))) stops.add(key(point))
  }))

  const walks = new Map()
  const addWalk = (from, to) => {
    if (key(from) !== key(to)) walks.set([key(from), key(to)].sort().join('|'), [from, to])
  }
  ends.forEach(({ line, point }) => {
    const gap = line.kind === 'lift' ? liftGap : pisteGap
    pistes.forEach((piste) => {
      if (piste === line || piste.points.some((other) => key(other) === key(point))) return
      const nearest = nearestOnLine(point, piste.points, project)
      if (nearest.distance > gap) return
      const [a, b] = [piste.points[nearest.index - 1], piste.points[nearest.index]]
      const join = [round(a[0] + (b[0] - a[0]) * nearest.t), round(a[1] + (b[1] - a[1]) * nearest.t)]
      if (key(join) !== key(a) && key(join) !== key(b)) piste.points.splice(nearest.index, 0, join)
      piste.stops.add(key(join))
      addWalk(point, join)
    })
    if (line.kind !== 'lift') return
    ends.forEach((other) => {
      if (other.line !== line && other.line.kind === 'lift' && distance(point, other.point) <= stationGap) addWalk(point, other.point)
    })
  })

  const lengthOf = (points) => points.slice(1).reduce((sum, point, index) => sum + distance(points[index], point), 0)
  const pieces = lines.flatMap((line) => {
    if (line.kind === 'lift') return [{ line, points: line.points, length: lengthOf(line.points) }]
    const result = []
    line.length = lengthOf(line.points)
    let current = [line.points[0]]
    line.points.slice(1).forEach((point) => {
      current.push(point)
      // Extra stops on long runs, so a route can start and end close to where you tap.
      if (line.stops.has(key(point)) || lengthOf(current) >= maxPieceLength) {
        result.push({ line, points: current, length: lengthOf(current) })
        current = [point]
      }
    })
    return result
  })
  return { pieces, walks: [...walks.values()].map((points) => ({ points, length: lengthOf(points) })) }
}

function findLargestGroup(nodeCount, edges) {
  const parent = Array.from({ length: nodeCount }, (_, index) => index)
  const find = (node) => {
    while (parent[node] !== node) { parent[node] = parent[parent[node]]; node = parent[node] }
    return node
  }
  edges.forEach(({ from, to }) => { parent[find(from)] = find(to) })
  const sizes = new Map()
  parent.forEach((_, node) => sizes.set(find(node), (sizes.get(find(node)) ?? 0) + 1))
  const [largest] = [...sizes].sort((a, b) => b[1] - a[1])[0]
  return (node) => find(node) === largest
}

async function buildNetwork({ id, name, bounds, villageWalks = [] }) {
  const bbox = `${bounds.south},${bounds.west},${bounds.north},${bounds.east}`
  const rawFile = new URL(`${id}.json`, cacheDirectory)
  const useCache = process.argv.includes('--cached')
  const elements = useCache
    ? JSON.parse(await readFile(rawFile, 'utf8'))
    : await queryOverpass(`[out:json][timeout:100];(way["piste:type"~"^(downhill|connection)$"](${bbox});way["aerialway"](${bbox}););out tags geom;`)
  if (!useCache) await writeFile(rawFile, JSON.stringify(elements))

  const lines = buildLines(elements)
  const { pieces, walks } = connectLines(lines, createProjection(bounds))
  const nodes = []
  const nodeIndex = new Map()
  const nodeFor = (point) => {
    if (!nodeIndex.has(key(point))) { nodeIndex.set(key(point), nodes.length); nodes.push(point) }
    return nodeIndex.get(key(point))
  }
  pieces.forEach((piece) => { piece.from = nodeFor(piece.points[0]); piece.to = nodeFor(piece.points.at(-1)) })
  walks.forEach((walk) => { walk.from = nodeFor(walk.points[0]); walk.to = nodeFor(walk.points[1]) })
  const elevations = await getElevations(nodes)
  const elevationAt = (point) => elevations[nodeIndex.get(key(point))]

  const edges = pieces.map(({ line, points, length, from, to }) => {
    // The direction follows from the whole run, as short pieces are too flat to tell.
    const drop = elevationAt(line.points[0]) - elevationAt(line.points.at(-1))
    const bothWays = line.kind === 'lift' ? line.bothWays : Math.abs(drop) < (line.length < elevationGrid ? shortFlatDrop : flatDrop)
    const backwards = line.kind === 'lift' ? drop > flatDrop : drop < -wrongWayClimb
    return {
      from: backwards ? to : from,
      to: backwards ? from : to,
      kind: line.kind,
      ...(line.type && { type: line.type }),
      ...(line.difficulty && { difficulty: line.difficulty }),
      name: line.name,
      length: Math.round(length),
      ...(bothWays && { bothWays: true }),
      points: backwards ? [...points].reverse() : points,
    }
  })
  walks.forEach(({ from, to, points, length }) => {
    if (length > elevationGrid / 2 && Math.abs(elevations[from] - elevations[to]) > maxWalkClimb) return
    edges.push({ from, to, kind: 'walk', name: '', length: Math.round(length), bothWays: true, points })
  })

  const project = createProjection(bounds)
  const distance = (a, b) => Math.hypot(project(a)[0] - project(b)[0], project(a)[1] - project(b)[1])
  const liftEnds = [...new Set(edges.filter(({ kind }) => kind === 'lift').flatMap(({ from, to }) => [from, to]))]
  villageWalks.forEach((walk) => {
    const [from, to] = [walk.from, walk.to].map((point) => {
      const nearest = liftEnds.reduce((best, node) => distance(nodes[node], point) < distance(nodes[best], point) ? node : best)
      if (distance(nodes[nearest], point) > maxVillageSnap) throw new Error(`No lift found for the walk through ${walk.name}.`)
      return nearest
    })
    const length = Math.round(distance(nodes[from], nodes[to]) * streetDetour)
    edges.push({ from, to, kind: 'walk', name: walk.name, length, bothWays: true, points: [nodes[from], nodes[to]] })
  })

  // Runs that end in a village, a short walk from the next lift.
  const left = new Set(edges.flatMap(({ from, to, bothWays }) => bothWays ? [from, to] : [from]))
  const liftStarts = [...new Set(edges.filter(({ kind }) => kind === 'lift').map(({ from }) => from))]
  const runEnds = new Set(edges.filter(({ kind, to }) => kind === 'piste' && !left.has(to)).map(({ to }) => to))
  runEnds.forEach((from) => {
    const [to] = liftStarts
      .filter((node) => distance(nodes[node], nodes[from]) <= maxWalkFromRunEnd && Math.abs(elevations[node] - elevations[from]) <= maxWalkClimb)
      .sort((a, b) => distance(nodes[a], nodes[from]) - distance(nodes[b], nodes[from]))
    if (to === undefined) return
    const length = Math.round(distance(nodes[from], nodes[to]) * streetDetour)
    edges.push({ from, to, kind: 'walk', name: '', length, bothWays: true, points: [nodes[from], nodes[to]] })
  })

  const inLargestGroup = findLargestGroup(nodes.length, edges)
  const kept = edges.filter(({ from }) => inLargestGroup(from))
  const newIndex = new Map()
  const keptNodes = []
  const renumber = (node) => {
    if (!newIndex.has(node)) { newIndex.set(node, keptNodes.length); keptNodes.push([...nodes[node], Math.round(elevations[node])]) }
    return newIndex.get(node)
  }
  kept.forEach((edge) => { edge.from = renumber(edge.from); edge.to = renumber(edge.to) })
  const dropped = edges.filter((edge) => !kept.includes(edge))
  console.log(`${name}: ${keptNodes.length} points, ${kept.length} connections; ${dropped.length} not connected to the rest`)
  await writeFile(new URL(`${id}.json`, outputDirectory), JSON.stringify({ nodes: keptNodes, edges: kept }))
}

await mkdir(outputDirectory, { recursive: true })
await mkdir(cacheDirectory, { recursive: true })
const chosen = process.argv.slice(2).filter((argument) => !argument.startsWith('--'))
const unknown = chosen.find((id) => !areas.some((area) => area.id === id))
if (unknown) throw new Error(`There is no ski area called ${unknown} in this script.`)
for (const area of areas) {
  if (chosen.length === 0 || chosen.includes(area.id)) await buildNetwork(area)
}
await writeFile(new URL('index.json', outputDirectory), JSON.stringify(areas.map(({ id, name, bounds, statusUrl }) => ({ id, name, bounds, statusUrl }))))
