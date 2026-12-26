export type Position = [longitude: number, latitude: number]

export type RouteArea = {
  id: string
  name: string
  bounds: { south: number; west: number; north: number; east: number }
  /** The ski area's own page with what is open today. */
  statusUrl: string
}

type RouteEdge = {
  from: number
  to: number
  kind: 'piste' | 'lift' | 'walk'
  type?: string
  difficulty?: string
  name: string
  length: number
  bothWays?: boolean
  points: Position[]
}

export type RouteNetwork = {
  nodes: [longitude: number, latitude: number, elevation: number][]
  edges: RouteEdge[]
}

export type MaxDifficulty = 'easy' | 'intermediate' | 'all' | 'freeride'

export type RouteStep = {
  kind: RouteEdge['kind']
  type: string
  name: string
  difficulty: string
  length: number
  climb: number
  points: Position[]
}

export type Route = {
  steps: RouteStep[]
  pisteLength: number
  descent: number
  liftCount: number
  minutes: number
}

const allowedDifficulties: Record<MaxDifficulty, Set<string>> = {
  easy: new Set(['novice', 'easy']),
  intermediate: new Set(['novice', 'easy', 'intermediate']),
  all: new Set(['novice', 'easy', 'intermediate', 'expert', 'unknown']),
  freeride: new Set(['novice', 'easy', 'intermediate', 'expert', 'unknown', 'freeride']),
}

// Rough speeds in metres per second. They decide which route is quickest.
const skiSpeed = 6
const walkSpeed = 1
const liftSpeeds: Record<string, number> = { gondola: 5, cable_car: 7, chair_lift: 3.5, mixed_lift: 4 }
const defaultLiftSpeed = 2.5
const liftWaitSeconds = 180
const rideDownPenaltySeconds = 600
const shortWalkMeters = 25
const shortLinkMeters = 200

export function distanceMeters(a: Position, b: Position): number {
  const y = (a[1] - b[1]) * 111_320
  const x = (a[0] - b[0]) * 111_320 * Math.cos(((a[1] + b[1]) / 2) * (Math.PI / 180))
  return Math.hypot(x, y)
}

export function findNearestNode(network: RouteNetwork, position: Position): { node: number; distance: number } {
  let nearest = { node: -1, distance: Infinity }
  network.nodes.forEach(([longitude, latitude], node) => {
    const distance = distanceMeters(position, [longitude, latitude])
    if (distance < nearest.distance) nearest = { node, distance }
  })
  return nearest
}

function travelSeconds(edge: RouteEdge, reversed: boolean): number {
  if (edge.kind === 'piste') return edge.length / skiSpeed
  if (edge.kind === 'walk') return edge.length / walkSpeed
  return liftWaitSeconds + edge.length / (liftSpeeds[edge.type ?? ''] ?? defaultLiftSpeed) +
    (reversed ? rideDownPenaltySeconds : 0)
}

type Move = { edge: RouteEdge; reversed: boolean; to: number; seconds: number }

function findMoves(network: RouteNetwork, start: number, end: number, maxDifficulty: MaxDifficulty): Move[] | null {
  const allowed = allowedDifficulties[maxDifficulty]
  const movesFrom: Move[][] = network.nodes.map(() => [])
  network.edges.forEach((edge) => {
    if (edge.kind === 'piste' && !allowed.has(edge.difficulty ?? '')) return
    movesFrom[edge.from].push({ edge, reversed: false, to: edge.to, seconds: travelSeconds(edge, false) })
    if (edge.bothWays) movesFrom[edge.to].push({ edge, reversed: true, to: edge.from, seconds: travelSeconds(edge, true) })
  })

  const best = network.nodes.map(() => Infinity)
  const arrivedBy: ({ move: Move; from: number } | undefined)[] = []
  const queue: { node: number; seconds: number }[] = [{ node: start, seconds: 0 }]
  best[start] = 0
  while (queue.length > 0) {
    let first = 0
    for (let index = 1; index < queue.length; index += 1) {
      if (queue[index].seconds < queue[first].seconds) first = index
    }
    const current = queue[first]
    queue[first] = queue[queue.length - 1]
    queue.pop()
    if (current.node === end) break
    if (current.seconds > best[current.node]) continue
    movesFrom[current.node].forEach((move) => {
      const seconds = current.seconds + move.seconds
      if (seconds >= best[move.to]) return
      best[move.to] = seconds
      arrivedBy[move.to] = { move, from: current.node }
      queue.push({ node: move.to, seconds })
    })
  }
  if (best[end] === Infinity) return null

  const moves: Move[] = []
  for (let node = end; node !== start;) {
    const arrival = arrivedBy[node]
    if (!arrival) return null
    moves.unshift(arrival.move)
    node = arrival.from
  }
  return moves
}

/** Finds the quickest way down runs and up lifts, or null when there is none. */
export function findRoute(
  network: RouteNetwork,
  start: number,
  end: number,
  maxDifficulty: MaxDifficulty,
): Route | null {
  const moves = findMoves(network, start, end, maxDifficulty)
  if (!moves) return null

  const steps: RouteStep[] = []
  let node = start
  let descent = 0
  moves.forEach(({ edge, reversed, to }) => {
    const climb = network.nodes[to][2] - network.nodes[node][2]
    node = to
    if (edge.kind === 'piste') descent -= climb
    const points = reversed ? [...edge.points].reverse() : edge.points
    const previous = steps[steps.length - 1]
    if (
      previous && edge.kind !== 'lift' && previous.kind === edge.kind &&
      previous.name === edge.name && previous.difficulty === (edge.difficulty ?? '')
    ) {
      addToStep(previous, { length: edge.length, climb, points })
      return
    }
    steps.push({
      kind: edge.kind,
      type: edge.type ?? '',
      name: edge.name,
      difficulty: edge.difficulty ?? '',
      length: edge.length,
      climb,
      points,
    })
  })

  return {
    steps,
    pisteLength: steps.reduce((sum, step) => sum + (step.kind === 'piste' ? step.length : 0), 0),
    descent: Math.max(0, descent),
    liftCount: steps.filter((step) => step.kind === 'lift').length,
    minutes: Math.max(1, Math.round(moves.reduce((sum, move) => sum + move.seconds, 0) / 60)),
  }
}

function addToStep(step: RouteStep, { length, climb, points }: Pick<RouteStep, 'length' | 'climb' | 'points'>) {
  step.length += length
  step.climb += climb
  step.points = [...step.points, ...points]
}

/** The steps worth an instruction: leaves out short unnamed links between runs and lifts. */
export function listSteps(route: Route): RouteStep[] {
  const listed: RouteStep[] = []
  route.steps.forEach((step) => {
    if (step.kind === 'walk' && step.length < shortWalkMeters) return
    if (step.kind === 'piste' && !step.name && step.length < shortLinkMeters) return
    const previous = listed[listed.length - 1]
    const continues = previous?.kind === 'piste' && step.kind === 'piste' &&
      previous.name === step.name && previous.difficulty === step.difficulty
    if (continues) addToStep(previous, step)
    else listed.push({ ...step })
  })
  return listed
}
