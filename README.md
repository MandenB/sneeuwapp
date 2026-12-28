# Alpine Report

A ski-weather overview for the European Alps. Type a resort, village, or nearby town and choose a matching Alpine location to see:

- A dedicated Forecast tab and a Map tab with rotatable, zoomable 3D terrain centered on the selected location
- Current conditions and temperature
- Estimated new snowfall over the next 24 hours
- Snow quality (powder, packed, wind-blown, wet, icy and so on) for the resort and the mountain, now and for five days
- Modelled snow depth, cloud cover, wind direction, speed, and gusts
- An OpenSnow-inspired model chart (up to 16 days where available) with an adjustable day-range slider, clickable values for each available model, and tabs for snowfall, predicted snow depth, cloud cover, temperature, and wind speed
- Forecast and historical snow-depth graphs with separate selected-location and upper-mountain elevation tabs
- A historical snow-depth graph with selectable October–September seasons, showing daily archive values where available
- Separate forecast values for the selected location elevation and an adjustable upper-mountain elevation
- A ten-day, day/night forecast table with snowfall bars, cloud cover, wind, and temperature
- A comparison of available weather models and their mean

Location search combines Open-Meteo geocoding with the ski areas on the map, so both villages and ski areas can be found, also with a small typo. Places without a ski area within about 10 km are left out. The last selected location is saved in the browser and restored on the next visit; it is not synced between devices or accounts. Where a Skiinfo webcam URL can be constructed for the selected location, a link opens its webcam page in a new tab. The location forecast uses the selected point and its geocoded elevation. The upper-mountain forecast uses the same coordinates at a separately adjustable elevation, initially set 1,200 m higher, but not above the highest lift when that is known (up to 4,500 m). Neither point represents every elevation or terrain feature in a resort.

The 3D map uses Mapterhorn elevation tiles and OpenFreeMap vector tiles styled with a winter palette, with source attribution shown on the map. Terrain resolution varies by region. When zoomed out, the map shows every named ski area in the Alps; selecting one zooms in and offers a shortcut to its forecast. Ski runs and lifts come from OpenStreetMap as pre-built vector tiles, so only the part in view is downloaded, simplified for the zoom level; coverage depends on OSM mapping within the Alpine region. The optional slope-angle overlay is derived from the visible terrain samples and is an approximate terrain characteristic, not an avalanche forecast or safety assessment.

Weather data is provided by [Open-Meteo](https://open-meteo.com/) with no API key. The app requests a catalogue of known global and Alpine regional model feeds, then displays models that return data for the selected location and chart variable. The graph extends through the longest available forecast for the selected variable (up to 16 days) and does not fill unavailable model data. Click or focus the graph and use the arrow keys to inspect each model at a forecast time. Model availability and forecast duration vary by location and variable; shorter coverage is marked. The catalogue may not include every model Open-Meteo adds. To stay within the free limits, answers are kept on the device and reused for a quarter of an hour (an hour for the model comparison, half a day for past seasons), and the model comparison for the mountain is only requested when it is opened. A mean uses available model data and is a guide, not a separate forecast or certainty.

The predicted snow-depth graph uses each available model's hourly snow-depth forecast, displayed in centimetres at 12-hour intervals. It represents estimated snow on the ground, not new snowfall, and is only shown for models that return data for the selected elevation.

Snow quality is an estimate made in the browser (`src/snowQuality.ts`) from two weeks of past weather and the forecast: new snow, thaw, refreezing, rain, sun and wind. It does not know about artificial snow and only roughly allows for grooming. It is not a report from the ski area and says nothing about avalanche danger.

The historical snow-depth tab requests the selected October–September season from Open-Meteo's Historical Weather API when opened. It offers the current season and nine previous seasons, and plots the last available hourly reading for each local date at either selected elevation; historical model estimates may differ from measurements at the resort.

The location button on the map shows where you are, with a dot that moves along. It works without a connection too, and your position is only used in the browser.

The "Places to eat" layer (brown) shows huts, restaurants, cafés and snacks within 250 m of a run or lift. The "Drinks & après-ski" layer (yellow) shows bars and clubs within 600 m, and restaurants that have a bar. Both come from OpenStreetMap, in one file that is downloaded when a layer is first turned on. OpenStreetMap has no fixed mark for après-ski, so it is recognised by the name, description or website; some places are missed. Whether a place is open is not known.

In supported ski areas the map offers a route planner: choose where you are, by tapping the map or sharing your location, and a destination, and it finds the quickest way over runs and lifts, optionally avoiding harder runs. Your location is only used in the browser. Times are rough estimates, and the planner does not know which runs and lifts are open: it warns about that and links to the ski area's own page.

### Using little data

- **Data saver** (off by default) shows a flat map, except in saved areas. The elevation data for the 3D mountains is by far the largest download.
- **Save ski area** downloads the whole area around the chosen resort, including 3D, runs, lifts and the route planner (about 20 MB for Les 3 Vallées). The saved parts are checked each time the map opens, and missing ones can be downloaded again. After saving, the map and routes there work with hardly any data, or without a connection. Weather always needs a connection.
- A service worker (`public/sw.js`) keeps the app and every part of the map that was viewed on the device. The worker only runs in the built app: use `npm run build` and `npm run preview` to try it.

## Get started

```sh
npm install
npm run dev
```

## Map data

```sh
npm run data:ski-tiles
```

Run this once before `npm run dev` to see runs and lifts locally. It cuts the lines in `public/data/ski-lines.json.gz` into map tiles (`public/data/ski-lines.pmtiles`, not in git) without downloading anything.

- `npm run data:ski-refresh` first asks the [VK Maps Overpass API](https://maps.mail.ru/osm/tools/overpass/) which runs and lifts were added, changed, or removed in OpenStreetMap since the last time, and fetches only those. Without a `ski-lines.json.gz` it downloads the whole Alps.
- `npm run data:food` fetches the places to eat and drink near the runs and lifts (`public/data/food.geojson`). It is not part of the deploy.
- `npm run data:ski-routes` rebuilds the networks for the route planner in `public/data/routes/`; add `-- portes-du-soleil` for one area. The planner only appears for the ski areas listed in `scripts/build-ski-routes.mjs` (now Les 3 Vallées and Portes du Soleil), because how runs and lifts connect has to be checked per area. Elevations come from Open-Meteo and use a large part of its free hourly limit, so they are cached and this is not part of the deploy.
- `npm run data:ski-areas` refreshes `public/data/ski-areas.geojson`, the ski areas shown when zoomed out.

The deploy workflow refreshes the runs and lifts every Monday and when started manually, continuing from the copy that is online. A normal push does not contact OpenStreetMap.

## Build and check

```sh
npm run build
npm run lint
```
