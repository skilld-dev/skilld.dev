export const SDK_VERSION = '11.1.0'

// Record the SDK boundary without sending reports from the fixture.
export function init(options: { release?: string }) {
  document.documentElement.dataset.sentryRelease = options.release ?? 'unset'
}
