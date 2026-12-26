import { Buffer } from 'node:buffer'
import { promisify } from 'node:util'
import { gunzip, gzip } from 'node:zlib'
import { createWideEvent } from '@harlan-zw/nuxt-wide-events/standalone'
import { emitOperationalEvent } from './operational-event'

const compress = promisify(gzip)
const decompress = promisify(gunzip)
const TREE_CACHE_ENCODING = 'skilld-github-tree-gzip-v1'
const MIN_BYTES = 16 * 1024
const MAX_BYTES = 4 * 1024 * 1024
// Workerd charges backing buffers in chunks. Decoded bytes must still match exactly.
const ZLIB_OUTPUT_HEADROOM = 32 * 1024

async function compressTree(value: string, bytes: number): Promise<string> {
  const compressed = await compress(value)
  // Older readers see neither an ETag nor a tree and fetch from GitHub.
  const envelope = JSON.stringify({ _skilldCache: TREE_CACHE_ENCODING, bytes, data: Buffer.from(compressed).toString('base64') })
  return envelope.length < bytes ? envelope : value
}

export async function putGithubTreeCacheValue(
  kv: KVNamespace,
  key: string,
  raw: string,
  { source, expirationTtl }: { source: 'artifact' | 'registry', expirationTtl: number },
): Promise<void> {
  const bytes = Buffer.byteLength(raw, 'utf8')
  const value = bytes >= MIN_BYTES && bytes <= MAX_BYTES
    ? await compressTree(raw, bytes).catch(() => {
        const operation = source === 'registry' ? 'github-etag-cache-compress' : 'artifact-github-cache-compress'
        emitOperationalEvent(createWideEvent({ operation, outcome: 'failed' }))
        return raw
      })
    : raw
  await kv.put(key, value, { expirationTtl })
  if (bytes >= MIN_BYTES) {
    // The gzip envelope is ASCII. Never record a key, path or tree.
    emitOperationalEvent(createWideEvent({
      'operation': 'github-tree-cache-write',
      'outcome': 'success',
      'cache.source': source,
      'cache.rawBytes': bytes,
      'cache.storedBytes': value === raw ? bytes : value.length,
    }), 'info')
  }
}

export async function decodeGithubTreeCacheValue(value: unknown): Promise<unknown> {
  if (!value || typeof value !== 'object' || !('_skilldCache' in value) || value._skilldCache !== TREE_CACHE_ENCODING)
    return value

  if (!('bytes' in value) || typeof value.bytes !== 'number' || !Number.isSafeInteger(value.bytes)
    || value.bytes < MIN_BYTES || value.bytes > MAX_BYTES
    || !('data' in value) || typeof value.data !== 'string' || !value.data || value.data.length >= value.bytes) {
    throw new Error('Invalid GitHub tree cache envelope')
  }

  const decoded = await decompress(Buffer.from(value.data, 'base64'), { maxOutputLength: value.bytes + ZLIB_OUTPUT_HEADROOM })
  if (decoded.byteLength !== value.bytes)
    throw new Error('Invalid GitHub tree cache length')
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decoded)) as unknown
}
