import fs from 'node:fs'
import path from 'node:path'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('channel_teams')

/**
 * Test-only, network-free Bot Connector. When enabled, `sendActivity` records each outbound activity to
 * a jsonl file under `QUEUE_BASE_DIR` (the worker, drain child and Playwright spec share that dir, see
 * push `fake-provider-recorder.ts`) and answers with a synthetic `Response` that runs through the real
 * status mapping. Conversation-id sentinels drive the error branches:
 *   - contains `fake-blocked`       → 403 `MessageWritesBlocked`
 *   - contains `fake-throttle-once` → 429 (`Retry-After: 1`) on the first attempt, then 200
 *
 * Gated like push `OM_PUSH_FAKE_PROVIDERS`: the flag alone, in any NODE_ENV (the integration runner boots
 * the app as production), with a one-time warning and a `degraded` health status. The flag only fakes
 * OUTBOUND sends; inbound trust changes only with `OM_CHANNEL_TEAMS_TEST_JWKS_PATH` (see jwt-verify).
 */
export const TEAMS_FAKE_CONNECTOR_ENV = 'OM_CHANNEL_TEAMS_FAKE_CONNECTOR'

const LOG_FILE_NAME = 'teams-fake-activities.jsonl'

export type FakeTeamsActivityEntry = {
  serviceUrl: string
  conversationId: string
  activity: Record<string, unknown>
  status: number
  at: string
}

let warnedActive = false

function resolveQueueBaseDir(): string {
  const explicit = process.env.QUEUE_BASE_DIR?.trim()
  if (explicit) return explicit
  return path.resolve(process.env.OM_TEST_APP_ROOT?.trim() || process.cwd(), '.mercato/queue')
}

export function isTeamsFakeConnectorEnabled(): boolean {
  if (parseBooleanToken(process.env[TEAMS_FAKE_CONNECTOR_ENV]) !== true) return false
  if (!warnedActive) {
    warnedActive = true
    logger.warn(
      `Teams connector is running in FAKE mode (${TEAMS_FAKE_CONNECTOR_ENV} is set): activities are recorded, NOT delivered. This must never be set in production.`,
      { env: TEAMS_FAKE_CONNECTOR_ENV },
    )
  }
  return true
}

export function resolveFakeTeamsLogPath(): string {
  return path.join(resolveQueueBaseDir(), LOG_FILE_NAME)
}

function parseEntry(line: string): FakeTeamsActivityEntry | null {
  try {
    return JSON.parse(line) as FakeTeamsActivityEntry
  } catch {
    return null
  }
}

export function readFakeTeamsLog(): FakeTeamsActivityEntry[] {
  const filePath = resolveFakeTeamsLogPath()
  if (!fs.existsSync(filePath)) return []
  return fs
    .readFileSync(filePath, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map(parseEntry)
    .filter((entry): entry is FakeTeamsActivityEntry => entry !== null)
}

export function findFakeTeamsActivities(conversationId: string, sinceIso?: string): FakeTeamsActivityEntry[] {
  return readFakeTeamsLog().filter(
    (entry) => entry.conversationId === conversationId && (!sinceIso || entry.at >= sinceIso),
  )
}

export function clearFakeTeamsLog(): void {
  const filePath = resolveFakeTeamsLogPath()
  if (fs.existsSync(filePath)) fs.rmSync(filePath)
}

function fakeOutcome(conversationId: string): { status: number; body: Record<string, unknown>; headers?: Record<string, string> } {
  if (conversationId.includes('fake-blocked')) {
    return { status: 403, body: { error: { code: 'MessageWritesBlocked', message: 'Fake: user blocked the bot' } } }
  }
  if (conversationId.includes('fake-throttle-once') && findFakeTeamsActivities(conversationId).length === 0) {
    return { status: 429, body: { error: { code: 'TooManyRequests', message: 'Fake throttle' } }, headers: { 'Retry-After': '1' } }
  }
  return { status: 200, body: { id: `fake-activity-${Date.now().toString(36)}` } }
}

/** Records the activity and returns the synthetic Connector response. Never called outside fake mode. */
export function fakeConnectorSend(serviceUrl: string, conversationId: string, activity: Record<string, unknown>): Response {
  if (!isTeamsFakeConnectorEnabled()) {
    throw new Error('[internal] Teams fake connector used while disabled')
  }
  const outcome = fakeOutcome(conversationId)
  const entry: FakeTeamsActivityEntry = { serviceUrl, conversationId, activity, status: outcome.status, at: new Date().toISOString() }
  const filePath = resolveFakeTeamsLogPath()
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf8')
  return new Response(JSON.stringify(outcome.body), {
    status: outcome.status,
    headers: { 'Content-Type': 'application/json', ...(outcome.headers ?? {}) },
  })
}

export function resetFakeConnectorWarningsForTests(): void {
  warnedActive = false
}
