import { Buffer } from 'node:buffer'
import { promisify } from 'node:util'
import { gunzip, gzip } from 'node:zlib'
import { createWideEvent } from '@harlan-zw/nuxt-wide-events/standalone'
import { emitOperationalEvent } from './operational-event'

const compress = promisify(gzip)
const decompress = promisify(gunzip)
const TREE_CACHE_ENCODING = 'skilld-github-tree-gzip-v1'
const PARTS_ENCODING = 'skilld-github-tree-parts-v1'
const MIN_BYTES = 16 * 1024
const MAX_BYTES = 4 * 1024 * 1024
const MAX_TREE_BYTES = 18 * 1024 * 1024
const MAX_STORED_BYTES = 8 * 1024 * 1024
const MAX_ENTRIES = 100_000
const ENTRIES_PER_PART = 2048
// Workerd charges backing buffers in chunks. Decoded bytes must still match exactly.
const ZLIB_OUTPUT_HEADROOM = 32 * 1024

async function pack(text: string, bytes: number) {
  const data = Buffer.from(await compress(text)).toString('base64')
  return { bytes, data }
}

interface RegistryEntry { etag: string, body: { tree: unknown[] } }

function isRegistryEntry(value: unknown): value is RegistryEntry {
  return !!value && typeof value === 'object' && 'etag' in value && typeof value.etag === 'string' && !!value.etag
    && 'body' in value && !!value.body && typeof value.body === 'object' && 'tree' in value.body && Array.isArray(value.body.tree)
}

// The header already counts the array brackets. Adjacent groups share a comma.
function groupBytes(entries: string, offset: number) {
  return Buffer.byteLength(entries) - 2 + (offset ? 1 : 0)
}

// Stop counting as soon as one gzip operation cannot hold the whole tree.
function exceedsSingleValue(tree: unknown[], headerBytes: number) {
  let bytes = headerBytes
  for (let offset = 0; offset < tree.length; offset += ENTRIES_PER_PART) {
    bytes += groupBytes(JSON.stringify(tree.slice(offset, offset + ENTRIES_PER_PART)), offset)
    if (bytes > MAX_BYTES)
      return true
  }
  return false
}

// Keep only one group of entries in temporary JSON at a time. Store all groups in one KV value.
async function packRegistryTree(entry: RegistryEntry) {
  const tree = entry.body.tree
  const header = JSON.stringify({ etag: entry.etag, body: { ...entry.body, tree: [] } })
  let bytes = Buffer.byteLength(header)
  const first = `[${tree.length},${header}]`
  const firstBytes = Buffer.byteLength(first)
  if (firstBytes > MAX_BYTES || !exceedsSingleValue(tree, bytes))
    return
  const parts = [await pack(first, firstBytes)]
  let stored = parts[0]!.data.length
  for (let offset = 0; offset < tree.length; offset += ENTRIES_PER_PART) {
    const entries = JSON.stringify(tree.slice(offset, offset + ENTRIES_PER_PART))
    bytes += groupBytes(entries, offset)
    const text = `[${offset},${entries}]`
    const size = Buffer.byteLength(text)
    if (size > MAX_BYTES || bytes > MAX_TREE_BYTES)
      return
    const part = await pack(text, size)
    stored += part.data.length
    if (stored > MAX_STORED_BYTES)
      return
    parts.push(part)
  }
  const value = JSON.stringify({ _skilldCache: PARTS_ENCODING, parts })
  if (value.length < bytes && value.length <= MAX_STORED_BYTES)
    return { bytes, value }
}

async function encodeTree(entry: unknown, source: 'artifact' | 'registry') {
  const registry = source === 'registry' && isRegistryEntry(entry) && entry.body.tree.length <= MAX_ENTRIES ? entry : undefined
  // Most trees fit in one group. Reuse their JSON unless the header pushes them over the limit.
  const single = registry && registry.body.tree.length > ENTRIES_PER_PART ? undefined : JSON.stringify(entry)
  if (registry && (single === undefined || Buffer.byteLength(single) > MAX_BYTES)) {
    const encoded = await packRegistryTree(registry)
    if (encoded)
      return encoded
  }
  const raw = single ?? JSON.stringify(entry)
  const bytes = Buffer.byteLength(raw)
  if (bytes < MIN_BYTES || bytes > MAX_BYTES)
    return { bytes, value: raw }

  // Older readers see neither an ETag nor a tree and fetch from GitHub.
  const envelope = JSON.stringify({ _skilldCache: TREE_CACHE_ENCODING, ...await pack(raw, bytes) })
  return { bytes, value: envelope.length < bytes ? envelope : raw }
}

export async function putGithubTreeCacheValue(
  kv: KVNamespace,
  key: string,
  entry: unknown,
  { source, expirationTtl, oversizedTtl = expirationTtl }: {
    source: 'artifact' | 'registry'
    expirationTtl: number
    oversizedTtl?: number
  },
): Promise<void> {
  const { bytes, value } = await encodeTree(entry, source).catch(() => {
    const operation = source === 'registry' ? 'github-etag-cache-compress' : 'artifact-github-cache-compress'
    emitOperationalEvent(createWideEvent({ operation, outcome: 'failed' }))
    const raw = JSON.stringify(entry)
    return { bytes: Buffer.byteLength(raw), value: raw }
  })
  // Use the original size even if compression fails or falls back to plain JSON.
  const ttl = bytes > MAX_BYTES ? oversizedTtl : expirationTtl
  await kv.put(key, value, { expirationTtl: ttl })
  if (bytes >= MIN_BYTES) {
    // Never record a key, path or tree.
    emitOperationalEvent(createWideEvent({
      'operation': 'github-tree-cache-write',
      'outcome': 'success',
      'cache.source': source,
      'cache.ttlSeconds': ttl,
      'cache.rawBytes': bytes,
      'cache.storedBytes': Buffer.byteLength(value),
    }), 'info')
  }
}

function invalidTree(): never {
  throw new Error('Invalid GitHub tree cache envelope')
}

function checkPart(part: unknown): asserts part is { bytes: number, data: string } {
  if (!part || typeof part !== 'object' || !('bytes' in part) || typeof part.bytes !== 'number'
    || !Number.isSafeInteger(part.bytes) || part.bytes < 1 || part.bytes > MAX_BYTES
    || !('data' in part) || typeof part.data !== 'string' || !part.data) {
    invalidTree()
  }
}

async function unpack(part: { bytes: number, data: string }): Promise<unknown> {
  const decoded = await decompress(Buffer.from(part.data, 'base64'), { maxOutputLength: part.bytes + ZLIB_OUTPUT_HEADROOM })
  if (decoded.byteLength !== part.bytes)
    invalidTree()
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decoded)) as unknown
}

async function unpackRegistryTree(parts: unknown) {
  if (!Array.isArray(parts) || parts.length < 2 || parts.length > 1 + Math.ceil(MAX_ENTRIES / ENTRIES_PER_PART))
    invalidTree()
  let bytes = 0
  let stored = 0
  for (const part of parts) {
    checkPart(part)
    bytes += part.bytes
    stored += part.data.length
  }
  // Each group adds a short numeric offset and JSON delimiters.
  if (bytes > MAX_TREE_BYTES + 16 * parts.length || stored > MAX_STORED_BYTES)
    invalidTree()
  const first = await unpack(parts[0])
  if (!Array.isArray(first) || !Number.isSafeInteger(first[0]) || first[0] < 1 || first[0] > MAX_ENTRIES
    || !isRegistryEntry(first[1]) || first[1].body.tree.length || parts.length !== 1 + Math.ceil(first[0] / ENTRIES_PER_PART)) {
    invalidTree()
  }
  const count: number = first[0]
  const entry = first[1]
  const tree = entry.body.tree
  for (let i = 1; i < parts.length; i++) {
    const group = await unpack(parts[i])
    if (!Array.isArray(group) || group[0] !== tree.length || !Array.isArray(group[1])
      || group[1].length !== Math.min(ENTRIES_PER_PART, count - tree.length)) {
      invalidTree()
    }
    tree.push(...group[1])
  }
  return entry
}

export async function decodeGithubTreeCacheValue(value: unknown): Promise<unknown> {
  if (!value || typeof value !== 'object' || !('_skilldCache' in value))
    return value
  if (value._skilldCache === PARTS_ENCODING)
    return unpackRegistryTree('parts' in value ? value.parts : undefined)
  if (value._skilldCache !== TREE_CACHE_ENCODING)
    return value
  checkPart(value)
  if (value.bytes < MIN_BYTES || value.data.length >= value.bytes)
    invalidTree()
  return unpack(value)
}
