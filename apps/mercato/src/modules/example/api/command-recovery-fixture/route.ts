import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { CommandBus, registerCommand, type CommandHandler, type CommandRuntimeContext, type CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { toRouteErrorResponse } from '@open-mercato/shared/lib/crud/route-error-response'
import { resolveEncryptionWriteHttpError } from '@open-mercato/shared/lib/encryption/encryptionWriteHttpError'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { TenantDataEncryptionError, TenantDataEncryptionErrorCode } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { Todo } from '../../data/entities'
import { exampleTag } from '../openapi'

const COMMAND = 'example.qa_recovery.create'
const NON_UNDOABLE_COMMAND = 'example.qa_recovery.create_non_undoable'
const RESOURCE = 'example.qa_recovery'
const TITLE_PREFIX = 'QA-12999:'
const schema = z.object({
  action: z.enum(['begin', 'read', 'reconcile', 'retry-command', 'retry-mode', 'retry-source', 'cleanup']),
  operationId: z.string().uuid(),
  fault: z.enum(['unavailable', 'wrong-key', 'none']).default('unavailable'),
  undoable: z.boolean().default(true),
  replay: z.boolean().default(false),
}).strict()

type FixtureInput = { id: string; tenantId: string; organizationId: string; fault: 'unavailable' | 'wrong-key' | 'none' }
type FixtureResult = { id: string }

export const metadata = { POST: { requireAuth: true, requireFeatures: ['example.todos.manage'] } }

function response(status: number) {
  return Response.json({ error: '[internal] Native recovery fixture unavailable' }, { status })
}

function registerFixtureCommands() {
  for (const [commandId, undoable] of [[COMMAND, true], [NON_UNDOABLE_COMMAND, false]] as const) {
    const handler: CommandHandler<FixtureInput, FixtureResult> = {
      id: commandId,
      isUndoable: undoable,
      replayAuthorization: { features: ['example.todos.manage'] },
      prepare: () => ({ before: { fixture: 'before' } }),
      async execute(input, ctx) {
        const em = ctx.container.resolve<EntityManager>('em')
        await em.transactional(async (transaction) => {
          const todo = transaction.create(Todo, {
            id: input.id, title: `${TITLE_PREFIX}${input.id}`, tenantId: input.tenantId,
            organizationId: input.organizationId, isDone: false,
            createdAt: new Date(), updatedAt: new Date(),
          })
          await transaction.persist(todo).flush()
        })
        return { id: input.id }
      },
      captureAfter(input, result) {
        if (input.fault === 'unavailable') throw new EncryptionUnavailableError({ retryAfterSeconds: 7 })
        if (input.fault === 'wrong-key') throw new TenantDataEncryptionError(TenantDataEncryptionErrorCode.WRONG_KEY, '[internal] Native recovery key fault')
        return { id: result.id, fixture: 'after' }
      },
      buildLog({ input, result, snapshots }) {
        return {
          resourceKind: RESOURCE, resourceId: result.id, tenantId: input.tenantId,
          organizationId: input.organizationId, snapshotBefore: snapshots.before,
          snapshotAfter: snapshots.after ?? { id: result.id, fixture: 'after' },
          redoInput: input,
        }
      },
      async undo({ input, ctx }) {
        await ctx.container.resolve<EntityManager>('em').nativeDelete(Todo, {
          id: input.id, tenantId: input.tenantId, organizationId: input.organizationId,
          title: `${TITLE_PREFIX}${input.id}`,
        })
      },
    }
    registerCommand(handler)
  }
}

function isFixtureLog(value: unknown): value is CommandUndoLogEntry {
  if (!value || typeof value !== 'object') return false
  const log = value as CommandUndoLogEntry
  return (log.commandId === COMMAND || log.commandId === NON_UNDOABLE_COMMAND) && log.resourceKind === RESOURCE
}

export async function POST(request: Request): Promise<Response> {
  if (!parseBooleanWithDefault(process.env.OM_INTEGRATION_TEST, false)
    || process.env.OM_TEST_MODE !== '1'
    || process.env.OM_ENABLE_TEST_COMMAND_RECOVERY_FIXTURE !== '1') return response(404)
  const auth = await getAuthFromRequest(request)
  if (!auth?.sub || !auth.tenantId) return response(401)
  const parsed = schema.safeParse(await readJsonSafe(request, null))
  if (!parsed.success) return response(422)
  const container = await createRequestContainer()
  const actionLogService = tryResolve<ActionLogService>(container, 'actionLogService')
  if (!actionLogService) return response(404)
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
  if (!scope || scope.selectionRejected || scope.tenantId !== auth.tenantId || !scope.selectedId) return response(403)
  const ctx: CommandRuntimeContext = {
    container, auth, organizationScope: scope, selectedOrganizationId: scope.selectedId,
    organizationIds: scope.filterIds, request,
  }
  const em = container.resolve<EntityManager>('em')
  const { action, operationId, fault, undoable, replay } = parsed.data
  const commandId = undoable ? COMMAND : NON_UNDOABLE_COMMAND
  const bus = container.resolve<CommandBus>('commandBus')
  registerFixtureCommands()
  try {
    if (action === 'begin') {
      let source: CommandUndoLogEntry | undefined
      if (replay) {
        const sourceRow = await actionLogService.log({
          commandId, resourceKind: RESOURCE, resourceId: operationId,
          actorUserId: auth.sub, tenantId: auth.tenantId, organizationId: scope.selectedId,
          executionState: 'undone',
        })
        if (!sourceRow) return response(503)
        source = sourceRow
      }
      const executed = await bus.execute<FixtureInput, FixtureResult>(commandId, {
        operationId, ctx, input: { id: operationId, tenantId: auth.tenantId, organizationId: scope.selectedId, fault },
        metadata: { resourceKind: RESOURCE, resourceId: operationId, snapshotBefore: { fixture: 'before' } },
        ...(source ? { redoLogEntry: source } : {}),
      })
      return Response.json({ id: executed.result.id })
    }
    const record = await bus.lookupOperation(operationId, ctx)
    if (!record || (record.commandId !== COMMAND && record.commandId !== NON_UNDOABLE_COMMAND)) return response(404)
    const todo = await findOneWithDecryption(em, Todo, {
      id: operationId, tenantId: auth.tenantId, organizationId: scope.selectedId, title: `${TITLE_PREFIX}${operationId}`,
    })
    if (!todo) return response(404)
    if (action === 'cleanup') {
      const logIds = new Set([record.logEntryId, record.sourceLogId].filter((id): id is string => Boolean(id)))
      for (const id of logIds) {
        const entry = await actionLogService.findById(id)
        if (entry && (!isFixtureLog(entry) || entry.id !== id || entry.commandId !== record.commandId || entry.resourceId !== operationId
          || entry.actorUserId !== auth.sub || entry.tenantId !== auth.tenantId
          || entry.organizationId !== scope.selectedId)) return response(404)
      }
      await em.nativeDelete(Todo, { id: todo.id, tenantId: auth.tenantId, organizationId: scope.selectedId, title: `${TITLE_PREFIX}${operationId}` })
      return Response.json({ deleted: true, auditCleanup: 'disposable-environment-teardown' })
    }
    if (action === 'retry-command' || action === 'retry-mode' || action === 'retry-source') {
      await bus.execute(action === 'retry-command'
        ? record.commandId === COMMAND ? NON_UNDOABLE_COMMAND : COMMAND
        : record.commandId, {
        operationId, ctx, input: { id: operationId, tenantId: auth.tenantId, organizationId: scope.selectedId, fault: 'none' },
        ...(action === 'retry-source'
          ? { redoLogEntry: { id: randomUUID(), commandId: record.commandId } }
          : action === 'retry-mode' && record.mode === 'execute'
            ? { redoLogEntry: { id: randomUUID(), commandId: record.commandId } }
            : {}),
      })
      return response(500)
    }
    const result = action === 'reconcile' ? await bus.reconcileOperation(operationId, ctx) : null
    const log: unknown = result?.logEntry ?? record.logEntry
    const fixtureLog = isFixtureLog(log) ? log : null
    const payload = fixtureLog?.commandPayload
    return Response.json({
      committed: true, operationId, status: action === 'reconcile' ? 'completed' : record.status,
      mode: record.mode, reconciled: result?.reconciled === true,
      snapshotBefore: fixtureLog?.snapshotBefore ?? record.logMetadata?.snapshotBefore ?? null,
      snapshotAfter: fixtureLog?.snapshotAfter ?? null,
      hasUndoToken: Boolean(fixtureLog?.undoToken),
      hasRedoInput: Boolean(payload && typeof payload === 'object' && '__redoInput' in payload),
      quotaFixture: { staff: process.env.RATE_LIMIT_LOGIN_POINTS, portal: process.env.RATE_LIMIT_CUSTOMER_LOGIN_POINTS, trustProxyDepth: process.env.RATE_LIMIT_TRUST_PROXY_DEPTH },
    })
  } catch (error) {
    const encryptionError = resolveEncryptionWriteHttpError(error, request.method)
    if (encryptionError) return crudHttpErrorResponse(encryptionError)
    if (isCrudHttpError(error)) return crudHttpErrorResponse(error)
    return toRouteErrorResponse(error, { request, module: 'example', code: 'example.qa_recovery_failed' })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: exampleTag,
  methods: { POST: {
    summary: 'Exercise the opt-in native command recovery fixture',
    description: 'Integration/test opt-in only. Uses authenticated organization scope, fixed fixture commands and disposable Todo rows.',
    requestBody: { schema },
    responses: [{ status: 200, description: 'Scoped fixture result', schema: z.object({ committed: z.boolean().optional() }).passthrough() }],
  } },
}
