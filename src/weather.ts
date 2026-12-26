const cacheName = 'weather-v1'
const savedAtHeader = 'x-saved-at'

function isFresh(response: Response, maxAgeMs: number) {
  const age = Date.now() - Number(response.headers.get(savedAtHeader))
  return age >= 0 && age < maxAgeMs
}

/**
 * Asks Open-Meteo, or reuses its answer to the same question when that is recent enough.
 * The free service limits how much one connection may ask, and that is often shared in a hotel.
 */
export async function fetchWeather(url: URL, signal: AbortSignal, maxAgeMinutes = 15): Promise<Response> {
  const maxAgeMs = maxAgeMinutes * 60_000
  // Storage can be blocked or full: then simply ask every time.
  const cache = await globalThis.caches?.open(cacheName).catch(() => undefined)
  const saved = await cache?.match(url).catch(() => undefined)
  signal.throwIfAborted()
  if (saved && isFresh(saved, maxAgeMs)) return saved

  const response = await fetch(url, { signal })
  if (response.status === 429) {
    throw new Error('The weather service got too many requests from this connection. Please try again in a little while.')
  }
  if (!response.ok || !cache) return response

  const body = await response.text()
  const headers = { 'content-type': 'application/json', [savedAtHeader]: String(Date.now()) }
  void cache.put(url, new Response(body, { headers })).then(() => removeOld(cache)).catch(() => undefined)
  return new Response(body, { headers })
}

async function removeOld(cache: Cache) {
  const dayMs = 24 * 60 * 60_000
  await Promise.all((await cache.keys()).map(async (request) => {
    const response = await cache.match(request)
    if (response && !isFresh(response, dayMs)) await cache.delete(request)
  }))
}
