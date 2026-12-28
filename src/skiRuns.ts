import { addProtocol } from 'maplibre-gl'
import { PMTiles } from 'pmtiles'

const cacheName = 'runs-v1'
// Go up when the tiles get new contents, so saved ones are refreshed right away.
const tilesVersion = '2'
const maxAgeMs = 14 * 24 * 60 * 60 * 1000
const archive = new PMTiles(new URL(`${import.meta.env.BASE_URL}data/ski-lines.pmtiles`, window.location.href).href)

export const skiRunsMinZoom = 8
export const skiRunsMaxZoom = 13
export const skiRunsTiles = 'ski-runs://{z}/{x}/{y}'

async function openCache(): Promise<Cache | null> {
  try {
    return await caches.open(cacheName)
  } catch {
    // Not available on plain http or when storage is blocked.
    return null
  }
}

export function skiRunsKey(z: number, x: number, y: number) {
  return `${import.meta.env.BASE_URL}ski-runs/${z}/${x}/${y}`
}

export async function listSavedSkiRuns(): Promise<Set<string>> {
  const keys = await (await openCache())?.keys() ?? []
  return new Set(keys.map(({ url }) => new URL(url).pathname))
}

/** Loads one tile with runs and lifts, and keeps it on the device so it is downloaded once. */
export async function loadSkiRuns(z: number, x: number, y: number, signal?: AbortSignal): Promise<ArrayBuffer> {
  const cache = await openCache()
  const key = skiRunsKey(z, x, y)
  const saved = await cache?.match(key)
  const download = async (abortSignal?: AbortSignal) => {
    const data = (await archive.getZxy(z, x, y, abortSignal))?.data ?? new ArrayBuffer(0)
    await cache?.put(key, new Response(data.slice(0), { headers: { 'x-saved-at': String(Date.now()), 'x-version': tilesVersion } }))
      .catch(() => undefined)
    return data
  }
  if (!saved) return download(signal)
  // Never wait for a bad connection when there is a saved copy: refresh it for next time.
  const outdated = saved.headers.get('x-version') !== tilesVersion ||
    Date.now() - Number(saved.headers.get('x-saved-at')) > maxAgeMs
  if (outdated) void download().catch(() => undefined)
  return saved.arrayBuffer()
}

addProtocol('ski-runs', async ({ url }, { signal }) => {
  const [z, x, y] = url.replace('ski-runs://', '').split('/').map(Number)
  const data = await loadSkiRuns(z, x, y, signal)
  return { data: data.byteLength > 0 ? data : null }
})
