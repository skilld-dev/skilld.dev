import { addWideEventFields, emitWideEvent, startWideEvent } from '@harlan-zw/nuxt-wide-events/server'
import { describe, expect, it } from 'vitest'

function createRequestEvent(context: Record<PropertyKey, unknown> = {}) {
  return { method: 'GET', context } as unknown as Parameters<typeof startWideEvent>[0]
}

describe('wide event subrequest isolation', () => {
  it('does not leak emitted state into a Nitro serverFetch context spread', () => {
    const parent = createRequestEvent({ nitro: { errors: [] } })
    startWideEvent(parent, 'req-parent')
    addWideEventFields(parent, { operation: 'parent' })
    const parentRecord = emitWideEvent(parent, 200, 'skilld', '/gh/owner/repo')
    expect(parentRecord?.requestId).toBe('req-parent')

    // Nitro 3 serverFetch spreads req.context into the internal subrequest context.
    const child = createRequestEvent({ ...parent.context })
    startWideEvent(child, 'req-child')
    addWideEventFields(child, { operation: 'child' })
    const childRecord = emitWideEvent(child, 200, 'skilld', '/api/skills/owner/repo')

    expect(childRecord).toMatchObject({
      requestId: 'req-child',
      operation: 'child',
      path: '/api/skills/owner/repo',
      status: 200,
    })
  })

  it('does not share collecting fields across a context spread while keeping same-event guards', () => {
    const parent = createRequestEvent({ nitro: { errors: [] } })
    startWideEvent(parent, 'req-parent')
    addWideEventFields(parent, { operation: 'parent' })

    const child = createRequestEvent({ ...parent.context })
    startWideEvent(child, 'req-child')
    addWideEventFields(child, { operation: 'child' })

    const childRecord = emitWideEvent(child, 200, 'skilld', '/api/sub')
    const parentRecord = emitWideEvent(parent, 200, 'skilld', '/gh/owner/repo')

    expect(childRecord?.operation).toBe('child')
    expect(parentRecord?.operation).toBe('parent')
    expect(() => startWideEvent(parent)).toThrow('The Wide Event was already emitted.')
  })
})
