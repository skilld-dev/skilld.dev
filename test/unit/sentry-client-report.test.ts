import type { Event } from '@sentry/nuxt'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clearLastRouterError,
  describeThrownValue,
  filterClientReport,
  recordLastRouterError,
} from '../../shared/sentry'

function report(type: string, value: string): Event {
  return { exception: { values: [{ type, value }] } }
}

function namedError(name: string, message: string): Error {
  return Object.assign(new Error(message), { name })
}

function wrappedWithoutMessage(cause: unknown): Error {
  // eslint-disable-next-line unicorn/error-message -- Nuxt can wrap a non-Error throw without a message.
  return new Error('', { cause })
}

describe('filterClientReport', () => {
  afterEach(() => {
    clearLastRouterError()
    vi.useRealTimers()
  })
  it.each([
    { issue: 'SKILLD-5B', thrown: 'ResizeObserver loop limit exceeded', event: report('Error', 'ResizeObserver loop limit exceeded') },
    { issue: 'SKILLD-4Q', thrown: new DOMException('AsyncData request cancelled by deduplication', 'AbortError'), event: report('AbortError', 'AsyncData request cancelled by deduplication') },
    { issue: 'SKILLD-4W', thrown: new Error('AbortError: AsyncData request cancelled by deduplication'), event: report('Error', 'AbortError: AsyncData request cancelled by deduplication') },
    { issue: 'SKILLD-4T', thrown: namedError('FetchError', '[GET] "/api/feed/trending?limit=30": <no response> AsyncData request cancelled by unmount'), event: report('FetchError', '[GET] "/api/feed/trending?limit=30": <no response> AsyncData request cancelled by unmount') },
    { issue: 'SKILLD-59', thrown: new DOMException('signal is aborted without reason', 'AbortError'), event: report('AbortError', 'signal is aborted without reason') },
    { issue: 'SKILLD-4Y', thrown: namedError('FetchError', '[GET] "/_nuxt/v2/builds/meta/f992d060-9682-4700-9b5e-fb06ae8e7456.json": 404 Not Found'), event: report('FetchError', '[GET] "/_nuxt/v2/builds/meta/f992d060-9682-4700-9b5e-fb06ae8e7456.json": 404 Not Found') },
  ])('drops the $issue report that names no site defect', ({ thrown, event }) => {
    expect(filterClientReport(event, { originalException: thrown })).toBeNull()
    expect(filterClientReport(structuredClone(event), {})).toBeNull()
  })

  it.each([
    { issue: 'SKILLD-4P', event: report('TypeError', 'e.toSorted is not a function') },
    { issue: 'SKILLD-4N', event: report('TypeError', 'Failed to fetch') },
    { issue: 'server error', event: report('FetchError', '[GET] "/api/skills": 500 Internal Server Error') },
    { issue: 'current build', event: report('FetchError', '[GET] "/_nuxt/v2/builds/latest.json": 404 Not Found') },
  ])('keeps the $issue report', ({ event }) => {
    expect(filterClientReport(event, {})).toBe(event)
  })

  it('drops manifest polling network errors while keeping other fetch failures', () => {
    const manifestFrameEvent: Event = {
      exception: {
        values: [{
          type: 'TypeError',
          value: 'Failed to fetch (skilld.dev)',
          stacktrace: {
            frames: [
              { filename: './node_modules/nuxt/dist/app/plugins/check-outdated-build.client.mjs', function: 'getLatestManifest' },
              { filename: './node_modules/nuxt/dist/app/composables/manifest.mjs', function: 'fetchManifest' },
            ],
          },
        }],
      },
    }
    expect(filterClientReport(manifestFrameEvent, { originalException: new TypeError('Failed to fetch') })).toBeNull()

    const manifestBreadcrumbEvent: Event = {
      exception: { values: [{ type: 'TypeError', value: 'Load failed' }] },
      breadcrumbs: [
        { category: 'fetch', level: 'error', data: { method: 'GET', url: '/_nuxt/v2/builds/meta/11f0a415-2823-4a01-874f-ba9463bd0daa.json' } },
      ],
    }
    expect(filterClientReport(manifestBreadcrumbEvent, { originalException: new TypeError('Load failed') })).toBeNull()

    const apiFetchEvent: Event = {
      exception: { values: [{ type: 'TypeError', value: 'Failed to fetch (skilld.dev)' }] },
      breadcrumbs: [
        { category: 'fetch', level: 'error', data: { method: 'GET', url: '/_nuxt/v2/builds/meta/11f0a415-2823-4a01-874f-ba9463bd0daa.json' } },
        { category: 'fetch', level: 'error', data: { method: 'GET', url: '/api/skills' } },
      ],
    }
    expect(filterClientReport(apiFetchEvent, { originalException: new TypeError('Failed to fetch') })).toBe(apiFetchEvent)
  })

  it('names what a messageless or default HTTPError was thrown with, and never its content', () => {
    const loadFailure = new globalThis.Event('error')
    Object.defineProperty(loadFailure, 'target', { value: { tagName: 'SCRIPT', src: 'https://skilld.dev/_nuxt/v2/BzUDwpzU.js' } })
    const fromEvent = filterClientReport(report('Error', ''), { originalException: wrappedWithoutMessage(loadFailure) })
    expect(fromEvent?.tags).toEqual({ 'thrown.cause': 'Event:error:SCRIPT' })

    const fromObject = filterClientReport(report('Error', ''), { originalException: wrappedWithoutMessage({ secret: 'value', code: 42 }) })
    expect(fromObject?.tags).toEqual({ 'thrown.cause': 'Object:code,secret' })

    const httpError500 = Object.assign(new Error('HTTPError 500', { cause: { status: 500, type: 'nav', token: 'private' } }), { name: 'HTTPError' })
    const fromHttpError = filterClientReport(report('HTTPError', 'HTTPError 500'), { originalException: httpError500 })
    expect(fromHttpError?.tags).toEqual({ 'thrown.cause': 'Object:status,token,type' })
  })

  it('leaves the tags alone when the error carries its own message', () => {
    const event = report('Error', 'Skill not found')
    expect(filterClientReport(event, { originalException: new Error('Skill not found', { cause: new globalThis.Event('error') }) })?.tags).toBeUndefined()
  })

  it('tags an HTTPError 500 whose cause was stripped using the raw router rejection once', () => {
    const loadFailure = new globalThis.Event('error')
    Object.defineProperty(loadFailure, 'target', { value: { tagName: 'LINK', href: 'https://skilld.dev/_nuxt/v2/app.css' } })
    recordLastRouterError(loadFailure)

    const strippedHttpError = namedError('HTTPError', 'HTTPError 500')
    const first = filterClientReport(report('HTTPError', 'HTTPError 500'), { originalException: strippedHttpError })
    expect(first?.tags).toEqual({ 'thrown.cause': 'Event:error:LINK' })

    const second = filterClientReport(report('HTTPError', 'HTTPError 500'), { originalException: namedError('HTTPError', 'HTTPError 500') })
    expect(second?.tags).toBeUndefined()
  })

  it('tags a messageless Error and serialized HTTPError 500 from the recorded router rejection', () => {
    recordLastRouterError({ status: 500, token: 'secret' })
    const fromMessageless = filterClientReport(report('Error', ''), { originalException: namedError('Error', '') })
    expect(fromMessageless?.tags).toEqual({ 'thrown.cause': 'Object:status,token' })

    recordLastRouterError(undefined)
    const fromSerialized = filterClientReport(report('HTTPError', 'HTTPError 500'), {})
    expect(fromSerialized?.tags).toEqual({ 'thrown.cause': 'undefined' })
  })

  it('drops a recorded router rejection after its TTL expires', () => {
    vi.useFakeTimers()
    recordLastRouterError({ code: 'STALE' })
    vi.advanceTimersByTime(5_001)

    const result = filterClientReport(report('HTTPError', 'HTTPError 500'), { originalException: namedError('HTTPError', 'HTTPError 500') })
    expect(result?.tags).toBeUndefined()
  })

  it('drops a recorded router rejection once navigation clears it', () => {
    recordLastRouterError(new globalThis.Event('error'))
    clearLastRouterError()

    const result = filterClientReport(report('HTTPError', 'HTTPError 500'), { originalException: namedError('HTTPError', 'HTTPError 500') })
    expect(result?.tags).toBeUndefined()
  })

  it('ignores normal errors when recording and never tags unrelated errors', () => {
    recordLastRouterError(new TypeError('Cannot read properties of undefined'))
    expect(filterClientReport(report('HTTPError', 'HTTPError 500'), { originalException: namedError('HTTPError', 'HTTPError 500') })?.tags).toBeUndefined()

    recordLastRouterError({ code: 'ROUTER_ONLY' })
    expect(filterClientReport(report('Error', 'Skill not found'), { originalException: new Error('Skill not found') })?.tags).toBeUndefined()
  })

  it('prefers the error cause over the recorded router rejection and clears the slot', () => {
    recordLastRouterError(new globalThis.Event('error'))
    const withCause = Object.assign(new Error('HTTPError 500', { cause: { code: 'DIRECT' } }), { name: 'HTTPError' })
    expect(filterClientReport(report('HTTPError', 'HTTPError 500'), { originalException: withCause })?.tags).toEqual({ 'thrown.cause': 'Object:code' })
    expect(filterClientReport(report('HTTPError', 'HTTPError 500'), { originalException: namedError('HTTPError', 'HTTPError 500') })?.tags).toBeUndefined()
  })
})

describe('describeThrownValue', () => {
  it('classifies Events with and without a target tag name', () => {
    const withTarget = new globalThis.Event('error')
    Object.defineProperty(withTarget, 'target', { value: { tagName: 'SCRIPT', src: 'https://skilld.dev/secret.js' } })
    expect(describeThrownValue(withTarget)).toBe('Event:error:SCRIPT')
    expect(describeThrownValue(new globalThis.Event('abort'))).toBe('Event:abort')
  })

  it.each([
    { label: 'null', value: null, expected: 'null' },
    { label: 'undefined', value: undefined, expected: 'undefined' },
    { label: 'string', value: 'private token', expected: 'string' },
    { label: 'number', value: 500, expected: 'number' },
    { label: 'boolean', value: false, expected: 'boolean' },
    { label: 'bigint', value: 1n, expected: 'bigint' },
    { label: 'symbol', value: Symbol('secret'), expected: 'symbol' },
    { label: 'TypeError', value: new TypeError('secret detail'), expected: 'TypeError' },
    { label: 'DOMException', value: new DOMException('aborted', 'AbortError'), expected: 'DOMException:AbortError' },
    { label: 'messageless Error', value: namedError('Error', ''), expected: 'Error' },
    { label: 'empty plain object', value: {}, expected: 'Object' },
    { label: 'Array', value: ['secret'], expected: 'Array' },
    { label: 'Map', value: new Map([['k', 'v']]), expected: 'Map' },
  ])('classifies $label without leaking content', ({ value, expected }) => {
    expect(describeThrownValue(value)).toBe(expected)
  })

  it('lists at most 8 sorted safe keys for plain objects and never their values', () => {
    const value = {
      'z': 'secret',
      'a': 1,
      'bad key!': 'ignored',
      'b': 2,
      'c': 3,
      'd': 4,
      'e': 5,
      'f': 6,
      'g': 7,
      'h': 8,
    }
    expect(describeThrownValue(value)).toBe('Object:a,b,c,d,e,f,g,h')

    const nullProto = Object.assign(Object.create(null), { code: 500, token: 'private' })
    expect(describeThrownValue(nullProto)).toBe('Object:code,token')
  })

  it('includes a safe cause kind on empty or default HTTPError without looping on cycles', () => {
    const httpWithEvent = Object.assign(new Error('HTTPError 500', { cause: new globalThis.Event('error') }), { name: 'HTTPError' })
    expect(describeThrownValue(httpWithEvent)).toBe('HTTPError:Event:error')

    const cyclic = namedError('HTTPError', 'HTTPError 500')
    ;(cyclic as Error & { cause?: unknown }).cause = cyclic
    expect(describeThrownValue(cyclic)).toBe('HTTPError')
  })
})
