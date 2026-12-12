import type { FileHandle } from 'node:fs/promises'
import { Buffer } from 'node:buffer'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute } from 'node:path'

export const MAIN_RUN_LIMIT = 20
export const MAX_WORKFLOW_VERDICTS = 100
const MAX_SNAPSHOT_BYTES = 64 * 1024
const MAX_SNAPSHOT_AGE_MS = 15 * 60_000
const MAX_FUTURE_SKEW_MS = 60_000
const REPOSITORY = 'skilld-dev/skilld.dev'
const SHA_RE = /^[a-f\d]{40}$/i
const VALID_STATUSES = new Set(['queued', 'in_progress', 'completed', 'waiting', 'requested', 'pending'])
const VALID_CONCLUSIONS = new Set([
  'action_required',
  'cancelled',
  'failure',
  'neutral',
  'skipped',
  'stale',
  'startup_failure',
  'success',
  'timed_out',
])

export interface SnapshotWorkflowRun {
  databaseId: number
  workflowName: string
  displayTitle: string
  headBranch: string | null
  headSha: string
  status: string
  conclusion: string | null
  createdAt: string
  updatedAt: string
  url: string
}

export interface SnapshotWorkflowVerdict {
  workflowId: number
  name: string
  path: string
  latest: SnapshotWorkflowRun | null
  latestNonSkipped: SnapshotWorkflowRun | null
}

export type SnapshotLatestByWorkflow
  = | { _tag: 'Missing' }
    | { _tag: 'Available', entries: SnapshotWorkflowVerdict[], truncated: boolean }
    | { _tag: 'Unavailable', reason: string }

export type CheckinGitHubSnapshot
  = | { _tag: 'Missing' }
    | {
      _tag: 'Available'
      runs: SnapshotWorkflowRun[]
      truncated: boolean
      observedAt: string
      branchHeadSha: string | null
      latestByWorkflow: SnapshotLatestByWorkflow
    }
    | { _tag: 'Unavailable', reason: string }

function unavailable(reason = 'The Pulld GitHub workflow runs snapshot is invalid, stale, or for another repository.'): CheckinGitHubSnapshot {
  return { _tag: 'Unavailable', reason }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isTimestamp = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value))
const isPositiveSafeInt = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const isBoundedString = (value: unknown, maxLength: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= maxLength
const isValidConclusion = (value: unknown): value is string | null => value === null || (typeof value === 'string' && VALID_CONCLUSIONS.has(value))

function parseVerdictRunEntry(entry: unknown): SnapshotWorkflowRun | null {
  if (
    !isRecord(entry)
    || !isPositiveSafeInt(entry.id)
    || !isBoundedString(entry.name, 500)
    || !(entry.head_branch === null || isBoundedString(entry.head_branch, 500))
    || typeof entry.head_sha !== 'string'
    || !SHA_RE.test(entry.head_sha)
    || !(entry.event === undefined || isBoundedString(entry.event, 100))
    || typeof entry.status !== 'string'
    || !VALID_STATUSES.has(entry.status)
    || !isValidConclusion(entry.conclusion)
    || !isTimestamp(entry.created_at)
    || !isTimestamp(entry.updated_at)
    || entry.html_url !== `https://github.com/${REPOSITORY}/actions/runs/${entry.id}`
  ) {
    return null
  }

  return {
    databaseId: entry.id,
    workflowName: entry.name,
    displayTitle: '',
    headBranch: entry.head_branch,
    headSha: entry.head_sha,
    status: entry.status,
    conclusion: entry.conclusion,
    createdAt: entry.created_at,
    updatedAt: entry.updated_at,
    url: entry.html_url,
  }
}

function parseLatestByWorkflow(raw: unknown): SnapshotLatestByWorkflow | null {
  if (raw === undefined)
    return { _tag: 'Missing' }
  if (!isRecord(raw))
    return null
  if (raw._tag === 'Unavailable') {
    if (typeof raw.reason !== 'string' || raw.reason.length > 500)
      return null
    const reason = raw.reason.trim() || 'The Pulld controller could not read multi-branch workflow verdicts.'
    return { _tag: 'Unavailable', reason }
  }
  if (
    raw._tag !== 'Available'
    || !Array.isArray(raw.entries)
    || raw.entries.length > MAX_WORKFLOW_VERDICTS
    || typeof raw.truncated !== 'boolean'
  ) {
    return null
  }

  const entries: SnapshotWorkflowVerdict[] = []
  const seenWorkflowIds = new Set<number>()
  const seenPaths = new Set<string>()
  for (const entry of raw.entries) {
    if (
      !isRecord(entry)
      || !isPositiveSafeInt(entry.workflowId)
      || seenWorkflowIds.has(entry.workflowId)
      || !isBoundedString(entry.name, 500)
      || !isBoundedString(entry.path, 500)
      || seenPaths.has(entry.path)
    ) {
      return null
    }

    const latest = entry.latest === null ? null : parseVerdictRunEntry(entry.latest)
    if (entry.latest !== null && !latest)
      return null

    const latestNonSkipped = entry.latestNonSkipped === null ? null : parseVerdictRunEntry(entry.latestNonSkipped)
    if (entry.latestNonSkipped !== null && !latestNonSkipped)
      return null

    seenWorkflowIds.add(entry.workflowId)
    seenPaths.add(entry.path)
    entries.push({
      workflowId: entry.workflowId,
      name: entry.name,
      path: entry.path,
      latest,
      latestNonSkipped,
    })
  }

  return {
    _tag: 'Available',
    entries,
    truncated: raw.truncated,
  }
}

async function readBoundedFile(file: FileHandle, maxBytes: number): Promise<Buffer | null> {
  const chunks: Buffer[] = []
  let total = 0
  const chunk = Buffer.allocUnsafe(8192)
  while (true) {
    const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, maxBytes - total + 1), null)
    if (bytesRead === 0)
      break
    total += bytesRead
    if (total > maxBytes)
      return null
    chunks.push(Buffer.from(chunk.subarray(0, bytesRead)))
  }
  return Buffer.concat(chunks, total)
}

/**
 * Validate the read-only main-branch workflow runs snapshot written by Pulld.
 * When `PULLD_GITHUB_RUNS_SNAPSHOT_PATH` is set, any missing, unsafe, stale, or
 * malformed snapshot fails closed and never falls back to `gh`.
 */
export async function readCheckinGitHubSnapshot(
  now: Date,
  env: Record<string, string | undefined> = {},
): Promise<CheckinGitHubSnapshot> {
  const rawPath = env.PULLD_GITHUB_RUNS_SNAPSHOT_PATH
  if (rawPath === undefined)
    return { _tag: 'Missing' }

  const explicitPath = typeof rawPath === 'string' ? rawPath.trim() : ''
  if (!explicitPath || !isAbsolute(explicitPath))
    return unavailable()

  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  let file: FileHandle
  try {
    file = await open(explicitPath, flags)
  }
  catch {
    return unavailable()
  }

  try {
    const metadata = await file.stat()
    if (!metadata.isFile() || metadata.size > MAX_SNAPSHOT_BYTES)
      return unavailable()

    const buffer = await readBoundedFile(file, MAX_SNAPSHOT_BYTES)
    if (!buffer)
      return unavailable()

    let body: unknown
    try {
      body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer))
    }
    catch {
      return unavailable()
    }

    if (
      !isRecord(body)
      || body.schemaVersion !== 1
      || body.repository !== REPOSITORY
      || body.branch !== 'main'
      || !isTimestamp(body.observedAt)
      || !isRecord(body.workflowRuns)
    ) {
      return unavailable()
    }

    const age = now.getTime() - Date.parse(body.observedAt)
    if (age > MAX_SNAPSHOT_AGE_MS || age < -MAX_FUTURE_SKEW_MS)
      return unavailable()

    let branchHeadSha: string | null = null
    if (body.branchHeadSha !== undefined) {
      if (typeof body.branchHeadSha !== 'string' || !SHA_RE.test(body.branchHeadSha))
        return unavailable()
      branchHeadSha = body.branchHeadSha
    }

    const section = body.workflowRuns
    if (section._tag === 'Unavailable')
      return unavailable('The Pulld controller could not read GitHub workflow runs.')

    if (
      section._tag !== 'Available'
      || !Array.isArray(section.entries)
      || section.entries.length > MAIN_RUN_LIMIT
      || typeof section.truncated !== 'boolean'
    ) {
      return unavailable()
    }

    const runs: SnapshotWorkflowRun[] = []
    const seenIds = new Set<number>()
    for (const entry of section.entries) {
      if (
        !isRecord(entry)
        || !isPositiveSafeInt(entry.id)
        || seenIds.has(entry.id)
        || !isBoundedString(entry.name, 500)
        || entry.head_branch !== 'main'
        || typeof entry.head_sha !== 'string'
        || !SHA_RE.test(entry.head_sha)
        || typeof entry.status !== 'string'
        || !VALID_STATUSES.has(entry.status)
        || !isValidConclusion(entry.conclusion)
        || !isTimestamp(entry.created_at)
        || !isTimestamp(entry.updated_at)
        || entry.html_url !== `https://github.com/${REPOSITORY}/actions/runs/${entry.id}`
      ) {
        return unavailable()
      }

      seenIds.add(entry.id)
      runs.push({
        databaseId: entry.id,
        workflowName: entry.name,
        displayTitle: '',
        headBranch: entry.head_branch,
        headSha: entry.head_sha,
        status: entry.status,
        conclusion: entry.conclusion,
        createdAt: entry.created_at,
        updatedAt: entry.updated_at,
        url: entry.html_url,
      })
    }

    for (let index = 1; index < runs.length; index++) {
      const prev = runs[index - 1]!
      const curr = runs[index]!
      const prevTime = Date.parse(prev.createdAt)
      const currTime = Date.parse(curr.createdAt)
      if (currTime > prevTime || (currTime === prevTime && curr.databaseId >= prev.databaseId))
        return unavailable()
    }

    const latestByWorkflow = parseLatestByWorkflow(body.latestByWorkflow)
    if (!latestByWorkflow)
      return unavailable()

    return {
      _tag: 'Available',
      runs,
      truncated: section.truncated,
      observedAt: body.observedAt,
      branchHeadSha,
      latestByWorkflow,
    }
  }
  finally {
    await file.close()
  }
}
