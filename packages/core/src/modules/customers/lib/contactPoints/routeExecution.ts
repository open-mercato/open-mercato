import { buildQueryParams } from '@open-mercato/shared/lib/crud/query-params'
import { z } from 'zod'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveEncryptionWriteHttpError } from '@open-mercato/shared/lib/encryption/encryptionWriteHttpError'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveContactPointRequestScope } from './access'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus, CommandExecuteResult, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { getTransactionLifetime, ownsTransactionLifetime, type TransactionLifetime } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { runWithContainerWritePin } from '@open-mercato/shared/lib/encryption/writeKeyPin'
import { CustomerContactPoint } from '../../data/entities'
import type { ContactPointKind } from './constants'
import { contactPointNotFound, contactPointTargetMismatch, contactPointVersionConflict } from './errors'
import { matchesGuardedContactPoint, reconcileKindsAreSubset, type ContactPointOperation, type GuardedContactPoint } from './routeGuards'

type TransactionBinding = NonNullable<CommandRuntimeContext['beforeTransactionalWrite']>
type OwnedTransaction = { em: EntityManager; transactionLifetime: TransactionLifetime }

function assertOwnedTransaction(transactionalEm: EntityManager, { em, transactionLifetime }: OwnedTransaction) {
  if (transactionalEm !== em || !ownsTransactionLifetime(em, transactionLifetime) || !em.isInTransaction()) {
    throw new Error('[internal] Contact point binding requires the route-owned transaction')
  }
}

function isFinalInput(input: unknown): input is Record<string, unknown> {
  return input !== null && typeof input === 'object' && !Array.isArray(input)
}

export function bindContactPointTarget({
  operation, guarded, observedUpdatedAt, transactionLifetime, em, tenantId, organizationId,
}: OwnedTransaction & {
  operation: ContactPointOperation
  guarded: GuardedContactPoint
  observedUpdatedAt?: Date | string | null
  tenantId: string
  organizationId: string
}): TransactionBinding {
  const observed = observedUpdatedAt instanceof Date ? observedUpdatedAt.toISOString() : observedUpdatedAt
  return async (transactionalEm, input) => {
    assertOwnedTransaction(transactionalEm, { em, transactionLifetime })
    if (!isFinalInput(input) || operation !== guarded.operation
      || ('operation' in input && input.operation !== operation) || !matchesGuardedContactPoint(guarded, input)) {
      throw await contactPointTargetMismatch()
    }
    if (guarded.operation === 'create') return
    if (!observed) throw new Error('[internal] Contact point binding requires the observed target version')
    const scope = { tenantId, organizationId }
    const target = await findOneWithDecryption(transactionalEm, CustomerContactPoint, { ...scope, id: guarded.id }, {
      fields: ['id', 'updatedAt', 'deletedAt'], refresh: true,
    }, scope)
    if (!target) throw await contactPointNotFound()
    if (target.deletedAt || target.updatedAt.toISOString() !== observed) throw contactPointVersionConflict(target.updatedAt, observed)
  }
}

export function bindReconcileTarget({
  entityId, guardedKinds, transactionLifetime, em,
}: OwnedTransaction & { entityId: string; guardedKinds: readonly ContactPointKind[] }): TransactionBinding {
  const approvedKinds = [...guardedKinds]
  return async (transactionalEm, input) => {
    assertOwnedTransaction(transactionalEm, { em, transactionLifetime })
    if (!isFinalInput(input) || input.entityId !== entityId || !reconcileKindsAreSubset(input.kinds, approvedKinds)) {
      throw await contactPointTargetMismatch()
    }
  }
}

export async function executeInRouteTransaction<TInput = unknown, TResult = unknown>({
  em, commandBus, commandId, input, ctx, bind,
}: {
  em: EntityManager
  commandBus: Pick<CommandBus, 'execute'>
  commandId: string
  input: TInput
  ctx: CommandRuntimeContext
  bind: (transactionLifetime: TransactionLifetime) => TransactionBinding
}) {
  if (em.isInTransaction()) throw new Error('[internal] Contact point route requires its own transaction')
  let execution!: CommandExecuteResult<TResult>
  await runWithContainerWritePin(ctx.container, ctx.auth?.tenantId, () => withAtomicFlush(em, [async () => {
    const transactionLifetime = getTransactionLifetime(em)
    if (!transactionLifetime) throw new Error('[internal] Missing contact point transaction lifetime')
    execution = await commandBus.execute<TInput, TResult>(commandId, {
      input, ctx: { ...ctx, transactionalEm: em, transactionLifetime, beforeTransactionalWrite: bind(transactionLifetime) },
    })
  }], { transaction: true }))
  return { result: execution.ambient?.finalizedResult() ?? execution.result, logEntry: execution.logEntry }
}

type RouteContext = Awaited<ReturnType<typeof resolveContactPointRequestScope>> & {
  auth: NonNullable<AuthContext>
  container: Awaited<ReturnType<typeof createRequestContainer>>
  em: EntityManager
}

export function contactPointGuardAuth({ auth, scope }: RouteContext, parent: { tenantId: string; organizationId: string }) {
  return {
    tenantId: parent.tenantId, organizationId: parent.organizationId, organizationScope: scope,
    userId: auth.sub, featurePrincipalId: auth.sub,
  }
}

export function contactPointResponse(schema: z.ZodType, result: unknown, status = 200) {
  const parsed = schema.safeParse(result)
  if (!parsed.success) throw new Error('[internal] Invalid contact point response')
  return Response.json(parsed.data, { status })
}

export type ContactPointHandlerContext = { auth?: AuthContext | null }

export async function withContactPointRoute<TInput>(
  req: Request,
  schema: z.ZodType<TInput>,
  run: (input: TInput, ctx: RouteContext) => Promise<Response>,
  handlerContext?: ContactPointHandlerContext,
): Promise<Response> {
  try {
    const auth = handlerContext?.auth ?? await getAuthFromRequest(req)
    if (!auth?.tenantId || !auth.sub) {
      const { translate } = await resolveTranslations()
      return Response.json({ error: translate('customers.errors.unauthorized', 'Unauthorized') }, { status: 401 })
    }
    const read = req.method === 'GET'
    if (req.method === 'DELETE') z.literal('').parse((await req.text()).trim())
    const raw = read || req.method === 'DELETE' ? buildQueryParams(new URL(req.url).searchParams) : await readJsonSafe(req)
    const input = schema.parse(raw)
    const container = await createRequestContainer()
    const scope = await resolveContactPointRequestScope(container, auth, req, read ? 'read' : 'write')
    const em = container.resolve<EntityManager>('em').fork()
    return await run(input, { ...scope, em, container, auth })
  } catch (error) {
    const failure = resolveEncryptionWriteHttpError(error, req.method) ?? error
    if (isCrudHttpError(failure)) return Response.json(failure.body, { status: failure.status, headers: failure.headers })
    const rejection = getCommandInterceptorHttpRejection(error)
    if (rejection) return Response.json(rejection.body, { status: rejection.status })
    if (error instanceof z.ZodError) {
      const { translate } = await resolveTranslations()
      return Response.json({ error: translate('errors.invalid_input', 'Invalid input'), details: error.issues }, { status: 400 })
    }
    throw error
  }
}
