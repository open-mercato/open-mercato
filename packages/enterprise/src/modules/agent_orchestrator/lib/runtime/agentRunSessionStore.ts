import type { AwilixContainer } from 'awilix'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { AgentRunSession } from '../../data/entities'
import { withRuntimeAuditWrite } from '../identity/agentWriteScope'

/**
 * Default lifetime of a run correlation row. Matches the per-run session token
 * TTL: once the token is dead no MCP call can reach the row, so keeping it longer
 * only leaves an orphan behind a runner that crashed before `dispose`.
 */
export const AGENT_RUN_SESSION_TTL_MS = 120 * 60_000

type OpenAgentRunSessionInput = {
  sessionToken: string
  agentId: string
  runId?: string | null
  tenantId: string
  organizationId: string
  /** Lifetime of the row; defaults to {@link AGENT_RUN_SESSION_TTL_MS}. */
  ttlMs?: number
}

function resolveSessionTtlMs(ttlMs: number | undefined): number {
  return typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : AGENT_RUN_SESSION_TTL_MS
}

function liveSessionWhere(sessionToken: string, now: Date): FilterQuery<AgentRunSession> {
  return { sessionToken, $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] }
}

/**
 * `agent_run_sessions.outcome` is an encrypted JSONB column. When decryption
 * hands back a JSON-encoded string (e.g. `decryptFields` does not auto-parse
 * strings to protect text columns), decode it back into its structured value.
 */
function parseDecryptedOutcome(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw
  const trimmed = raw.trim()
  if (!trimmed) return raw
  try {
    return JSON.parse(trimmed)
  } catch {
    return raw
  }
}

/**
 * Cross-process correlation store for OpenCode file-agent runs. The runner and
 * the MCP tools (`submit_outcome` / `load_skill` / `run_skill_script`) run in
 * SEPARATE processes (the app/worker vs. `mcp:serve-http`), so the active-agent +
 * captured-outcome handoff must be a SHARED store, not an in-process Map. Keyed
 * by the per-run session token (the runner mints it; the MCP server exposes it as
 * `ctx.sessionId` — never trusted from the model).
 */
export interface AgentRunSessionStore {
  /**
   * Register an active run before the message is sent. The row expires after
   * `ttlMs`; expired rows in the same tenant/organization are swept here.
   */
  open(input: OpenAgentRunSessionInput): Promise<void>
  /** The active agent id for a session token, or null when unknown/expired. */
  resolveActiveAgentId(sessionToken: string): Promise<string | null>
  /**
   * The active run id for a session token. Needed because `getCurrentRunId()`
   * reads an AsyncLocalStorage the in-process runner sets, which is empty in the
   * `mcp:serve-http` process — the primary path for file agents. Without this the
   * per-run call budget silently never applies there.
   */
  resolveActiveRunId(sessionToken: string): Promise<string | null>
  /**
   * Store the validated outcome. Single-shot: `not_found` when no run exists for
   * the token, `already_completed` when an outcome was already captured (never
   * overwritten), `completed` when this call performed the completion.
   */
  completeOutcome(
    sessionToken: string,
    outcome: unknown,
  ): Promise<'completed' | 'not_found' | 'already_completed'>
  /** Read the captured outcome — `{ done: true, outcome }` only once completed. */
  readOutcome(sessionToken: string): Promise<{ done: boolean; outcome?: unknown }>
  /** Remove the run row (the runner calls this in a finally). */
  dispose(sessionToken: string): Promise<void>
}

/**
 * DB-backed store (production). Every method forks a fresh `EntityManager` so the
 * long-lived poll loop never reads a stale identity map and so the two processes
 * observe each other's committed writes.
 */
export class DbAgentRunSessionStore implements AgentRunSessionStore {
  private readonly container: AwilixContainer
  private readonly now: () => Date

  constructor(container: AwilixContainer, options: { now?: () => Date } = {}) {
    this.container = container
    this.now = options.now ?? (() => new Date())
  }

  private em(): EntityManager {
    return (this.container.resolve('em') as EntityManager).fork()
  }

  async open(input: OpenAgentRunSessionInput): Promise<void> {
    const em = this.em()
    const now = this.now()
    await em.nativeDelete(AgentRunSession, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      expiresAt: { $lte: now },
    })
    const row = em.create(AgentRunSession, {
      sessionToken: input.sessionToken,
      agentId: input.agentId,
      runId: input.runId ?? null,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      status: 'pending',
      outcome: null,
      expiresAt: new Date(now.getTime() + resolveSessionTtlMs(input.ttlMs)),
    })
    em.persist(row)
    await withRuntimeAuditWrite(() => em.flush())
  }

  async resolveActiveAgentId(sessionToken: string): Promise<string | null> {
    const em = this.em()
    const row = await em.findOne(AgentRunSession, liveSessionWhere(sessionToken, this.now()), { fields: ['id', 'agentId'] })
    return row?.agentId ?? null
  }

  async resolveActiveRunId(sessionToken: string): Promise<string | null> {
    const em = this.em()
    const row = await em.findOne(AgentRunSession, liveSessionWhere(sessionToken, this.now()), { fields: ['id', 'runId'] })
    return row?.runId ?? null
  }

  async completeOutcome(
    sessionToken: string,
    outcome: unknown,
  ): Promise<'completed' | 'not_found' | 'already_completed'> {
    const em = this.em()
    const row = await findOneWithDecryption(em, AgentRunSession, liveSessionWhere(sessionToken, this.now()))
    if (!row) return 'not_found'
    if (row.status === 'completed') return 'already_completed'
    row.status = 'completed'
    row.outcome = outcome
    await withRuntimeAuditWrite(() => em.flush())
    return 'completed'
  }

  async readOutcome(sessionToken: string): Promise<{ done: boolean; outcome?: unknown }> {
    const em = this.em()
    const row = await findOneWithDecryption(em, AgentRunSession, liveSessionWhere(sessionToken, this.now()))
    if (!row || row.status !== 'completed') return { done: false }
    return { done: true, outcome: parseDecryptedOutcome(row.outcome) }
  }

  async dispose(sessionToken: string): Promise<void> {
    const em = this.em()
    await em.nativeDelete(AgentRunSession, { sessionToken })
  }
}

/** In-memory store for unit tests (single process). Mirrors the DB semantics. */
export class InMemoryAgentRunSessionStore implements AgentRunSessionStore {
  private readonly rows = new Map<
    string,
    {
      agentId: string
      runId: string | null
      tenantId: string
      organizationId: string
      outcome?: unknown
      status: 'pending' | 'completed'
      expiresAt: number
    }
  >()
  private readonly now: () => Date

  constructor(options: { now?: () => Date } = {}) {
    this.now = options.now ?? (() => new Date())
  }

  private live(sessionToken: string) {
    const row = this.rows.get(sessionToken)
    return row && row.expiresAt > this.now().getTime() ? row : undefined
  }

  get size(): number {
    return this.rows.size
  }

  async open(input: OpenAgentRunSessionInput): Promise<void> {
    const now = this.now().getTime()
    for (const [token, row] of this.rows) {
      if (row.tenantId === input.tenantId && row.organizationId === input.organizationId && row.expiresAt <= now) {
        this.rows.delete(token)
      }
    }
    this.rows.set(input.sessionToken, {
      agentId: input.agentId,
      runId: input.runId ?? null,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      status: 'pending',
      expiresAt: now + resolveSessionTtlMs(input.ttlMs),
    })
  }

  async resolveActiveAgentId(sessionToken: string): Promise<string | null> {
    return this.live(sessionToken)?.agentId ?? null
  }

  async resolveActiveRunId(sessionToken: string): Promise<string | null> {
    return this.live(sessionToken)?.runId ?? null
  }

  async completeOutcome(
    sessionToken: string,
    outcome: unknown,
  ): Promise<'completed' | 'not_found' | 'already_completed'> {
    const row = this.live(sessionToken)
    if (!row) return 'not_found'
    if (row.status === 'completed') return 'already_completed'
    row.status = 'completed'
    row.outcome = outcome
    return 'completed'
  }

  async readOutcome(sessionToken: string): Promise<{ done: boolean; outcome?: unknown }> {
    const row = this.live(sessionToken)
    if (!row || row.status !== 'completed') return { done: false }
    return { done: true, outcome: row.outcome }
  }

  async dispose(sessionToken: string): Promise<void> {
    this.rows.delete(sessionToken)
  }
}
