import type { CrudFormSectionCapabilityProviderFact } from '../../modules/form-section-facts'
import type { AwilixContainer } from 'awilix'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'

export interface CommandInterceptor {
  /** Unique interceptor ID (e.g., 'example.log-customer-saves', 'compliance.block-inactive-edits') */
  id: string

  crudFormSectionCapabilities?: readonly CrudFormSectionCapabilityProviderFact[]

  /** Target command ID pattern. Supports exact, module wildcard (customers.*), global wildcard (*) */
  targetCommand: string

  /** Execution priority (lower = earlier). Default: 50 */
  priority?: number

  /** ACL feature gating — interceptor only runs if user has these features */
  features?: string[]

  /** Hook before command execute(). Can block or modify input. */
  beforeExecute?(
    input: unknown,
    context: CommandInterceptorContext,
  ): Promise<CommandInterceptorBeforeResult | void>

  /** Hook after command execute(). Can augment result or trigger side-effects. */
  afterExecute?(
    input: unknown,
    result: unknown,
    context: CommandInterceptorContext,
  ): Promise<CommandInterceptorAfterResult | void>

  /** Hook before command undo(). Can block undo. */
  beforeUndo?(
    undoContext: CommandInterceptorUndoContext,
    context: CommandInterceptorContext,
  ): Promise<CommandInterceptorBeforeResult | void>

  /** Hook after command undo(). Trigger cleanup or side-effects. */
  afterUndo?(
    undoContext: CommandInterceptorUndoContext,
    context: CommandInterceptorContext,
  ): Promise<void>
}

export interface CommandInterceptorContext {
  /** The resolved command ID being executed */
  commandId: string
  /** Current user auth context */
  auth: AuthContext | null
  /** Selected organization ID */
  selectedOrganizationId: string | null
  organizationScope?: OrganizationScope | null
  /** DI container (read-only usage recommended) */
  container: AwilixContainer
  /** Original request, when the command was called through HTTP. */
  request?: Request | null
  /** Metadata passthrough from beforeExecute to afterExecute (or beforeUndo to afterUndo) */
  metadata?: Record<string, unknown>
}

export interface CommandInterceptorUndoContext {
  /** The original input used when the command was executed */
  input: unknown
  /** The action log entry being undone */
  logEntry: unknown
  /** The undo token */
  undoToken: string
}

export interface CommandInterceptorBeforeResult {
  /** If false, blocks the command. Default: true */
  ok?: boolean
  /** Error message when blocking */
  message?: string
  /**
   * HTTP status code when blocking. Omit to keep the historical behaviour, where a rejection
   * without a status surfaces as a generic 500 — set it (e.g. 422) to have the CRUD transport
   * layer answer with a deliberate business-rejection status instead.
   */
  status?: number
  /** Error body when blocking (overrides message). Only used together with `status`. */
  body?: Record<string, unknown>
  /** Modified input — shallow-merged into command input if ok:true */
  modifiedInput?: Record<string, unknown>
  /**
   * Top-level input keys to delete from the command input when ok:true. Keys are collected
   * across every matching interceptor and removed after all `modifiedInput` merges, so a later
   * interceptor's `modifiedInput` cannot re-add a key another interceptor removed.
   */
  removeInputKeys?: string[]
  /**
   * Metadata passed to the corresponding after hook.
   *
   * Reserved key — `logContext`: a record here (e.g. `{ logContext: { ip: '...' } }`) is
   * shallow-merged into the persisted `ActionLog.context_json`. Every other key stays
   * private to the after hook. Contributed keys take precedence over
   * `options.metadata.context` but yield to `buildLog().context` on conflicts; when two
   * interceptors contribute the same key, the higher `priority` (later-running) one wins.
   */
  metadata?: Record<string, unknown>
}

export interface CommandInterceptorAfterResult {
  /** Modified result — shallow-merged into command result */
  modifiedResult?: Record<string, unknown>
  /** Metadata (for logging/debugging — not passed further) */
  metadata?: Record<string, unknown>
}
