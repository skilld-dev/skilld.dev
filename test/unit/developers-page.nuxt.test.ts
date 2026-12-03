import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, it, vi } from 'vitest'
import { apiSnippets } from '../../layers/marketing/app/utils/developer-setup'

// The OG image module renders nothing in this environment.
vi.stubGlobal('defineOgImage', () => {})

async function mountAt(route: string) {
  return await mountSuspended(
    await import('../../layers/marketing/app/pages/developers/index.vue').then(module => module.default),
    { route },
  )
}

describe('developers page API setup', () => {
  it('renders the sample the query names, so the choice works before hydration', async () => {
    const curl = await mountAt('/developers?setup=api&sample=curl')
    const codes = curl.findAll('code').map(code => code.text())
    expect(codes).toContain(apiSnippets.curlQuickStart)
    expect(codes).not.toContain(apiSnippets.sdkInstall)
    expect(codes).not.toContain(apiSnippets.sdkCliExample)
    expect(curl.find('a[aria-current="true"][href*="sample=curl"]').exists()).toBe(true)

    const sdk = await mountAt('/developers?setup=api')
    const sdkCodes = sdk.findAll('code').map(code => code.text())
    expect(sdkCodes).toContain(apiSnippets.sdkInstall)
    expect(sdkCodes).toContain(apiSnippets.sdkCliExample)
  })
})
