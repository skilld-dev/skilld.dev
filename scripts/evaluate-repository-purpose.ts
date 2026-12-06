import { readFileSync, writeFileSync } from 'node:fs'
import process from 'node:process'
import { getPlatformProxy } from 'wrangler'
import { z } from 'zod'
import { classifyRepositoryPurpose, createRepositoryPurposeJudge, repositoryPurposeEvidenceSchema } from '../layers/registry/server/utils/repository-purpose'

const [input, output] = process.argv.slice(2)
if (!input || !output)
  throw new Error('Pass input and output paths.')
const cases = z.array(z.object({
  name: z.string(),
  expected: z.enum(['skill-pack', 'software', 'directory', 'mirror', 'uncertain']),
  evidence: repositoryPurposeEvidenceSchema,
})).parse(JSON.parse(readFileSync(input, 'utf8')))
const binding = process.argv.includes('--binding')
  ? await getPlatformProxy<Cloudflare.Env>({ configPath: 'wrangler.jsonc', persist: false, envFiles: [], remoteBindings: true })
  : null
const runtime = createRepositoryPurposeJudge({
  ai: binding?.env.AI,
  openAiApiKey: process.env.OPENAI_API_KEY || binding?.env.OPENAI_API_KEY,
  anthropicApiKey: process.env.ANTHROPIC_API_KEY || binding?.env.ANTHROPIC_API_KEY,
})
const results = []
try {
  for (const entry of cases) {
    const startedAt = Date.now()
    const result = await classifyRepositoryPurpose(entry.evidence, runtime.judge)
    const passed = result._tag === 'classified' && result.purpose === entry.expected
    results.push({ name: entry.name, expected: entry.expected, passed, durationMs: Date.now() - startedAt, result })
    writeFileSync(output, JSON.stringify(results, null, 2))
    console.log(JSON.stringify({ name: entry.name, passed, actual: result._tag === 'classified' ? result.purpose : result.reason }))
  }
}
finally {
  await binding?.dispose()
}
if (results.some(result => !result.passed))
  process.exitCode = 1
