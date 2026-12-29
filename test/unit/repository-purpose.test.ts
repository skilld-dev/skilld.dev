import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  classifyRepositoryPurpose,
  createRepositoryPurposeJudge,
  decideRepositoryPurposeAdmission,
  parseRepositoryPurposeAnthropicReply,
  REPOSITORY_PURPOSE_FALLBACK_MODEL,
  REPOSITORY_PURPOSE_MODEL,
  repositoryPurposeAnthropicRequest,
  repositoryPurposeDecisionRequest,
  repositoryPurposeEvidenceSchema,
  resolveRepositoryPurposeModelId,
} from '../../layers/registry/server/utils/repository-purpose'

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

  it('rejects an invalid provider answer, duplicate probabilities, or conflicting answers', async () => {
    expect(await classifyRepositoryPurpose(evidence, async () => ({ answers: [{ name: 'purpose', choice: 'directory' }] })))
      .toMatchObject({ _tag: 'rejected', reason: 'invalid_answer' })
    expect(await classifyRepositoryPurpose(evidence, async () => ({
      answers: [answer('directory').answers[0], answer('software').answers[0]],
    }))).toMatchObject({ _tag: 'rejected', reason: 'invalid_answer' })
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

  it('selects OpenAI when OPENAI_API_KEY is set and falls back to Claude Haiku 5.5 otherwise', () => {
    expect(resolveRepositoryPurposeModelId({ OPENAI_API_KEY: 'sk-openai' })).toBe(REPOSITORY_PURPOSE_MODEL)
    expect(resolveRepositoryPurposeModelId({ OPENAI_API_KEY: '   ' })).toBe(REPOSITORY_PURPOSE_FALLBACK_MODEL)
    expect(resolveRepositoryPurposeModelId({})).toBe(REPOSITORY_PURPOSE_FALLBACK_MODEL)
  })

  it('builds a strict Anthropic JSON schema request and parses its reply into a finding', async () => {
    const req = repositoryPurposeAnthropicRequest(evidence)
    expect(req.response_format?.type).toBe('json_schema')
    expect(req.messages[1]).toEqual({ role: 'user', content: JSON.stringify(evidence) })

    const parsed = parseRepositoryPurposeAnthropicReply({
      choices: [{
        message: {
          content: JSON.stringify({
            choice: 'directory',
            probabilities: {
              'skill-pack': 0.01,
              'software': 0.01,
              'directory': 0.96,
              'mirror': 0.01,
              'uncertain': 0.01,
            },
          }),
        },
      }],
    })
    const result = await classifyRepositoryPurpose(evidence, async () => parsed)
    expect(result).toMatchObject({ _tag: 'classified', purpose: 'directory', probability: 0.96, model: 'claude-haiku-5-5' })
    expect(parseRepositoryPurposeAnthropicReply({ choices: [{ message: { content: 'not-json' } }] })).toBeNull()
  })

  it('routes judge to OpenAI when both keys exist, falls back to Anthropic, and throws when neither exists', async () => {
    const run = vi.fn(async (req: { provider: string }) => {
      if (req.provider === 'openai')
        return Response.json(answer('software', 0.95))
      return Response.json({
        content: [{
          type: 'text',
          text: JSON.stringify({
            choice: 'skill-pack',
            probabilities: {
              'skill-pack': 0.94,
              'software': 0.03,
              'directory': 0.01,
              'mirror': 0.01,
              'uncertain': 0.01,
            },
          }),
        }],
      })
    })
    const ai = { gateway: () => ({ run }) }

    const openAiRuntime = createRepositoryPurposeJudge({ ai, openAiApiKey: 'sk-openai', anthropicApiKey: 'sk-ant' })
    expect(openAiRuntime.modelId).toBe(REPOSITORY_PURPOSE_MODEL)
    expect(await classifyRepositoryPurpose(evidence, openAiRuntime.judge))
      .toMatchObject({ _tag: 'classified', purpose: 'software', model: 'gpt-6-luna' })
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ provider: 'openai', endpoint: 'decisions' }))

    const claudeRuntime = createRepositoryPurposeJudge({ ai, openAiApiKey: '', anthropicApiKey: 'sk-ant' })
    expect(claudeRuntime.modelId).toBe(REPOSITORY_PURPOSE_FALLBACK_MODEL)
    expect(await classifyRepositoryPurpose(evidence, claudeRuntime.judge))
      .toMatchObject({ _tag: 'classified', purpose: 'skill-pack', model: 'claude-haiku-5-5' })
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({
      provider: 'anthropic',
      endpoint: 'v1/messages',
      query: expect.objectContaining({
        thinking: { type: 'disabled' },
      }),
    }))

    expect(() => createRepositoryPurposeJudge({ ai })).toThrow('Repository purpose OPENAI_API_KEY and ANTHROPIC_API_KEY are missing.')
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
  const unknownRepository = { hasStoredSkills: false, humanEligible: false, ownerVerified: false }
  const held = { _tag: 'held', reason: 'repository_purpose_review_required' }

  function splitAnswer(probabilities: Record<'skill-pack' | 'software' | 'directory' | 'mirror' | 'uncertain', number>) {
    const [choice] = Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0]!
    return {
      name: 'purpose',
      type: 'choice',
      choice,
      probabilities: Object.entries(probabilities).map(([value, probability]) => ({ value, probability })),
    }
  }

  it.each(['directory', 'mirror', 'uncertain'] as const)('holds new %s repositories without changing human admission', (purpose) => {
    expect(decideRepositoryPurposeAdmission({ answer: answer(purpose).answers[0], ...unknownRepository })).toEqual(held)
  })

  it.each(['software', 'skill-pack'] as const)('lets %s continue through the existing admission rules', (purpose) => {
    expect(decideRepositoryPurposeAdmission({ answer: answer(purpose).answers[0], ...unknownRepository })).toEqual({ _tag: 'continue' })
  })

  it.each([
    { 'skill-pack': 0.33, 'software': 0.62, 'directory': 0.02, 'mirror': 0.01, 'uncertain': 0.02 },
    // 0.7 + 0.1 is 0.7999999999999999 in binary floating point.
    { 'skill-pack': 0.1, 'software': 0.7, 'directory': 0.1, 'mirror': 0.05, 'uncertain': 0.05 },
  ])('continues when software and skill-pack only split the confidence: %o', (probabilities) => {
    expect(decideRepositoryPurposeAdmission({ answer: splitAnswer(probabilities), ...unknownRepository })).toEqual({ _tag: 'continue' })
  })

  it('holds a split answer that leaves real weight on a directory', () => {
    const probabilities = { 'skill-pack': 0.12, 'software': 0.67, 'directory': 0.15, 'mirror': 0.03, 'uncertain': 0.03 }
    expect(decideRepositoryPurposeAdmission({ answer: splitAnswer(probabilities), ...unknownRepository })).toEqual(held)
  })

  it('holds a repository without a model answer', () => {
    expect(decideRepositoryPurposeAdmission({ answer: null, ...unknownRepository })).toEqual(held)
  })

  it.each(['hasStoredSkills', 'humanEligible', 'ownerVerified'] as const)('preserves %s source recovery', (signal) => {
    expect(decideRepositoryPurposeAdmission({ answer: answer('directory').answers[0], ...unknownRepository, [signal]: true }))
      .toEqual({ _tag: 'continue' })
  })
})
