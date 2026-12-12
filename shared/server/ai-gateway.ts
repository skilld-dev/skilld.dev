/**
 * Cloudflare AI Gateway client for third-party inference.
 *
 * Calls route through `env.AI.gateway('default').run(...)` when the Workers AI
 * binding is present, authenticating automatically to the authenticated
 * gateway while billing the provider's own API key (BYOK) instead of
 * Cloudflare Unified Billing credits. Without a Workers AI binding (such as
 * standalone scripts), requests fall back to the provider's HTTPS endpoint.
 */

export const AI_GATEWAY_ID = 'default'
export const ANTHROPIC_API_VERSION = '2023-06-01'
export const ANTHROPIC_HAIKU_MODEL = 'claude-haiku-5-5'
export const OPENAI_DECISION_MODEL = 'gpt-6-luna'

export interface AiGatewayBinding {
  gateway?: (id: string) => {
    run: (data: {
      provider: 'anthropic' | 'openai'
      endpoint: string
      headers: Record<string, string>
      query: unknown
    }) => Promise<Response>
  }
}

export interface GatewayTransportDeps {
  ai?: AiGatewayBinding | null
  fetch?: typeof globalThis.fetch
  gatewayId?: string
}

async function runGatewayJson(
  deps: GatewayTransportDeps,
  request: {
    provider: 'anthropic' | 'openai'
    endpoint: string
    directUrl: string
    headers: Record<string, string>
    body: unknown
  },
): Promise<unknown> {
  const gateway = deps.ai?.gateway?.(deps.gatewayId ?? AI_GATEWAY_ID)
  const response = gateway
    ? await gateway.run({
        provider: request.provider,
        endpoint: request.endpoint,
        headers: request.headers,
        query: request.body,
      })
    : await (deps.fetch ?? globalThis.fetch)(request.directUrl, {
        method: 'POST',
        headers: request.headers,
        body: JSON.stringify(request.body),
      })

  if (!response.ok) {
    // Provider error bodies can echo credentials. Only include safe transport metadata.
    throw new Error(`${response.status}: ${request.provider} gateway request failed`)
  }

  return await response.json()
}

// ---------------------------------------------------------------------------
// OpenAI Decisions API (`POST /v1/decisions`, powered by `gpt-6-luna`)

export interface OpenAiDecisionChoice {
  value: string
  description: string
}

export interface OpenAiDecisionChoiceQuestion {
  name: string
  type: 'choice'
  instructions: string
  choices: OpenAiDecisionChoice[]
}

export interface OpenAiDecisionRequest {
  model: string
  input: string
  questions: OpenAiDecisionChoiceQuestion[]
}

export function createOpenAiDecisionsClient(
  deps: GatewayTransportDeps & { apiKey: string },
): (request: OpenAiDecisionRequest) => Promise<unknown> {
  return request => runGatewayJson(deps, {
    provider: 'openai',
    endpoint: 'decisions',
    directUrl: 'https://api.openai.com/v1/decisions',
    headers: {
      'authorization': `Bearer ${deps.apiKey}`,
      'content-type': 'application/json',
    },
    body: request,
  })
}

// ---------------------------------------------------------------------------
// Anthropic Messages API (`POST /v1/messages`, e.g. `claude-haiku-5-5`)

export interface ChatToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export interface ChatToolCall {
  id: string
  type: 'function'
  function: { name: string, arguments: string }
}

export type ChatMessage
  = | { role: 'system', content: string }
    | { role: 'user', content: string }
    | { role: 'assistant', content: string | null, tool_calls?: ChatToolCall[] }
    | { role: 'tool', tool_call_id: string, content: string }

export interface ChatCompletionsLikeRequest {
  messages: readonly ChatMessage[]
  tools?: readonly ChatToolDefinition[]
  tool_choice?: 'auto' | 'none'
  response_format?: {
    type: 'json_schema'
    json_schema: {
      name: string
      strict?: boolean
      schema: Record<string, unknown>
    }
  }
  max_completion_tokens: number
}

interface AnthropicToolUseBlock {
  type: 'tool_use'
  id: string
  name: string
  input: Record<string, unknown>
}

interface AnthropicToolResultBlock {
  type: 'tool_result'
  tool_use_id: string
  content: string
}

interface AnthropicTextBlock {
  type: 'text'
  text: string
}

type AnthropicContentBlock = AnthropicTextBlock | AnthropicToolUseBlock | AnthropicToolResultBlock

export interface AnthropicMessagesRequest {
  model: string
  max_tokens: number
  thinking: { type: 'disabled' }
  system?: string
  messages: Array<{ role: 'user' | 'assistant', content: string | AnthropicContentBlock[] }>
  tools?: Array<{ name: string, description: string, input_schema: Record<string, unknown> }>
  tool_choice?: { type: 'auto' | 'none' }
  output_config?: {
    format: {
      type: 'json_schema'
      schema: Record<string, unknown>
    }
  }
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed))
      return parsed as Record<string, unknown>
  }
  catch {
    // Unparseable tool arguments fall back to an empty object so history stays valid JSON.
  }
  return {}
}

/** Translate an OpenAI-shaped Chat Completions request into an Anthropic Messages payload. */
export function toAnthropicMessagesRequest(
  request: ChatCompletionsLikeRequest,
  model: string = ANTHROPIC_HAIKU_MODEL,
): AnthropicMessagesRequest {
  const systemParts: string[] = []
  const messages: AnthropicMessagesRequest['messages'] = []

  for (const message of request.messages) {
    if (message.role === 'system') {
      systemParts.push(message.content)
      continue
    }
    if (message.role === 'user') {
      messages.push({ role: 'user', content: message.content })
      continue
    }
    if (message.role === 'assistant') {
      if (message.tool_calls && message.tool_calls.length > 0) {
        const blocks: AnthropicContentBlock[] = []
        if (message.content)
          blocks.push({ type: 'text', text: message.content })
        for (const call of message.tool_calls) {
          blocks.push({
            type: 'tool_use',
            id: call.id,
            name: call.function.name,
            input: parseJsonObject(call.function.arguments),
          })
        }
        messages.push({ role: 'assistant', content: blocks })
      }
      else {
        messages.push({ role: 'assistant', content: message.content ?? '' })
      }
      continue
    }
    // Anthropic requires consecutive tool_result blocks to sit in a single user turn.
    const resultBlock: AnthropicToolResultBlock = {
      type: 'tool_result',
      tool_use_id: message.tool_call_id,
      content: message.content,
    }
    const previous = messages.at(-1)
    if (previous?.role === 'user' && Array.isArray(previous.content) && previous.content.every(block => block.type === 'tool_result')) {
      previous.content.push(resultBlock)
    }
    else {
      messages.push({ role: 'user', content: [resultBlock] })
    }
  }

  const payload: AnthropicMessagesRequest = {
    model,
    max_tokens: request.max_completion_tokens,
    // Claude Haiku 5.5 enables adaptive thinking by default, which can spend a
    // tight max_tokens budget on thinking blocks and emit no text block.
    thinking: { type: 'disabled' },
    messages,
  }
  if (systemParts.length > 0)
    payload.system = systemParts.join('\n\n')
  if (request.tools && request.tools.length > 0) {
    payload.tools = request.tools.map(tool => ({
      name: tool.function.name,
      description: tool.function.description,
      input_schema: tool.function.parameters,
    }))
    if (request.tool_choice)
      payload.tool_choice = { type: request.tool_choice }
  }
  if (request.response_format?.type === 'json_schema') {
    payload.output_config = {
      format: {
        type: 'json_schema',
        schema: request.response_format.json_schema.schema,
      },
    }
  }
  return payload
}

function nonNegativeCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * Translate an Anthropic Messages API reply into the Chat Completions shape
 * expected by `runTaskSearch` and `parseBehaviorReadings`.
 */
export function fromAnthropicMessagesResponse(reply: unknown): unknown {
  if (typeof reply !== 'object' || reply === null)
    return reply
  const raw = reply as {
    content?: unknown
    usage?: {
      input_tokens?: unknown
      cache_read_input_tokens?: unknown
      cache_creation_input_tokens?: unknown
      output_tokens?: unknown
    }
  }
  if (!Array.isArray(raw.content))
    return reply

  const toolCalls: ChatToolCall[] = []
  const textParts: string[] = []
  for (const block of raw.content) {
    if (typeof block !== 'object' || block === null)
      continue
    const entry = block as { type?: unknown, id?: unknown, name?: unknown, input?: unknown, text?: unknown }
    if (entry.type === 'tool_use' && typeof entry.id === 'string' && typeof entry.name === 'string') {
      toolCalls.push({
        id: entry.id,
        type: 'function',
        function: {
          name: entry.name,
          arguments: JSON.stringify(entry.input ?? {}),
        },
      })
    }
    else if (entry.type === 'text' && typeof entry.text === 'string') {
      textParts.push(entry.text)
    }
  }

  const input = nonNegativeCount(raw.usage?.input_tokens)
  const cacheRead = nonNegativeCount(raw.usage?.cache_read_input_tokens)
  const cacheCreation = nonNegativeCount(raw.usage?.cache_creation_input_tokens)
  const output = nonNegativeCount(raw.usage?.output_tokens)

  return {
    choices: [{
      message: {
        role: 'assistant',
        content: textParts.length > 0 ? textParts.join('') : null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      },
    }],
    usage: {
      prompt_tokens: input + cacheRead + cacheCreation,
      prompt_tokens_details: { cached_tokens: cacheRead },
      completion_tokens: output,
    },
  }
}

export function createAnthropicChatModel(
  deps: GatewayTransportDeps & { apiKey: string, model?: string },
): (request: ChatCompletionsLikeRequest) => Promise<unknown> {
  const model = deps.model ?? ANTHROPIC_HAIKU_MODEL
  return async (request) => {
    const raw = await runGatewayJson(deps, {
      provider: 'anthropic',
      endpoint: 'v1/messages',
      directUrl: 'https://api.anthropic.com/v1/messages',
      headers: {
        'x-api-key': deps.apiKey,
        'anthropic-version': ANTHROPIC_API_VERSION,
        'content-type': 'application/json',
      },
      body: toAnthropicMessagesRequest(request, model),
    })
    return fromAnthropicMessagesResponse(raw)
  }
}
