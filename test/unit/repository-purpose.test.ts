import { afterEach, describe, expect, it, vi } from 'vitest'
import { classifyRepositoryPurpose, decideRepositoryPurposeAdmission, repositoryPurposeDecisionRequest, repositoryPurposeEvidenceSchema } from '../../layers/registry/server/utils/repository-purpose'

afterEach(() => vi.restoreAllMocks())

const evidence = {
  owner: 'vinta',
  repo: 'awesome-python',
  sourceCommit: 'a'.repeat(40),
  description: 'A directory of Python tools',
  readme: { path: 'README.md', content: '# Awesome Python\nCurated links to tools.' },
  treeComplete: true,
  fileCount: 40,
  skillCount: 3,
  paths: ['README.md', '.claude/skills/audit/SKILL.md'],
  skills: [{ path: '.claude/skills/audit/SKILL.md', content: 'Review links in this repository.' }],
}

function answer(purpose = 'directory', probability = 0.99) {
  return {
    model: 'gpt-6-luna',
    answers: [{
      name: 'purpose',
      type: 'choice',
      choice: purpose,
      confidence: probability,
      probabilities: [
        { value: 'skill-pack', probability: purpose === 'skill-pack' ? probability : 0 },
        { value: 'software', probability: purpose === 'software' ? probability : 0 },
        { value: 'directory', probability: purpose === 'directory' ? probability : 0 },
        { value: 'mirror', probability: purpose === 'mirror' ? probability : 0 },
        { value: 'uncertain', probability: purpose === 'uncertain' ? probability : 1 - probability },
      ],
    }],
  }
}

describe('repository purpose', () => {
  it.each([40, 64])('accepts a %s character commit ID in evidence', (length) => {
    const input = { ...evidence, sourceCommit: '0123456789abcdef'.repeat(4).slice(0, length) }
    expect(repositoryPurposeEvidenceSchema.parse(input)).toEqual(input)
  })

  it.each(['', ...[39, 41, 63, 65].map(length => 'a'.repeat(length)), 'A'.repeat(40), 'A'.repeat(64), `${'a'.repeat(63)}g`, `${'a'.repeat(40)}\n`, `${'a'.repeat(64)}\n`])('rejects malformed commit ID %j', (sourceCommit) => {
    expect(repositoryPurposeEvidenceSchema.safeParse({ ...evidence, sourceCommit }).success).toBe(false)
  })

  it('builds an OpenAI Decisions API request with all five purpose choices', () => {
    const req = repositoryPurposeDecisionRequest(evidence)
    expect(req.model).toBe('gpt-6-luna')
    expect(JSON.parse(req.input)).toEqual(evidence)
    expect(req.questions).toHaveLength(1)
    expect(req.questions[0]?.name).toBe('purpose')
    expect(req.questions[0]?.type).toBe('choice')
    expect(req.questions[0]?.choices.map(choice => choice.value)).toEqual(['skill-pack', 'software', 'directory', 'mirror', 'uncertain'])
  })

  it('identifies a directory with only three incidental Skills', async () => {
    const result = await classifyRepositoryPurpose(evidence, async () => answer())
    expect(result).toMatchObject({ _tag: 'classified', purpose: 'directory', probability: 0.99, model: 'gpt-6-luna', sourceCommit: evidence.sourceCommit })
  })

  it('defaults the recorded model name when the Decisions reply omits model', async () => {
    const { model: _omitted, ...withoutModel } = answer()
    const result = await classifyRepositoryPurpose(evidence, async () => withoutModel)
    expect(result).toMatchObject({ _tag: 'classified', purpose: 'directory', model: 'gpt-6-luna' })
  })

  it.each(['software', 'skill-pack', 'mirror'] as const)('keeps %s separate from directory volume', async (purpose) => {
    const result = await classifyRepositoryPurpose({ ...evidence, skillCount: 400 }, async () => answer(purpose))
    expect(result).toMatchObject({ _tag: 'classified', purpose })
  })

  it('keeps a low-probability finding uncertain', async () => {
    const result = await classifyRepositoryPurpose(evidence, async () => answer('directory', 0.55))
    expect(result).toMatchObject({ _tag: 'classified', purpose: 'uncertain', reason: 'Low probability requires human review.' })
  })

  it('records missing purpose evidence without calling the model', async () => {
    const judge = vi.fn()
    const result = await classifyRepositoryPurpose({ ...evidence, description: null, readme: null, skills: [] }, judge)
    expect(result).toMatchObject({ _tag: 'classified', purpose: 'uncertain', reason: 'Repository purpose evidence is missing.' })
    expect(judge).not.toHaveBeenCalled()
  })

  it('rejects an invalid provider answer or duplicate probabilities', async () => {
    expect(await classifyRepositoryPurpose(evidence, async () => ({ answers: [{ name: 'purpose', choice: 'directory' }] })))
      .toMatchObject({ _tag: 'rejected', reason: 'invalid_answer' })
    expect(await classifyRepositoryPurpose(evidence, async () => ({
      answers: [{
        name: 'purpose',
        type: 'choice',
        choice: 'directory',
        probabilities: [
          { value: 'directory', probability: 0.99 },
          { value: 'directory', probability: 0.01 },
          { value: 'software', probability: 0 },
          { value: 'mirror', probability: 0 },
          { value: 'uncertain', probability: 0 },
        ],
      }],
    }))).toMatchObject({ _tag: 'rejected', reason: 'invalid_answer' })
  })

  it('propagates provider failures so the queue can retry', async () => {
    await expect(classifyRepositoryPurpose(evidence, async () => {
      throw new Error('Provider unavailable')
    }))
      .rejects
      .toThrow('Provider unavailable')
  })
})

describe('purpose admission', () => {
  it.each(['directory', 'mirror', 'uncertain'] as const)('holds new %s repositories without changing human admission', (purpose) => {
    expect(decideRepositoryPurposeAdmission({ purpose, hasStoredSkills: false, humanEligible: false, ownerVerified: false }))
      .toEqual({ _tag: 'held', reason: 'repository_purpose_review_required' })
  })

  it.each(['software', 'skill-pack'] as const)('lets %s continue through the existing admission rules', (purpose) => {
    expect(decideRepositoryPurposeAdmission({ purpose, hasStoredSkills: false, humanEligible: false, ownerVerified: false }))
      .toEqual({ _tag: 'continue' })
  })

  it.each(['hasStoredSkills', 'humanEligible', 'ownerVerified'] as const)('preserves %s source recovery', (signal) => {
    expect(decideRepositoryPurposeAdmission({ purpose: 'directory', hasStoredSkills: false, humanEligible: false, ownerVerified: false, [signal]: true }))
      .toEqual({ _tag: 'continue' })
  })
})
