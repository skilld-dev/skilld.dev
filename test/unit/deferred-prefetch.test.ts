import { describe, expect, it } from 'vitest'
import { disableEntryDynamicPrefetch, limitPreloadToEagerChunks } from '../../shared/deferred-prefetch'

describe('disableEntryDynamicPrefetch', () => {
  it('stops entry dynamic imports, their static imports, css, and assets from prefetching while keeping preloads', () => {
    const manifest = {
      'entry': {
        file: 'entry.js',
        isEntry: true,
        preload: true,
        prefetch: false,
        imports: ['runtime'],
        dynamicImports: ['entry', 'admin-layout', 'toaster'],
      },
      'runtime': { file: 'runtime.js', preload: true, prefetch: true },
      'admin-layout': {
        file: 'admin-layout.js',
        preload: true,
        prefetch: true,
        imports: ['admin-sdk'],
        css: ['admin-layout.css'],
        assets: ['admin-logo.svg'],
      },
      'admin-sdk': { file: 'admin-sdk.js', imports: ['admin-layout'], preload: true, prefetch: true },
      'admin-layout.css': { file: 'admin-layout.css', preload: true, prefetch: true },
      'admin-logo.svg': { file: 'admin-logo.svg', preload: true, prefetch: true },
      'toaster': { file: 'toaster.js', preload: true, prefetch: true },
      'unrelated': { file: 'unrelated.js', preload: true, prefetch: true },
    }

    disableEntryDynamicPrefetch(manifest)

    expect(Object.entries(manifest).filter(([, c]) => c.prefetch).map(([k]) => k)).toEqual(['runtime', 'unrelated'])
    expect(Object.entries(manifest).filter(([, c]) => c.preload).map(([k]) => k)).toEqual([
      'entry',
      'runtime',
      'admin-layout',
      'admin-sdk',
      'admin-layout.css',
      'admin-logo.svg',
      'toaster',
      'unrelated',
    ])
  })

  it('rejects a manifest without an entry chunk', () => {
    expect(() => disableEntryDynamicPrefetch({})).toThrow('Entry chunk is missing')
  })
})

describe('limitPreloadToEagerChunks', () => {
  it('keeps preloads for entry, pages, layouts, and their static imports while demoting lazy component scripts', () => {
    const manifest = {
      'entry': { file: 'entry.js', isEntry: true, preload: true, imports: ['runtime'] },
      'runtime': { file: 'runtime.js', preload: true },
      'pages/index.vue': { file: 'index.js', isDynamicEntry: true, preload: true, imports: ['hero'] },
      'hero': { file: 'hero.js', preload: true },
      'layouts/default.vue': { file: 'default.js', isDynamicEntry: true, preload: true },
      'components/HomeDemos.vue': { file: 'demos.js', isDynamicEntry: true, preload: true, imports: ['demo-helper'] },
      'demo-helper': { file: 'demo-helper.js', preload: true },
      'HomeDemos.css': { file: 'demos.css', preload: true },
    }

    const demoted = limitPreloadToEagerChunks(manifest)

    expect(demoted).toEqual(['components/HomeDemos.vue', 'demo-helper'])
    expect(Object.entries(manifest).filter(([, c]) => c.preload).map(([k]) => k)).toEqual([
      'entry',
      'runtime',
      'pages/index.vue',
      'hero',
      'layouts/default.vue',
      'HomeDemos.css',
    ])
  })
})
