const overpassUrl = 'https://maps.mail.ru/osm/tools/overpass/api/interpreter'
const attempts = 6

/** Runs an Overpass query. The public server is shared, so failures are retried with growing pauses. */
export async function queryOverpass(query) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(overpassUrl, {
        method: 'POST',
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
      console.log(`  ${error.message} Trying again…`)
      await new Promise((resolve) => setTimeout(resolve, attempt * 15_000))
    }
  }
}
