import type { SkillAudit } from '../../app/utils/skill-audit-overview'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive, ref } from 'vue'
import SkillThirdPartyChecks from '../../layers/registry/app/components/_SkillThirdPartyChecks.vue'

const route = reactive({
  matched: [],
  path: '/gh/acme/skills/deploy',
  query: {},
  hash: '',
  params: { owner: 'acme', repo: 'skills', name: 'deploy' },
})

let liveSkillState: {
  data: { id: string, audits: SkillAudit[], fetchedAt: string } | null
  error: Error | null
  status: 'idle' | 'pending' | 'success' | 'error'
} = {
  data: null,
  error: null,
  status: 'success',
}

mockNuxtImport('useRoute', () => () => route)
mockNuxtImport('navigateTo', () => vi.fn())
vi.stubGlobal('defineOgImage', () => {})
mockNuxtImport('useSchemaOrg', () => () => {})

mockNuxtImport('useFetch', () => (url: unknown, options?: { transform?: (value: unknown) => unknown }) => {
  const key = typeof url === 'function' ? url() : url
  if (typeof key === 'string' && key.startsWith('/api/skills/'))
    return { data: ref(options?.transform ? options.transform(skillPayload()) : skillPayload()), status: ref('success'), error: ref(null), refresh: vi.fn(), execute: vi.fn(), clear: vi.fn() }
  if (key === '/api/run-checks/flags')
    return { data: ref({ items: [] }), status: ref('success'), error: ref(null), refresh: vi.fn(), execute: vi.fn(), clear: vi.fn() }
  return { data: ref(null), status: ref('success'), error: ref(null), refresh: vi.fn(), execute: vi.fn(), clear: vi.fn() }
})

mockNuxtImport('useLazyFetch', () => () => ({
  data: ref(null),
  status: ref('idle'),
  error: ref(null),
  refresh: vi.fn(),
  execute: vi.fn(),
  clear: vi.fn(),
}))

mockNuxtImport('useAsyncData', () => (key: unknown) => {
  const resolvedKey = typeof key === 'function' ? key() : key
  if (typeof resolvedKey === 'string' && resolvedKey.startsWith('skill-live:')) {
    return {
      data: ref(liveSkillState.data),
      error: ref(liveSkillState.error),
      status: ref(liveSkillState.status),
      refresh: vi.fn(),
    }
  }
  return {
    data: ref(null),
    error: ref(null),
    status: ref('success'),
    refresh: vi.fn(),
  }
})

const warningAudit: SkillAudit = {
  provider: 'Socket',
  slug: 'socket',
  status: 'warn',
  summary: 'Outbound shell command detected',
  auditedAt: '2026-12-22T00:00:00.000Z',
  riskLevel: 'medium',
}

function skillPayload() {
  return {
    owner: 'acme',
    repo: 'skills',
    name: 'deploy',
    registryPath: '/gh/acme/skills/deploy',
    displayName: 'Deploy',
    githubUrl: 'https://github.com/acme/skills',
    description: 'Deploys a project.',
    license: null,
    stars: 12,
    forks: 1,
    pushedAt: '2026-08-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    maturity: null,
    branch: 'main',
    skillPath: 'skills/deploy/SKILL.md',
    resolutionStatus: 'ok',
    sourceGone: false,
    tier: 'community',
    contentHtml: '<h2>Deploy</h2><p>body</p>',
    raw: null,
    frontmatter: null,
    assets: [],
    assetCount: 0,
    curators: [],
    tags: [],
    keywords: [],
    likeCount: 0,
    faqs: [],
    summary: null,
    dependencies: [],
    sourceFacts: {
      description: { present: true, length: 18, source: 'frontmatter' },
      repository: {
        pushedAt: '2026-08-01T00:00:00.000Z',
        pushedAgeDays: 23,
        createdAt: '2026-01-01T00:00:00.000Z',
        stars: 12,
        forks: 1,
        defaultBranch: 'main',
      },
      source: {
        resolved: true,
        gone: false,
        resolutionStatus: 'ok',
        skillPath: 'skills/deploy/SKILL.md',
        currentSha: 'abc',
        hasCurrentSha: true,
        latestRevisionSha: 'abc',
        modifiedAt: null,
        modifiedAgeDays: null,
        referencesCount: 0,
        lastSyncedAt: null,
        lastSyncedAgeDays: null,
        syncStatus: 'ok',
      },
      frontmatter: {
        present: true,
        keys: ['description', 'name'],
        model: null,
        allowedTools: [],
        capabilityScopes: [],
        mcpServers: [],
      },
      behaviors: [],
    },
    provenance: {
      owner: 'acme',
      repo: 'skills',
      branch: 'main',
      skillPath: 'skills/deploy/SKILL.md',
      sourceCommitSha: 'abc',
      sourceCommitUrl: 'https://github.com/acme/skills/commit/abc',
      skillFileUrl: 'https://github.com/acme/skills/blob/main/skills/deploy/SKILL.md',
      historyUrl: null,
      modifiedAt: null,
      referencesCount: 0,
      lastSyncedAt: null,
      syncStatus: 'ok',
    },
    seo: {
      indexScore: 0,
      indexable: false,
      reasons: [],
      syncedAt: null,
      curatorCount: 0,
      curatorReasonCount: 0,
      approvedSocialCount: 0,
      authorSocialCount: 0,
    },
    trust: { tier: 'untrusted', source: 'computed', score: 0, reasons: [], syncedAt: null },
    duplicateGroup: null,
    demo: null,
  }
}

describe('third-party checks panel', () => {
  beforeEach(() => {
    liveSkillState = { data: null, error: null, status: 'success' }
  })

  it('shows unavailable instead of an empty report state when audits fail to load', async () => {
    const wrapper = await mountSuspended(SkillThirdPartyChecks, {
      props: { audits: [], unavailable: true },
    })

    expect(wrapper.text()).toContain('Third-party checks are unavailable.')
    expect(wrapper.text()).not.toContain('No third-party reports yet.')
    wrapper.unmount()
  })

  it('prefers unavailable over stale audit entries when marked unavailable', async () => {
    const wrapper = await mountSuspended(SkillThirdPartyChecks, {
      props: { audits: [warningAudit], unavailable: true },
    })

    expect(wrapper.text()).toContain('Third-party checks are unavailable.')
    expect(wrapper.text()).not.toContain('1 warning')
    wrapper.unmount()
  })

  it('does not claim no reports yet while third-party checks are loading', async () => {
    const wrapper = await mountSuspended(SkillThirdPartyChecks, {
      props: { audits: [], loading: true },
    })

    expect(wrapper.text()).toContain('Loading third-party checks.')
    expect(wrapper.text()).not.toContain('No third-party reports yet.')
    wrapper.unmount()
  })

  it('shows an empty report state only when checks loaded with no reports', async () => {
    const wrapper = await mountSuspended(SkillThirdPartyChecks, {
      props: { audits: [] },
    })

    expect(wrapper.text()).toContain('No third-party reports yet.')
    expect(wrapper.text()).not.toContain('Third-party checks are unavailable.')
    wrapper.unmount()
  })

  it('renders an unavailable state in SkillDetail when /api/skill-live fails with 503', async () => {
    liveSkillState = {
      data: null,
      error: Object.assign(new Error('Skill audits are unavailable upstream'), { statusCode: 503 }),
      status: 'error',
    }
    const SkillDetail = await import('../../layers/registry/app/components/SkillDetail.vue').then(m => m.default)
    const wrapper = await mountSuspended(SkillDetail, {
      props: { owner: 'acme', repo: 'skills', name: 'deploy' },
    })

    const panel = wrapper.find('#third-party-checks')
    expect(panel.text()).toContain('Third-party checks are unavailable.')
    expect(panel.text()).not.toContain('No third-party reports yet.')
    wrapper.unmount()
  })

  it('renders a loading state in SkillDetail while /api/skill-live is pending', async () => {
    liveSkillState = {
      data: null,
      error: null,
      status: 'pending',
    }
    const SkillDetail = await import('../../layers/registry/app/components/SkillDetail.vue').then(m => m.default)
    const wrapper = await mountSuspended(SkillDetail, {
      props: { owner: 'acme', repo: 'skills', name: 'deploy' },
    })

    const panel = wrapper.find('#third-party-checks')
    expect(panel.text()).toContain('Loading third-party checks.')
    expect(panel.text()).not.toContain('No third-party reports yet.')
    wrapper.unmount()
  })

  it('renders security warnings in SkillDetail when /api/skill-live returns audits', async () => {
    liveSkillState = {
      data: { id: 'acme/skills/deploy', audits: [warningAudit], fetchedAt: '2026-12-27T00:00:00.000Z' },
      error: null,
      status: 'success',
    }
    const SkillDetail = await import('../../layers/registry/app/components/SkillDetail.vue').then(m => m.default)
    const wrapper = await mountSuspended(SkillDetail, {
      props: { owner: 'acme', repo: 'skills', name: 'deploy' },
    })

    const panel = wrapper.find('#third-party-checks')
    expect(panel.text()).toContain('1 warning')
    expect(panel.text()).toContain('Socket')
    wrapper.unmount()
  })
})
