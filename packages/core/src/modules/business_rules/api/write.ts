import { z } from 'zod'
import { QueryOrder } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import { forbidden, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { getUniqueViolationConstraint, isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime, reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { isRecord } from '@open-mercato/shared/lib/utils'
import { BusinessRule } from '../data/entities'
import {
  createLocalizedBusinessRuleSchema, createLocalizedUpdateBusinessRuleSchema, createRuleSetSchema,
  updateRuleSetSchema, createRuleSetMemberSchema, updateMemberCommandSchema,
  removeMemberCommandSchema, deleteRecordSchema,
} from '../data/validators'
import { resolveBusinessRulesSingleOrgScope, resolveRequestAuth } from './scope'

const logger = createLogger('business_rules').child({ component: 'writes' })
const BUSINESS_RULE_UNIQUE_CONSTRAINT = 'business_rules_rule_id_tenant_id_unique'

type Translator = Awaited<ReturnType<typeof resolveTranslations>>['t']

async function hasDeletedRuleWithRuleId(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  scope: { tenantId: string; organizationId: string },
  ruleId: string,
  excludeId: string | null,
): Promise<boolean> {
  if (!ruleId) return false
  try {
    const em = container.resolve<EntityManager | undefined>('em')
    if (!em || typeof em.findOne !== 'function') return false
    // Fork a clean EntityManager outside the rolled-back write transaction.
    const lookupEm = typeof em.fork === 'function' ? em.fork() : em
    const existing = await findOneWithDecryption(
      lookupEm,
      BusinessRule,
      {
        ruleId,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        ...(excludeId ? { id: { $ne: excludeId } } : {}),
      },
      // Only the old tenant-wide constraint reserves deleted IDs. After the
      // active-only migration several deleted rows can share the active ID.
      { fields: ['id', 'deletedAt'], orderBy: { deletedAt: QueryOrder.ASC_NULLS_FIRST } },
      scope,
    )
    return Boolean(existing && existing.deletedAt != null)
  } catch (lookupError) {
    logger.warn('Failed to inspect deleted rule conflict state', { err: lookupError })
    reportTelemetryError(lookupError, {
      module: 'business_rules',
      code: 'business_rules.duplicate_lookup_failed',
    })
    return false
  }
}

function writeSchemas(t: Translator) {
  return {
    'business_rules.rule.create': createLocalizedBusinessRuleSchema(t),
    'business_rules.rule.update': createLocalizedUpdateBusinessRuleSchema(t),
    'business_rules.rule.delete': deleteRecordSchema,
    'business_rules.rule_set.create': createRuleSetSchema,
    'business_rules.rule_set.update': updateRuleSetSchema,
    'business_rules.rule_set.delete': deleteRecordSchema,
    'business_rules.rule_set_member.add': createRuleSetMemberSchema,
    'business_rules.rule_set_member.update': updateMemberCommandSchema,
    'business_rules.rule_set_member.remove': removeMemberCommandSchema,
  }
}

function operationHeaders(entry: unknown): HeadersInit | undefined {
  if (!isRecord(entry) || typeof entry.undoToken !== 'string' || typeof entry.id !== 'string' || typeof entry.commandId !== 'string') return
  return {
    'x-om-operation': serializeOperationMetadata({
      id: entry.id,
      undoToken: entry.undoToken,
      commandId: entry.commandId,
      actionLabel: typeof entry.actionLabel === 'string' ? entry.actionLabel : null,
      resourceKind: typeof entry.resourceKind === 'string' ? entry.resourceKind : null,
      resourceId: typeof entry.resourceId === 'string' ? entry.resourceId : null,
      executedAt: entry.createdAt instanceof Date ? entry.createdAt.toISOString() : String(entry.createdAt ?? new Date().toISOString()),
    }),
  }
}

export async function runBusinessRuleWrite(
  req: Request,
  commandId: keyof ReturnType<typeof writeSchemas>,
  ruleSetId?: string,
  routeCtx?: { auth?: AuthContext | null },
) {
  const auth = await resolveRequestAuth(req, routeCtx)
  const { t } = await resolveTranslations()
  if (!auth) return Response.json({ error: t('business_rules.errors.unauthenticated') }, { status: 401 })

  const resourceKind = commandId.slice(0, commandId.lastIndexOf('.'))
  const isMember = resourceKind === 'business_rules.rule_set_member'
  const operation = commandId.endsWith('.update') ? 'update'
    : commandId.endsWith('.delete') || commandId.endsWith('.remove') ? 'delete' : 'create'
  if (isMember && !z.uuid().safeParse(ruleSetId).success) {
    return Response.json({ error: t('business_rules.errors.invalidSetId') }, { status: 400 })
  }
  const idKey = isMember ? 'memberId' : 'id'
  const body = operation === 'delete'
    ? { [idKey]: new URL(req.url).searchParams.get(idKey) }
    : await readJsonSafe<unknown>(req)
  if (!isRecord(body)) return Response.json({ error: t('business_rules.errors.invalidBody') }, { status: 400 })
  const resourceId = operation === 'create' ? null : body[idKey]
  if (operation !== 'create' && (typeof resourceId !== 'string' || !resourceId)) {
    const message = isMember ? t('business_rules.errors.memberIdRequired')
      : resourceKind === 'business_rules.rule' ? t('business_rules.errors.ruleIdRequired') : t('business_rules.errors.setIdRequired')
    return Response.json({ error: message }, { status: 400 })
  }

  const container = await createRequestContainer()
  const resolvedScope = await resolveBusinessRulesSingleOrgScope({
    container,
    auth,
    request: req,
  })
  if (!resolvedScope.ok) return resolvedScope.response

  const scope = { tenantId: resolvedScope.tenantId, organizationId: resolvedScope.organizationId }

  const trusted = {
    ...(isMember ? { ruleSetId } : {}),
    ...(operation === 'create' ? { ...scope, createdBy: auth.sub ?? auth.email ?? null } : { [idKey]: resourceId }),
  }
  const schema = writeSchemas(t)[commandId]
  let submittedRuleId = typeof body.ruleId === 'string' ? body.ruleId : null
  try {
    const parsed = schema.parse({ ...body, ...trusted })
    const guard = await runRouteMutationGuards({
      container, req, auth: { ...scope, userId: auth.sub },
      input: { resourceKind, resourceId: typeof resourceId === 'string' ? resourceId : null, operation, mutationPayload: parsed },
    })
    if (!guard.ok) return guard.response
    const input = guard.modifiedPayload ? schema.parse({ ...parsed, ...guard.modifiedPayload, ...trusted }) : parsed
    if ('ruleId' in input && typeof input.ruleId === 'string') {
      submittedRuleId = input.ruleId
    }
    const commandBus = container.resolve<CommandBus>('commandBus')
    const { result, logEntry } = await commandBus.execute<typeof input, { id: string }>(commandId, {
      input,
      ctx: {
        container, auth, request: req, selectedOrganizationId: scope.organizationId,
        organizationIds: [scope.organizationId],
        organizationScope: {
          selectedId: scope.organizationId,
          filterIds: [scope.organizationId],
          allowedIds: [scope.organizationId],
          tenantId: scope.tenantId,
        },
        beforeTransactionalWrite: async (_em, effective) => {
          if (!isRecord(effective) || (isMember && effective.ruleSetId !== ruleSetId)
            || (operation !== 'create' && effective[idKey] !== resourceId)) throw forbidden()
          if (typeof effective.ruleId === 'string') {
            submittedRuleId = effective.ruleId
          }
        },
      },
    })
    await guard.runAfterSuccess(result.id)
    return Response.json(operation === 'create' ? { id: result.id } : { ok: true }, {
      status: operation === 'create' ? 201 : 200,
      headers: operationHeaders(logEntry),
    })
  } catch (error) {
    if (isCrudHttpError(error)) return Response.json(error.body, { status: error.status, headers: error.headers })
    const rejection = getCommandInterceptorHttpRejection(error)
    if (rejection) return Response.json(rejection.body, { status: rejection.status })
    if (error instanceof z.ZodError) {
      const details = error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join(', ')
      return Response.json({ error: t('business_rules.errors.validationFailedWithDetails', { details }) }, { status: 400 })
    }
    if (
      (commandId === 'business_rules.rule.create' || commandId === 'business_rules.rule.update')
      && isUniqueViolation(error)
    ) {
      const constraint = getUniqueViolationConstraint(error)
      if (!constraint || constraint === BUSINESS_RULE_UNIQUE_CONSTRAINT) {
        const conflictingRuleId = submittedRuleId ?? (typeof body.ruleId === 'string' ? body.ruleId : '')
        const excludeId = operation === 'update' && typeof resourceId === 'string' ? resourceId : null
        const isDeletedConflict = await hasDeletedRuleWithRuleId(
          container,
          scope,
          conflictingRuleId,
          excludeId,
        )
        const message = isDeletedConflict
          ? t('business_rules.errors.duplicateDeletedRuleId', { ruleId: conflictingRuleId })
          : t('business_rules.errors.duplicateRuleId', { ruleId: conflictingRuleId })
        return Response.json({ error: message, fieldErrors: { ruleId: message } }, { status: 409 })
      }
    }
    if ((commandId === 'business_rules.rule_set.create' || commandId === 'business_rules.rule_set.update') && isUniqueViolation(error)) {
      const message = t('business_rules.errors.duplicateSetId', { setId: String(body.setId ?? '') })
      return Response.json({ error: message, fieldErrors: { setId: message } }, { status: 409 })
    }
    if (commandId === 'business_rules.rule_set_member.add' && isUniqueViolation(error)) {
      return Response.json({ error: t('business_rules.errors.memberAlreadyExists') }, { status: 409 })
    }
    logger.error('Failed to persist business rule write', { err: error, commandId })
    getTelemetryRuntime()?.reportError(error, {
      module: 'business_rules',
      code: 'business_rules.write_failed',
      attributes: { commandId },
    })
    if (commandId !== 'business_rules.rule.create' && commandId !== 'business_rules.rule.update') throw error
    const message = operation === 'create' ? t('business_rules.errors.createFailed') : t('business_rules.errors.updateFailed')
    return Response.json({ error: message }, { status: 500 })
  }
}
