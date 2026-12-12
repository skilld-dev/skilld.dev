export interface PrefetchChunk {
  src?: string
  file?: string
  isEntry?: boolean
  isDynamicEntry?: boolean
  imports?: string[]
  dynamicImports?: string[]
  css?: string[]
  assets?: string[]
  preload?: boolean
  prefetch?: boolean
}

const EAGER_ROOT_RE = /(?:^|\/)(?:pages|layouts)\//

function isScript(chunk: PrefetchChunk): boolean {
  return !!chunk.file?.endsWith('.js')
}

function isEagerRoot(key: string, chunk: PrefetchChunk): boolean {
  return !!chunk.isEntry || (!!chunk.isDynamicEntry && EAGER_ROOT_RE.test(chunk.src ?? key))
}

/**
 * Stops speculative `<link rel="prefetch">` hints for chunks reached only
 * through `#entry`'s dynamic imports (inactive layouts, client-only widgets,
 * deferred runtimes). Navigation preloads (`preload`) stay intact, so a route
 * still preloads its own active layout and stylesheets.
 */
export function disableEntryDynamicPrefetch(manifest: Record<string, PrefetchChunk>): void {
  const entryChunks = Object.values(manifest).filter(chunk => chunk.isEntry)
  if (!entryChunks.length)
    throw new Error('Entry chunk is missing from client manifest')

  const visited = new Set<string>()
  const pending = entryChunks.flatMap(chunk => chunk.dynamicImports ?? [])
  while (pending.length) {
    const id = pending.pop()!
    if (visited.has(id))
      continue
    visited.add(id)
    const chunk = manifest[id]
    if (!chunk || chunk.isEntry)
      continue
    chunk.prefetch = false
    pending.push(...chunk.imports ?? [], ...chunk.css ?? [], ...chunk.assets ?? [])
  }
}

/**
 * Keeps `modulepreload` for the scripts a page needs to hydrate: the entry,
 * route pages, layouts, and their static imports. A chunk reached only through
 * a dynamic import stops preloading.
 *
 * A lazy-hydrated section (`hydrate-on-visible`) still renders on the server,
 * so its children register their modules and Nuxt preloads their chunks before
 * first paint. Those chunks now load when the section hydrates. Stylesheets are
 * untouched: the renderer links them regardless of `preload`.
 */
export function limitPreloadToEagerChunks(manifest: Record<string, PrefetchChunk>): string[] {
  const eager = new Set<string>()
  const pending = Object.entries(manifest)
    .filter(([key, chunk]) => isEagerRoot(key, chunk))
    .map(([key]) => key)
  while (pending.length) {
    const key = pending.pop()!
    if (eager.has(key))
      continue
    eager.add(key)
    for (const imported of manifest[key]?.imports ?? [])
      pending.push(imported)
  }

  const demoted: string[] = []
  for (const [key, chunk] of Object.entries(manifest)) {
    if (eager.has(key) || !chunk.preload || !isScript(chunk))
      continue
    chunk.preload = false
    demoted.push(key)
  }
  return demoted
}
