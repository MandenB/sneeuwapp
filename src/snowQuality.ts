/** Estimates how the snow skis from the weather of the past two weeks and the coming days. */

type Value = number | null

export type SnowHours = {
  time: string[]
  temperature_2m: Value[]
  rain: Value[]
  snowfall: Value[]
  snow_depth: Value[]
  shortwave_radiation: Value[]
  wind_gusts_10m: Value[]
}

export type SnowKind = 'powder' | 'fresh' | 'packed' | 'wind' | 'soft' | 'icy' | 'hard' | 'none'

export type SnowState = { kind: SnowKind; reason: string }

export type SnowQuality = { time: string[]; states: (SnowState | null)[] }

export const snowKinds: Record<SnowKind, { label: string; rating: 'great' | 'good' | 'fair' | 'poor' | 'none' }> = {
  powder: { label: 'Powder', rating: 'great' },
  fresh: { label: 'Fresh snow', rating: 'great' },
  packed: { label: 'Packed snow', rating: 'good' },
  wind: { label: 'Wind-blown', rating: 'fair' },
  soft: { label: 'Soft, wet', rating: 'fair' },
  icy: { label: 'Hard, icy', rating: 'poor' },
  hard: { label: 'Hard-packed', rating: 'fair' },
  none: { label: 'No natural snow', rating: 'none' },
}

const powderCm = 20
const freshCm = 7
/** New snow that hides a frozen layer. */
const coverCm = 5
const strongGustKmh = 55
/** Hours of thaw or strong wind before the snow really changes. */
const changeHours = 3
/** After this long, grooming has broken up most of the ice on the runs. */
const icyHours = 36

export function rateSnow(hours: SnowHours): SnowQuality {
  let fresh = 0
  let wetHours = 0
  let blownHours = 0
  let rained = false
  let refrozen = false
  let frozenHours = 0

  const states = hours.time.map((_, index): SnowState | null => {
    const temperature = hours.temperature_2m[index]
    const depth = hours.snow_depth[index]
    if (temperature === null || depth === null) return null
    const snowfall = hours.snowfall[index] ?? 0
    const rain = hours.rain[index] ?? 0
    const gusts = hours.wind_gusts_10m[index] ?? 0
    // Sun softens the surface before the air itself is above freezing.
    const surface = temperature + (hours.shortwave_radiation[index] ?? 0) / 250
    const raining = rain >= 0.3 && temperature > 0
    const thawing = raining || surface > 2

    // New snow settles by roughly a quarter a day.
    fresh = fresh * 0.988 + snowfall
    if (snowfall >= 0.5 && gusts < strongGustKmh) blownHours = Math.max(0, blownHours - 1)
    if (gusts >= strongGustKmh && fresh >= 3) blownHours = Math.min(12, blownHours + 1)

    if (thawing) {
      wetHours = Math.min(8, wetHours + 1)
      rained ||= raining
      if (wetHours >= changeHours) fresh *= 0.85
    } else if (surface < 0) {
      if (wetHours >= changeHours) {
        refrozen = true
        frozenHours = 0
      }
      wetHours = 0
      rained = false
    }
    if (refrozen) frozenHours += 1
    if (fresh < 1) blownHours = 0
    if (fresh >= coverCm && wetHours === 0) refrozen = false

    if (depth < 0.03 && fresh < 3) return { kind: 'none', reason: 'Little or no natural snow at this height' }
    if (wetHours >= changeHours) {
      return { kind: 'soft', reason: rained ? 'Rain on the snow' : 'Thawing in the sun or mild air' }
    }
    if (refrozen) {
      return frozenHours <= icyHours
        ? { kind: 'icy', reason: 'Thawed and frozen again, with little new snow on top' }
        : { kind: 'hard', reason: 'Frozen after a thaw some days ago, with little new snow on top' }
    }
    if (fresh >= freshCm) {
      if (blownHours >= changeHours) return { kind: 'wind', reason: 'New snow moved by strong wind: drifts and hard patches' }
      return { kind: fresh >= powderCm ? 'powder' : 'fresh', reason: `About ${Math.round(fresh)} cm of new snow that stayed cold` }
    }
    return { kind: 'packed', reason: 'Stayed cold, with little new snow' }
  })

  return { time: hours.time, states }
}
