const overpassUrls = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass-api.de/api/interpreter',
]
let server = 0
const attempts = 6

/** Runs an Overpass query. The public servers are shared, so failures are retried on the other one, with growing pauses. */
export async function queryOverpass(query) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(overpassUrls[server], {
        method: 'POST',
        headers: { 'User-Agent': 'ski-map-build' },
        body: new URLSearchParams({ data: query }),
        signal: AbortSignal.timeout(170_000),
      })
      if (!response.ok) throw new Error(`Overpass returned ${response.status}.`)
      const { elements, remark } = await response.json()
      // A query that ran out of time or memory still has status 200, with a `remark`.
      if (remark) throw new Error(`Overpass returned incomplete data: ${remark}`)
      return elements
    } catch (error) {
      if (attempt === attempts) throw error
      server = (server + 1) % overpassUrls.length
      console.log(`  ${error.message} Trying again…`)
      await new Promise((resolve) => setTimeout(resolve, attempt * 5_000))
    }
  }
}
