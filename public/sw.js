// Keeps the app and every part of the map someone has looked at on their device,
// so it costs no data again and still opens without a connection.
const appCache = 'app-v1'
const mapCache = 'map-v1'
// Whole ski areas that someone chose to save; never cleared automatically.
const savedCache = 'saved-v1'
// Filled by src/skiRuns.ts.
const runsCache = 'runs-v1'
const maxMapEntries = 1500
const maxAgeMs = 30 * 24 * 60 * 60 * 1000
const pageTimeoutMs = 4000
const maxAssetAgeMs = 60 * 24 * 60 * 60 * 1000
const savedAtHeader = 'x-saved-at'
const mapHosts = ['tiles.openfreemap.org', 'tiles.mapterhorn.com']
const runsPath = '/data/ski-lines.pmtiles'

self.addEventListener('install', () => self.skipWaiting())

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const current = [appCache, mapCache, savedCache, runsCache]
    const names = await caches.keys()
    await Promise.all(names.filter((name) => /^(app|map|saved|runs)-v\d+$/.test(name) && !current.includes(name))
      .map((name) => caches.delete(name)))
    await self.clients.claim()
  })())
})

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (mapHosts.includes(url.hostname)) {
    event.respondWith(loadMapFile(event, url))
    return
  }
  if (url.origin !== self.location.origin || !url.href.startsWith(self.registration.scope)) return
  // src/skiRuns.ts keeps the parts of this large file itself.
  if (url.pathname.endsWith(runsPath)) return
  if (url.search === '?save-app') event.respondWith(saveApp())
  else if (request.mode === 'navigate') event.respondWith(loadPage(event))
  else if (url.pathname.includes('/assets/')) event.respondWith(loadAsset(event))
  else event.respondWith(loadData(event))
})

async function save(cacheName, key, response) {
  const headers = new Headers(response.headers)
  headers.set(savedAtHeader, String(Date.now()))
  // The body is stored unpacked, so these no longer describe it.
  headers.delete('content-encoding')
  headers.delete('content-length')
  try {
    const cache = await caches.open(cacheName)
    await cache.put(key, new Response(await response.arrayBuffer(), { headers }))
    return true
  } catch {
    // Storage is full or blocked: the app then simply loads from the network.
    return false
  }
}

async function trim(cacheName, maxEntries) {
  const cache = await caches.open(cacheName)
  const keys = await cache.keys()
  if (keys.length <= maxEntries) return
  // Oldest first; remove some extra so this does not run for every file.
  await Promise.all(keys.slice(0, keys.length - maxEntries + 100).map((key) => cache.delete(key)))
}

/** Map files hardly change: use the saved one for a month, and longer when offline. */
async function loadMapFile(event, url) {
  const saveForGood = url.search === '?save'
  if (saveForGood) url.search = ''
  // The map's address changes with every weekly release; a saved part stays usable.
  const key = url.href.replace(/\/planet\/[^/]+\/(\d+\/)/, '/planet/$1')
  const inSaved = await caches.match(key, { cacheName: savedCache })
  const saved = inSaved ?? await caches.match(key, { cacheName: mapCache })
  const fresh = saved && Date.now() - Number(saved.headers.get(savedAtHeader)) < maxAgeMs
  if (saveForGood) {
    if (fresh && inSaved) return new Response(null, { status: 204 })
    const response = fresh ? saved : await fetch(url.href)
    if (response.status !== 200) return new Response(null, { status: response.status === 404 ? 204 : 502 })
    const stored = await save(savedCache, key, response)
    if (stored) await (await caches.open(mapCache)).delete(key)
    return new Response(null, { status: stored ? 204 : 507 })
  }
  if (fresh) return saved
  if (inSaved) {
    // Never wait for a bad connection when the area was saved: refresh it for next time.
    event.waitUntil(fetch(event.request)
      .then((response) => response.status === 200 && save(savedCache, key, response))
      .catch(() => undefined))
    return inSaved
  }
  try {
    const response = await fetch(event.request)
    if (response.status === 200) {
      const copy = response.clone()
      event.waitUntil(save(mapCache, key, copy).then(() => trim(mapCache, maxMapEntries)))
    }
    return !response.ok && saved ? saved : response
  } catch (error) {
    if (saved) return saved
    throw error
  }
}

/** The page itself: newest version, or the saved one when the connection is slow or gone. */
async function loadPage(event) {
  const key = self.registration.scope
  const saved = await caches.match(key, { cacheName: appCache })
  const fresh = fetch(event.request).then((response) => {
    if (response.ok) {
      const copy = response.clone()
      event.waitUntil((async () => {
        // With a saved area the app must always open, so first get all files of a new version.
        const complete = await caches.has(savedCache) ? await saveAssets(await copy.clone().text()) : true
        if (complete && await save(appCache, key, copy)) await removeOldAssets()
      })())
    }
    return !response.ok && saved ? saved : response
  })
  if (!saved) return fresh
  const slow = new Promise((resolve) => setTimeout(resolve, pageTimeoutMs, saved))
  event.waitUntil(fresh.catch(() => undefined))
  return Promise.race([fresh.catch(() => saved), slow])
}

/** Saves the page with every file it can need, so the app opens without a connection. */
async function saveApp() {
  try {
    const response = await fetch(self.registration.scope)
    if (!response.ok || !await saveAssets(await response.clone().text())) throw new Error('Incomplete')
    if (!await save(appCache, self.registration.scope, response)) return new Response(null, { status: 507 })
    return new Response(null, { status: 204 })
  } catch {
    return new Response(null, { status: 502 })
  }
}

/** Follows the file names in the page and its scripts, including parts that load later. */
async function saveAssets(html) {
  const cache = await caches.open(appCache)
  const seen = new Set()
  const waiting = [html]
  try {
    while (waiting.length > 0) {
      const names = waiting.pop().match(/[\w.-]+-[\w-]{8}\.(?:js|css)\b/g) ?? []
      for (const name of names) {
        if (seen.has(name)) continue
        seen.add(name)
        const url = `${self.registration.scope}assets/${name}`
        let response = await cache.match(url)
        if (!response) {
          response = await fetch(url)
          // Something that only looks like one of our files.
          if (response.status === 404) continue
          if (!response.ok || !await save(appCache, url, response.clone())) return false
        }
        if (name.endsWith('.js')) waiting.push(await response.text())
      }
    }
    return true
  } catch {
    return false
  }
}

/** Files in assets have a new name for every version, so a saved one is always right. */
async function loadAsset(event) {
  const saved = await caches.match(event.request.url, { cacheName: appCache })
  if (saved) return saved
  const response = await fetch(event.request)
  if (response.status === 200) event.waitUntil(save(appCache, event.request.url, response.clone()))
  return response
}

/** Ski areas and routes: show the saved copy at once and refresh it for next time. */
async function loadData(event) {
  const saved = await caches.match(event.request.url, { cacheName: appCache })
  const fresh = fetch(event.request).then((response) => {
    if (response.status === 200) event.waitUntil(save(appCache, event.request.url, response.clone()))
    return response
  })
  if (!saved) return fresh
  event.waitUntil(fresh.catch(() => undefined))
  return saved
}

/** Clears files of earlier app versions; one that is still used is simply saved again. */
async function removeOldAssets() {
  const cache = await caches.open(appCache)
  for (const key of await cache.keys()) {
    if (!key.url.includes('/assets/')) continue
    const saved = await cache.match(key)
    if (Date.now() - Number(saved?.headers.get(savedAtHeader)) > maxAssetAgeMs) await cache.delete(key)
  }
}
