import { useEffect, useState } from 'react'
import type { Resort } from './search.ts'
import { fetchWeather } from './weather.ts'
import { rateSnow, snowKinds } from './snowQuality.ts'
import type { SnowHours, SnowQuality, SnowState } from './snowQuality.ts'

const variables = ['temperature_2m', 'rain', 'snowfall', 'snow_depth', 'shortwave_radiation', 'wind_gusts_10m'] as const

async function getSnowQuality(resort: Resort, elevations: number[], signal: AbortSignal): Promise<SnowQuality[]> {
  const url = new URL('https://api.open-meteo.com/v1/forecast')
  url.search = new URLSearchParams({
    latitude: elevations.map(() => resort.latitude).join(','),
    longitude: elevations.map(() => resort.longitude).join(','),
    elevation: elevations.join(','),
    hourly: variables.join(','),
    past_days: '14',
    forecast_days: '5',
    timezone: 'auto',
  }).toString()
  const response = await fetchWeather(url, signal)
  if (!response.ok) throw new Error('Snow quality is unavailable right now. Please try again later.')
  const data = (await response.json()) as { hourly?: SnowHours }[]
  if (!Array.isArray(data) || data.length !== elevations.length) {
    throw new Error('Snow quality data returned an invalid response.')
  }
  return data.map(({ hourly }) => {
    if (!hourly || ![hourly.time, ...variables.map((name) => hourly[name])].every(Array.isArray)) {
      throw new Error('Snow quality data returned an invalid response.')
    }
    return rateSnow(hourly)
  })
}

function stateAt(quality: SnowQuality, time: string) {
  const index = quality.time.indexOf(time)
  return index < 0 ? null : quality.states[index]
}

function Kind({ state }: { state: SnowState | null }) {
  if (!state) return <>—</>
  const { label, rating } = snowKinds[state.kind]
  return <span className={`snow-kind ${rating}`}>{label}</span>
}

function dayLabel(day: string, index: number) {
  if (index === 0) return 'Today'
  return new Intl.DateTimeFormat('en', { weekday: 'short', timeZone: 'UTC' }).format(new Date(`${day}T12:00:00Z`))
}

export function SnowQualitySection({ resort, upperElevation, elevationReady, currentTime }: {
  resort: Resort
  upperElevation: number
  elevationReady: boolean
  currentTime: string
}) {
  const [qualities, setQualities] = useState<SnowQuality[] | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    setQualities(null)
    setError('')
    if (!elevationReady) return
    void getSnowQuality(resort, [upperElevation, resort.elevation], controller.signal)
      .then(setQualities)
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return
        setError(failure instanceof Error ? failure.message : 'Snow quality could not be loaded.')
      })
    return () => controller.abort()
  }, [resort, upperElevation, elevationReady])

  const today = currentTime.slice(0, 10)
  const mountain = qualities?.[0]
  const days = mountain
    ? [...new Set(mountain.time.map((time) => time.slice(0, 10)))].filter((day) => day >= today)
    : []

  return (
    <section className="forecast-section">
      <div className="section-heading">
        <div>
          <p className="card-kicker">SNOW QUALITY</p>
          <h2>How the snow should ski</h2>
        </div>
        <span className="forecast-caption">Estimated from the weather</span>
      </div>
      {!qualities && !error && <p className="no-model-data">Loading snow quality…</p>}
      {error && <p className="error-message" role="alert">{error}</p>}
      {qualities && (
        <>
          <div className="snow-now">
            {qualities.map((quality, index) => {
              const state = stateAt(quality, `${currentTime.slice(0, 13)}:00`)
              return (
                <article key={index === 0 ? 'mountain' : 'resort'}>
                  <span>
                    {index === 0 ? 'Mountain' : 'Resort'} · {Math.round(index === 0 ? upperElevation : resort.elevation).toLocaleString()} m
                  </span>
                  <strong><Kind state={state} /></strong>
                  <p>{state?.reason ?? 'No data for this hour'}</p>
                </article>
              )
            })}
          </div>
          <table className="snow-days">
            <thead>
              <tr><th scope="col">Mountain</th><th scope="col">Morning</th><th scope="col">Afternoon</th></tr>
            </thead>
            <tbody>
              {days.map((day, index) => (
                <tr key={day}>
                  <th scope="row">{dayLabel(day, index)}</th>
                  <td><Kind state={stateAt(qualities[0], `${day}T10:00`)} /></td>
                  <td><Kind state={stateAt(qualities[0], `${day}T14:00`)} /></td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="model-chart-note">
            An estimate, not a report from the ski area: artificial snow is not included. Says nothing about avalanche danger.
          </p>
        </>
      )}
    </section>
  )
}
