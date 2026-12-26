// Looks up heights in the open Terrarium elevation tiles on AWS (about 25 m per pixel).
import { inflateSync } from 'node:zlib'

const tileUrl = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium'
const zoom = 12
const tileSize = 256
const parallel = 8
const attempts = 4

/** Reads an 8-bit RGB PNG without interlacing, which is what these tiles are. */
function decodePng(png) {
  const width = png.readUInt32BE(16)
  const height = png.readUInt32BE(20)
  const channels = { 2: 3, 6: 4 }[png[25]]
  if (png[24] !== 8 || !channels || png[28] !== 0) throw new Error('Unexpected kind of elevation tile.')
  const parts = []
  for (let offset = 8; offset < png.length;) {
    const length = png.readUInt32BE(offset)
    if (png.toString('latin1', offset + 4, offset + 8) === 'IDAT') parts.push(png.subarray(offset + 8, offset + 8 + length))
    offset += length + 12
  }
  const data = inflateSync(Buffer.concat(parts))
  const stride = width * channels
  const pixels = Buffer.alloc(stride * height)
  for (let row = 0; row < height; row += 1) {
    const filter = data[row * (stride + 1)]
    for (let index = 0; index < stride; index += 1) {
      const at = row * stride + index
      const left = index >= channels ? pixels[at - channels] : 0
      const up = row > 0 ? pixels[at - stride] : 0
      const corner = row > 0 && index >= channels ? pixels[at - stride - channels] : 0
      let predicted = 0
      if (filter === 1) predicted = left
      else if (filter === 2) predicted = up
      else if (filter === 3) predicted = (left + up) >> 1
      else if (filter === 4) {
        const guess = left + up - corner
        const [a, b, c] = [Math.abs(guess - left), Math.abs(guess - up), Math.abs(guess - corner)]
        predicted = a <= b && a <= c ? left : b <= c ? up : corner
      }
      pixels[at] = data[row * (stride + 1) + 1 + index] + predicted
    }
  }
  return (x, y) => {
    const at = y * stride + x * channels
    return pixels[at] * 256 + pixels[at + 1] + pixels[at + 2] / 256 - 32768
  }
}

async function loadTile(tile) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(`${tileUrl}/${tile}.png`, { signal: AbortSignal.timeout(30_000) })
      if (!response.ok) throw new Error(`Elevation tile returned ${response.status}.`)
      return decodePng(Buffer.from(await response.arrayBuffer()))
    } catch (error) {
      if (attempt === attempts) throw error
      await new Promise((resolve) => setTimeout(resolve, attempt * 2_000))
    }
  }
}

/** Returns the height in metres of every [longitude, latitude] point, in the same order. */
export async function lookUpElevations(points) {
  const pixelsWide = 2 ** zoom * tileSize
  const byTile = new Map()
  points.forEach(([longitude, latitude], index) => {
    const x = Math.floor(((longitude + 180) / 360) * pixelsWide)
    const y = Math.floor(((1 - Math.asinh(Math.tan(latitude * (Math.PI / 180))) / Math.PI) / 2) * pixelsWide)
    const tile = `${zoom}/${Math.floor(x / tileSize)}/${Math.floor(y / tileSize)}`
    byTile.set(tile, [...(byTile.get(tile) ?? []), { index, x: x % tileSize, y: y % tileSize }])
  })
  console.log(`Looking up ${points.length} heights in ${byTile.size} elevation tiles…`)
  const heights = []
  const queue = [...byTile]
  await Promise.all(Array.from({ length: parallel }, async () => {
    while (queue.length > 0) {
      const [tile, spots] = queue.pop()
      const heightAt = await loadTile(tile)
      spots.forEach(({ index, x, y }) => { heights[index] = heightAt(x, y) })
    }
  }))
  return heights
}
