import { Buffer } from 'node:buffer'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getGithubJson } from '../../layers/registry/server/utils/github-client'

/** A KV namespace over a Map: the ETag cache the client writes and reads. */
function memoryKv(): KVNamespace {
  const values = new Map<string, string>()
  return {
    get: async (key: string, type?: string) => {
      const value = values.get(key)
      return value === undefined ? null : type === 'json' ? JSON.parse(value) : value
    },
    put: async (key: string, value: string) => {
      values.set(key, value)
    },
  } as unknown as KVNamespace
}

afterEach(() => {
  vi.unstubAllGlobals()
})

const treePath = '/repos/nuxt/nuxt/git/trees/main?recursive=1'
const treeKey = `gh-etag:https://api.github.com${treePath}`
const treeBody = {
  sha: 'a'.repeat(40),
  truncated: false,
  tree: Array.from({ length: 500 }, (_, index) => ({
    path: `fixtures/registry/skills/example-${index}/SKILL.md`,
    sha: 'b'.repeat(40),
    type: 'blob',
  })),
}
const treeEtag = '"fixture-tree"'

describe('getGithubJson', () => {
  it('asks again with the stored ETag and answers a 304 from the cache', async () => {
    const seen: Array<{ authorization: string | null, ifNoneMatch: string | null }> = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const headers = new Headers(init.headers)
      seen.push({ authorization: headers.get('authorization'), ifNoneMatch: headers.get('if-none-match') })
      return headers.get('if-none-match') === '"v1"'
        ? new Response(null, { status: 304 })
        : new Response(JSON.stringify({ login: 'nuxt', type: 'Organization' }), { status: 200, headers: { etag: '"v1"' } })
    }))
    const bindings = { GITHUB_TOKEN: 'registry-token', KV_CACHE: memoryKv() }

    await getGithubJson('/users/nuxt', bindings)
    const repeat = await getGithubJson<{ type: string }>('/users/nuxt', bindings)

    expect(repeat).toMatchObject({ status: 304, notModified: true, data: { type: 'Organization' } })
    expect(seen).toEqual([
      { authorization: 'Bearer registry-token', ifNoneMatch: null },
      { authorization: 'Bearer registry-token', ifNoneMatch: '"v1"' },
    ])
  })

  it('stores a smaller tree payload with the same expiry and returns it unchanged on 304', async () => {
    const kv = memoryKv()
    const get = vi.spyOn(kv, 'get')
    const put = vi.spyOn(kv, 'put')
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const conditional = new Headers(init.headers).get('if-none-match')
      return conditional === treeEtag
        ? new Response(null, { status: 304 })
        : Response.json(treeBody, { headers: { etag: treeEtag } })
    })
    const bindings = { GITHUB_TOKEN: 'registry-token', KV_CACHE: kv }

    await expect(getGithubJson(treePath, bindings)).resolves.toMatchObject({ status: 200, data: treeBody })
    await expect(getGithubJson(treePath, bindings)).resolves.toMatchObject({ status: 304, notModified: true, data: treeBody })

    expect(get.mock.calls).toEqual([[treeKey, 'json'], [treeKey, 'json']])
    expect(put).toHaveBeenCalledOnce()
    const [key, stored, options] = put.mock.calls[0]!
    expect(key).toBe(treeKey)
    expect(options).toEqual({ expirationTtl: 7 * 24 * 60 * 60 })
    expect(typeof stored).toBe('string')
    expect(String(stored).length).toBeLessThan(JSON.stringify({ etag: treeEtag, body: treeBody }).length / 2)
    expect(JSON.parse(String(stored))).not.toHaveProperty('etag')
    expect(JSON.parse(String(stored))).not.toHaveProperty('body')
  })

  it.each([
    { ref: treeBody.sha, large: true, hours: 6 },
    { ref: treeBody.sha, large: false, hours: 168 },
    { ref: `release-${treeBody.sha}`, large: true, hours: 168 },
  ])('retains a tree at $ref for $hours hours when large is $large', async ({ ref, large, hours }) => {
    const kv = memoryKv()
    const put = vi.spyOn(kv, 'put')
    const path = `/repos/nuxt/nuxt/git/trees/${ref}?recursive=1` as const
    const body = large
      ? { ...treeBody, tree: Array.from({ length: 40_000 }, (_, i) => ({ ...treeBody.tree[0], path: `packages/skills/example-${i}/SKILL.md` })) }
      : treeBody
    vi.stubGlobal('fetch', async () => Response.json(body, { headers: { etag: treeEtag } }))

    await getGithubJson(path, { GITHUB_TOKEN: 'registry-token', KV_CACHE: kv })

    expect(put).toHaveBeenCalledWith(`gh-etag:https://api.github.com${path}`, expect.any(String), { expirationTtl: hours * 60 * 60 })
  })

  it('keeps an oversized partial tree intact in one KV value and discards incomplete data before a 304', async () => {
    const kv = memoryKv()
    const put = vi.spyOn(kv, 'put')
    const body = {
      ...treeBody,
      truncated: true,
      url: 'https://api.github.com/repos/nuxt/nuxt/git/trees/main',
      tree: Array.from({ length: 24_000 }, (_, i) => ({
        path: `packages/日本語/skills/example-${i}/SKILL.md`,
        sha: i.toString(16).padStart(40, '0'),
        mode: '100644',
        type: 'blob',
        size: i,
        url: `https://api.github.com/repos/nuxt/nuxt/git/blobs/${i}`,
      })),
    }
    const seen: (string | null)[] = []
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const tag = new Headers(init.headers).get('if-none-match')
      seen.push(tag)
      return tag ? new Response(null, { status: 304 }) : Response.json(body, { headers: { etag: treeEtag } })
    })
    const bindings = { GITHUB_TOKEN: 'registry-token', KV_CACHE: kv }
    const bytes = new TextEncoder().encode(JSON.stringify({ etag: treeEtag, body })).length
    expect(bytes).toBeGreaterThan(4 * 1024 * 1024)
    expect((await getGithubJson(treePath, bindings)).status).toBe(200)
    const [key, stored, options] = put.mock.calls[0]!
    expect(key).toBe(treeKey)
    expect(options).toEqual({ expirationTtl: 7 * 24 * 60 * 60 })
    expect(String(stored).length).toBeLessThan(bytes / 2)
    const repeat = await getGithubJson(treePath, bindings)
    expect(repeat.status).toBe(304)
    expect(repeat.data).toEqual(body)
    expect(put).toHaveBeenCalledOnce()

    const entry = JSON.parse(String(stored))
    const [header, first, second, ...rest] = entry.parts
    for (const parts of [
      entry.parts.slice(0, -1),
      [header, second, first, ...rest],
      [header, { ...first, bytes: 4 * 1024 * 1024 + 1 }, second, ...rest],
    ]) {
      await kv.put(treeKey, JSON.stringify({ ...entry, parts }))
      expect((await getGithubJson(treePath, bindings)).status).toBe(200)
    }
    expect(seen).toEqual([null, treeEtag, null, null, null])
  })

  it('keeps a dense tree below 4 MiB readable by the original single-gzip reader', async () => {
    const kv = memoryKv()
    const body = { ...treeBody, tree: Array.from({ length: 16_384 }, (_, i) => ({ ...treeBody.tree[0], path: `skills/${i}` })) }
    vi.stubGlobal('fetch', async () => Response.json(body, { headers: { etag: treeEtag } }))
    await getGithubJson(treePath, { GITHUB_TOKEN: 'registry-token', KV_CACHE: kv })

    const raw = JSON.stringify({ etag: treeEtag, body })
    expect(raw.length).toBeLessThan(4 * 1024 * 1024)
    const cached = await kv.get<{ _skilldCache: string, data: string }>(treeKey, 'json')
    expect(cached?._skilldCache).toBe('skilld-github-tree-gzip-v1')
    expect(gunzipSync(Buffer.from(cached!.data, 'base64')).toString()).toBe(raw)
  })

  it('compresses trees with fewer entries when long paths exceed 4 MiB', async () => {
    const kv = memoryKv()
    const body = {
      ...treeBody,
      tree: Array.from({ length: 6000 }, (_, i) => ({ ...treeBody.tree[0], path: `${'long/'.repeat(140)}${i}` })),
    }
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => new Headers(init.headers).has('if-none-match')
      ? new Response(null, { status: 304 })
      : Response.json(body, { headers: { etag: treeEtag } }))
    const bindings = { GITHUB_TOKEN: 'registry-token', KV_CACHE: kv }
    await getGithubJson(treePath, bindings)
    const raw = JSON.stringify({ etag: treeEtag, body })
    expect(raw.length).toBeGreaterThan(4 * 1024 * 1024)
    expect((await kv.get(treeKey))!.length).toBeLessThan(raw.length)
    const response = await getGithubJson(treePath, bindings)
    expect(response.status).toBe(304)
    expect(response.data).toEqual(body)
  })

  it('separates the ETag and header when one group fits just below 4 MiB', async () => {
    const kv = memoryKv()
    const tree = Array.from({ length: 2048 }, (_, i) => ({ path: String(i), type: 'blob' }))
    const remaining = 4 * 1024 * 1024 - 32 - JSON.stringify(tree).length
    for (const entry of tree)
      entry.path += 'a'.repeat(Math.floor(remaining / tree.length))
    tree[0]!.path += 'b'.repeat(remaining % tree.length)
    const body = { ...treeBody, tree }
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => new Headers(init.headers).has('if-none-match')
      ? new Response(null, { status: 304 })
      : Response.json(body, { headers: { etag: treeEtag } }))
    const bindings = { GITHUB_TOKEN: 'registry-token', KV_CACHE: kv }
    await getGithubJson(treePath, bindings)
    const raw = JSON.stringify({ etag: treeEtag, body })
    expect(raw.length).toBeGreaterThan(4 * 1024 * 1024)
    expect((await kv.get(treeKey))!.length).toBeLessThan(raw.length)
    const response = await getGithubJson(treePath, bindings)
    expect(response.status).toBe(304)
    expect(response.data).toEqual(body)
  })

  it('reads a legacy tree entry on 304 without rewriting it', async () => {
    const kv = memoryKv()
    await kv.put(treeKey, JSON.stringify({ etag: treeEtag, body: treeBody }))
    const put = vi.spyOn(kv, 'put')
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      expect(new Headers(init.headers).get('if-none-match')).toBe(treeEtag)
      return new Response(null, { status: 304 })
    })

    const result = await getGithubJson(treePath, { GITHUB_TOKEN: 'registry-token', KV_CACHE: kv })
    expect(result).toMatchObject({ status: 304, notModified: true, data: treeBody })
    expect(put).not.toHaveBeenCalled()
  })

  it.each([
    { path: '/users/nuxt', body: treeBody },
    { path: treePath, body: { tree: [] } },
    { path: treePath, body: { oversized: 'x'.repeat(4 * 1024 * 1024) } },
  ])('stores plain JSON for an ineligible $path response', async ({ path, body }) => {
    const kv = memoryKv()
    vi.stubGlobal('fetch', async () => Response.json(body, { headers: { etag: treeEtag } }))

    await getGithubJson(path, { GITHUB_TOKEN: 'registry-token', KV_CACHE: kv })

    expect(await kv.get(`gh-etag:https://api.github.com${path}`)).toBe(JSON.stringify({ etag: treeEtag, body }))
  })

  it.each([
    { data: 'bm90IGd6aXA=' },
    { bytes: 16 * 1024 },
  ])('refetches a tree unconditionally when its compressed cache entry is corrupt', async (corruption) => {
    const kv = memoryKv()
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      return new Headers(init.headers).has('if-none-match')
        ? new Response(null, { status: 304 })
        : Response.json(treeBody, { headers: { etag: treeEtag } })
    })
    vi.stubGlobal('fetch', fetch)
    const bindings = { GITHUB_TOKEN: 'registry-token', KV_CACHE: kv }
    await getGithubJson(treePath, bindings)
    const envelope = await kv.get<Record<string, unknown>>(treeKey, 'json')
    await kv.put(treeKey, JSON.stringify({ ...envelope, ...corruption }))

    await expect(getGithubJson(treePath, bindings)).resolves.toMatchObject({ status: 200, data: treeBody })
    expect(new Headers(fetch.mock.calls[1]?.[1].headers).has('if-none-match')).toBe(false)
  })
})
