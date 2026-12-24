// Minimal PMTiles v3 writer: https://github.com/protomaps/PMTiles/blob/main/spec/v3/spec.md
import { gzipSync } from 'node:zlib'
import { zxyToTileId } from 'pmtiles'

const headerLength = 127
// Readers fetch the first 16 KiB in one request, so the root directory must fit in it.
const maxRootLength = 16_384 - headerLength
const gzipCompression = 2
const vectorTileType = 1

function varint(value, bytes) {
  while (value >= 0x80) {
    bytes.push((value % 0x80) | 0x80)
    value = Math.floor(value / 0x80)
  }
  bytes.push(value)
}

function serializeDirectory(entries) {
  const bytes = []
  varint(entries.length, bytes)
  entries.forEach((entry, index) => varint(entry.id - (entries[index - 1]?.id ?? 0), bytes))
  entries.forEach((entry) => varint(entry.runLength, bytes))
  entries.forEach((entry) => varint(entry.length, bytes))
  entries.forEach((entry, index) => {
    const previous = entries[index - 1]
    varint(previous && entry.offset === previous.offset + previous.length ? 0 : entry.offset + 1, bytes)
  })
  return gzipSync(Buffer.from(bytes))
}

function buildDirectories(entries) {
  const root = serializeDirectory(entries)
  if (root.length <= maxRootLength) return { root, leaves: Buffer.alloc(0) }

  for (let leafSize = 4096; ; leafSize *= 2) {
    const leaves = []
    const rootEntries = []
    let offset = 0
    for (let start = 0; start < entries.length; start += leafSize) {
      const leaf = serializeDirectory(entries.slice(start, start + leafSize))
      rootEntries.push({ id: entries[start].id, runLength: 0, length: leaf.length, offset })
      leaves.push(leaf)
      offset += leaf.length
    }
    const leafRoot = serializeDirectory(rootEntries)
    if (leafRoot.length <= maxRootLength) return { root: leafRoot, leaves: Buffer.concat(leaves) }
  }
}

/**
 * @param tiles array of { z, x, y, data } with uncompressed vector tile data
 * @param bounds { south, west, north, east }
 */
export function createPMTiles(tiles, { bounds, minZoom, maxZoom, metadata }) {
  const sorted = tiles
    .map(({ z, x, y, data }) => ({ id: zxyToTileId(z, x, y), data: gzipSync(data, { level: 9 }) }))
    .sort((a, b) => a.id - b.id)
  let offset = 0
  const entries = sorted.map(({ id, data }) => {
    const entry = { id, runLength: 1, length: data.length, offset }
    offset += data.length
    return entry
  })

  const { root, leaves } = buildDirectories(entries)
  const metadataBytes = gzipSync(JSON.stringify(metadata))
  const metadataOffset = headerLength + root.length
  const leavesOffset = metadataOffset + metadataBytes.length
  const dataOffset = leavesOffset + leaves.length

  const header = Buffer.alloc(headerLength)
  header.write('PMTiles', 0, 'ascii')
  header.writeUInt8(3, 7)
  const sizes = [
    headerLength, root.length, metadataOffset, metadataBytes.length, leavesOffset, leaves.length,
    dataOffset, offset, entries.length, entries.length, entries.length,
  ]
  sizes.forEach((size, index) => header.writeBigUInt64LE(BigInt(size), 8 + index * 8))
  header.writeUInt8(1, 96) // tiles are ordered by id
  header.writeUInt8(gzipCompression, 97)
  header.writeUInt8(gzipCompression, 98)
  header.writeUInt8(vectorTileType, 99)
  header.writeUInt8(minZoom, 100)
  header.writeUInt8(maxZoom, 101)
  const degrees = (value) => Math.round(value * 1e7)
  header.writeInt32LE(degrees(bounds.west), 102)
  header.writeInt32LE(degrees(bounds.south), 106)
  header.writeInt32LE(degrees(bounds.east), 110)
  header.writeInt32LE(degrees(bounds.north), 114)
  header.writeUInt8(minZoom, 118)
  header.writeInt32LE(degrees((bounds.west + bounds.east) / 2), 119)
  header.writeInt32LE(degrees((bounds.south + bounds.north) / 2), 123)
  return Buffer.concat([header, root, metadataBytes, leaves, ...sorted.map((tile) => tile.data)])
}
