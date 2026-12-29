import { mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import { defineComponent, h } from 'vue'
import SkillSearchRepositoryModal from '../../app/components/SkillSearchRepositoryModal.client.vue'

const repository = { _tag: 'repository', owner: 'acme', repo: 'skills', url: 'https://github.com/acme/skills' } as const
const wrappers: Awaited<ReturnType<typeof mountSuspended>>[] = []

const modalStub = defineComponent({
  props: { open: Boolean },
  setup: (props, { slots }) => () => props.open ? h('div', slots.content?.()) : null,
})

async function mountModal(task: { _tag: 'held' | 'declined' | 'failed', repository: typeof repository, reason: string }) {
  registerEndpoint('/api/repos/acme/skills', () => ({}))
  const wrapper = await mountSuspended(defineComponent({
    setup() {
      const { repositoryModalOpen, repositoryTask } = useSkillSearch()
      repositoryTask.value = task
      repositoryModalOpen.value = true
      return () => h(SkillSearchRepositoryModal)
    },
  }), { global: { stubs: { UModal: modalStub } } })
  wrappers.push(wrapper)
  await flushPromises()
  return wrapper.text()
}

afterEach(() => {
  for (const wrapper of wrappers.splice(0))
    wrapper.unmount()
})

describe('repository index dialog', () => {
  it('shows the review reason and no Retry for a held repository', async () => {
    const text = await mountModal({ _tag: 'held', repository, reason: 'A person needs to review it.' })

    expect(text).toContain('This repository is waiting for review')
    expect(text).toContain('A person needs to review it.')
    expect(text).not.toContain('Retry indexing')
  })

  it('says a declined repository will not be indexed, with no Retry', async () => {
    const text = await mountModal({ _tag: 'declined', repository, reason: 'A person decided not to index it.' })

    expect(text).toContain('skilld will not index this repository')
    expect(text).not.toContain('Retry indexing')
  })

  it('keeps Retry for a failure that another attempt can clear', async () => {
    expect(await mountModal({ _tag: 'failed', repository, reason: 'Repository indexing failed. Try again.' }))
      .toContain('Retry indexing')
  })
})
