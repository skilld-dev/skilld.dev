import { describe, expect, it, vi } from 'vitest'
import {
  AI_GATEWAY_ID,
  ANTHROPIC_API_VERSION,
  ANTHROPIC_HAIKU_MODEL,
  createAnthropicChatModel,
  createOpenAiDecisionsClient,
  fromAnthropicMessagesResponse,
  OPENAI_DECISION_MODEL,
  toAnthropicMessagesRequest,
} from '../../shared/server/ai-gateway'

describe('toAnthropicMessagesRequest', () => {
  it('maps system prompt, tools, coalesced tool results, and json_schema output_config', () => {
    const payload = toAnthropicMessagesRequest({
      messages: [
        { role: 'system', content: 'Find skills.' },
        { role: 'user', content: 'debug memory leaks' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'c1', type: 'function', function: { name: 'search_skills', arguments: '{"query":"memory leak"}' } },
            { id: 'c2', type: 'function', function: { name: 'search_skills', arguments: '{"query":"heap snapshot"}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'c1', content: '{"items":[]}' },
        { role: 'tool', tool_call_id: 'c2', content: '{"items":[{"ref":"a/b/c"}]}' },
      ],
      tools: [{
        type: 'function',
        function: {
          name: 'search_skills',
          description: 'Search skills',
          parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
        },
      }],
      tool_choice: 'none',
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'task_search_answer',
          strict: true,
          schema: { type: 'object', properties: { refs: { type: 'array', items: { type: 'string' } } }, required: ['refs'] },
        },
      },
      max_completion_tokens: 800,
    }, ANTHROPIC_HAIKU_MODEL)

    expect(payload).toEqual({
      model: 'claude-haiku-5-5',
      max_tokens: 800,
      thinking: { type: 'disabled' },
      system: 'Find skills.',
      messages: [
        { role: 'user', content: 'debug memory leaks' },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'c1', name: 'search_skills', input: { query: 'memory leak' } },
            { type: 'tool_use', id: 'c2', name: 'search_skills', input: { query: 'heap snapshot' } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'c1', content: '{"items":[]}' },
            { type: 'tool_result', tool_use_id: 'c2', content: '{"items":[{"ref":"a/b/c"}]}' },
          ],
        },
      ],
      tools: [{
        name: 'search_skills',
        description: 'Search skills',
        input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      }],
      tool_choice: { type: 'none' },
      output_config: {
        format: {
          type: 'json_schema',
          schema: { type: 'object', properties: { refs: { type: 'array', items: { type: 'string' } } }, required: ['refs'] },
        },
      },
    })
  })
})

describe('fromAnthropicMessagesResponse', () => {
  it('translates tool_use blocks and cached token usage into Chat Completions shape', () => {
    const mapped = fromAnthropicMessagesResponse({
      content: [
        { type: 'tool_use', id: 'tu_1', name: 'search_skills', input: { query: 'nuxt seo' } },
      ],
      usage: {
        input_tokens: 450,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 50,
        output_tokens: 40,
      },
    })

    expect(mapped).toEqual({
      choices: [{
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'tu_1', type: 'function', function: { name: 'search_skills', arguments: '{"query":"nuxt seo"}' } }],
        },
      }],
      usage: {
        prompt_tokens: 600,
        prompt_tokens_details: { cached_tokens: 100 },
        completion_tokens: 40,
      },
    })
  })

  it('translates text JSON answers cleanly', () => {
    const mapped = fromAnthropicMessagesResponse({
      content: [{ type: 'text', text: '{"refs":["a/b/c"]}' }],
      usage: { input_tokens: 200, output_tokens: 20 },
    })

    expect(mapped).toEqual({
      choices: [{ message: { role: 'assistant', content: '{"refs":["a/b/c"]}' } }],
      usage: { prompt_tokens: 200, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens: 20 },
    })
  })
})

describe('gateway transport', () => {
  it.each([
    ['openai', 'gateway'],
    ['openai', 'direct'],
    ['anthropic', 'gateway'],
    ['anthropic', 'direct'],
  ] as const)('omits credential-bearing response bodies for %s over %s', async (provider, transport) => {
    const apiKey = 'fixture-credential'
    const response = Response.json({
      error: {
        message: `Authentication failed for ${apiKey}`,
        headers: { 'authorization': `Bearer ${apiKey}`, 'x-api-key': apiKey },
        credential: 'opaque-provider-credential',
      },
    }, { status: 401 })
    const deps = transport === 'gateway'
      ? { ai: { gateway: () => ({ run: async () => response }) } }
      : { fetch: async () => response }

    const result = provider === 'openai'
      ? createOpenAiDecisionsClient({ ...deps, apiKey })({
          model: OPENAI_DECISION_MODEL,
          input: '{}',
          questions: [],
        })
      : createAnthropicChatModel({ ...deps, apiKey })({
          messages: [{ role: 'user', content: 'hi' }],
          max_completion_tokens: 100,
        })

    await expect(result).rejects.toEqual(new Error(`401: ${provider} gateway request failed`))
  })

  it('routes Anthropic calls through the default Cloudflare AI Gateway binding with BYOK headers', async () => {
    const run = vi.fn(async () => Response.json({
      content: [{ type: 'text', text: '{"readings":[]}' }],
      usage: { input_tokens: 100, output_tokens: 10 },
    }))
    const gateway = vi.fn(() => ({ run }))
    const model = createAnthropicChatModel({ ai: { gateway }, apiKey: 'sk-ant-test' })

    const reply = await model({
      messages: [{ role: 'user', content: 'hi' }],
      max_completion_tokens: 100,
    })

    expect(gateway).toHaveBeenCalledWith(AI_GATEWAY_ID)
    expect(run).toHaveBeenCalledWith({
      provider: 'anthropic',
      endpoint: 'v1/messages',
      headers: {
        'x-api-key': 'sk-ant-test',
        'anthropic-version': ANTHROPIC_API_VERSION,
        'content-type': 'application/json',
      },
      query: {
        model: ANTHROPIC_HAIKU_MODEL,
        max_tokens: 100,
        thinking: { type: 'disabled' },
        messages: [{ role: 'user', content: 'hi' }],
      },
    })
    expect(reply).toMatchObject({ choices: [{ message: { content: '{"readings":[]}' } }] })
  })

  it('routes OpenAI Decisions API calls through the default Cloudflare AI Gateway binding', async () => {
    const run = vi.fn(async () => Response.json({ model: OPENAI_DECISION_MODEL, answers: [] }))
    const gateway = vi.fn(() => ({ run }))
    const decide = createOpenAiDecisionsClient({ ai: { gateway }, apiKey: 'sk-openai-test' })

    const request = {
      model: OPENAI_DECISION_MODEL,
      input: '{}',
      questions: [{ name: 'purpose', type: 'choice' as const, instructions: 'Pick one', choices: [{ value: 'a', description: 'A' }] }],
    }
    const result = await decide(request)

    expect(gateway).toHaveBeenCalledWith(AI_GATEWAY_ID)
    expect(run).toHaveBeenCalledWith({
      provider: 'openai',
      endpoint: 'decisions',
      headers: {
        'authorization': 'Bearer sk-openai-test',
        'content-type': 'application/json',
      },
      query: request,
    })
    expect(result).toEqual({ model: OPENAI_DECISION_MODEL, answers: [] })
  })

  it('falls back to direct HTTPS fetch when no AI binding is present and surfaces HTTP status on errors', async () => {
    const fetchMock = vi.fn(async () => new Response('rate limited', { status: 429 }))
    const decide = createOpenAiDecisionsClient({ ai: null, apiKey: 'sk-openai-test', fetch: fetchMock as unknown as typeof fetch })

    await expect(decide({
      model: OPENAI_DECISION_MODEL,
      input: '{}',
      questions: [],
    })).rejects.toEqual(new Error('429: openai gateway request failed'))
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.openai.com/v1/decisions',
      expect.objectContaining({ method: 'POST' }),
    )
  })
})
