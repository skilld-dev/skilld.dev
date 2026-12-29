import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, it, vi } from 'vitest'
import { nextTick, ref } from 'vue'
import GithubBadgePage from '../../app/pages/brand-kit/github-badge.vue'

const copy = vi.hoisted(() => vi.fn())

mockNuxtImport('useClipboard', () => () => ({ copy, copied: ref(false) }))

describe('github badge brand kit', () => {
  it('copies the selected badge and identifies its destination', async () => {
    const wrapper = await mountSuspended(GithubBadgePage)
    const snippet = wrapper.get('[data-testid="badge-readme-snippet"]')
    const button = snippet.get('button[aria-label="Copy README snippet"]')
    await button.trigger('click')
    expect(copy).toHaveBeenLastCalledWith(expect.stringContaining('<a href="https://skilld.dev/gh/jd-solanki/ai">'))

    for (const label of ['Individual skill', 'Hide', 'With likes'])
      await wrapper.findAll('button').find(item => item.text() === label)!.trigger('click')
    await button.trigger('click')

    const url = 'skilld.dev/gh/jd-solanki/ai/setup-jd-solanki-skills'
    expect(copy).toHaveBeenLastCalledWith(expect.stringContaining(`<a href="https://${url}">`))
    expect(snippet.get('p').text()).toContain(url)
    const image = new DOMParser().parseFromString(copy.mock.lastCall![0], 'text/html').querySelector('img')!
    const src = new URL(image.src)
    expect(src.pathname).toBe('/b/jd-solanki/ai/setup-jd-solanki-skills')
    expect(src.searchParams.get('likes')).toBe('1')
    expect(src.searchParams.get('label')).toBe('0')
    wrapper.unmount()
  })

  it('keeps the preview color picker inside the README preview', async () => {
    const wrapper = await mountSuspended(GithubBadgePage)

    expect(wrapper.find('[aria-label="GitHub theme preview"]').exists()).toBe(false)
    expect(wrapper.get('[aria-label="README preview color"]').exists()).toBe(true)

    await wrapper.get('button[aria-label="Preview dark badge"]').trigger('click')
    await nextTick()

    expect(wrapper.get('.github-readme').attributes('data-github-theme')).toBe('dark')
  })
})
