import { setResponseHeader } from 'h3'
import { definePlugin } from 'nitro'
import { robotsFromHtml } from '#shared/robots-meta'

const EMAIL_PREVIEW_PATHS = new Set(['/weekly/preview', '/digest/preview', '/welcome/preview'])

function isEmailPreview(pathname: string) {
  try {
    const sourcePath = decodeURI(pathname).replace(/(?:\/index)?\.md$/, '').replace(/\/$/, '')
    return EMAIL_PREVIEW_PATHS.has(sourcePath)
  }
  catch {
    return false
  }
}

/**
 * Make `X-Robots-Tag` repeat the robots meta tag the page rendered.
 *
 * See `shared/robots-meta.ts` for why the header must not decide on its own.
 * Public email previews have their own indexing policy.
 */
export default definePlugin((nitroApp) => {
  nitroApp.hooks?.hook('ai-ready:page:markdown', ({ html, event }) => {
    if (!event)
      return
    const directive = robotsFromHtml(html)
    if (directive) {
      event.context._robotsHeaderDirective = directive
      setResponseHeader(event, 'x-robots-tag', directive)
    }
  })

  nitroApp.hooks?.hook('render:html', (html, { event }) => {
    const directive = robotsFromHtml(html.head.join(''))
    if (directive)
      event.context._robotsHeaderDirective = directive
  })

  nitroApp.hooks?.hook('render:response', (response, { event }) => {
    if (event.context._robotsHeaderDirective || typeof response.body !== 'string')
      return
    const headEnd = response.body.indexOf('</head>')
    const head = headEnd === -1 ? response.body : response.body.slice(0, headEnd)
    const directive = robotsFromHtml(head)
    if (directive)
      event.context._robotsHeaderDirective = directive
  })

  // Nitro merges the route-level header after rendering. Apply the page
  // directive to the outgoing response once that merge has finished.
  nitroApp.hooks?.hook('response', (response, event) => {
    const preview = isEmailPreview(event.url.pathname)
    const contentType = response.headers.get('content-type')?.split(';', 1)[0]
    if (contentType !== 'text/html' && contentType !== 'text/markdown' && !(preview && response.status === 304))
      return

    const directive = preview ? 'noindex, follow' : event.context._robotsHeaderDirective
    if (typeof directive === 'string')
      response.headers.set('x-robots-tag', directive)
  })
})
