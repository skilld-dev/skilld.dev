import type { H3Event } from 'h3'
import { H3 } from 'h3'
import { describe, expect, it } from 'vitest'
import registerPlugin from '../../server/plugins/robots-header'

type MarkdownHook = (context: { html: string, event?: H3Event }) => void
type ResponseHook = (response: Response, event: H3Event) => void

async function convert(html: string, initialRobots = 'index,follow') {
  let onMarkdown: MarkdownHook | undefined
  let onResponse: ResponseHook | undefined
  registerPlugin({ hooks: { hook(name: string, callback: MarkdownHook | ResponseHook) {
    if (name === 'ai-ready:page:markdown')
      onMarkdown = callback as MarkdownHook
    if (name === 'response')
      onResponse = callback as ResponseHook
  } } } as unknown as Parameters<typeof registerPlugin>[0])
  const app = new H3({
    onResponse(response, event) {
      // Mirror Nitro's merge of the route-level response header.
      response.headers.set('x-robots-tag', initialRobots)
      onResponse?.(response, event)
    },
  }).get('/gh/author/repository.md', (event) => {
    event.res.headers.set('x-robots-tag', initialRobots)
    event.res.headers.set('content-type', 'text/markdown; charset=utf-8')
    onMarkdown?.({ html, event })
    return '# Converted page'
  })
  return app.fetch(new Request('http://localhost/gh/author/repository.md'))
}

describe('converted Markdown indexing directives', () => {
  it('keeps an excluded HTML page excluded after conversion', async () => {
    const response = await convert('<meta name="robots" content="noindex,follow"><h1>Repository</h1>')
    expect(response.headers.get('x-robots-tag')).toBe('noindex,follow')
  })

  it('retains the index directive from an admitted HTML page', async () => {
    const response = await convert('<meta name="robots" content="index,follow"><h1>Skill</h1>', 'noindex,follow')
    expect(response.headers.get('x-robots-tag')).toBe('index,follow')
  })

  it('preserves the response policy when the HTML has no directive', async () => {
    const response = await convert('<h1>Page</h1>', 'noindex,follow')
    expect(response.headers.get('x-robots-tag')).toBe('noindex,follow')
  })
})
