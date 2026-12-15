import { isDeepStrictEqual } from 'node:util'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand, type CommandHandler, type CommandRuntimeContext, type CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { assertFound } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { CrudEventAction, CrudEventsConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { deferAfterTransactionCommit } from '@open-mercato/shared/lib/db/afterCommit'
import { getUniqueViolationConstraint } from '@open-mercato/shared/lib/db/pg-errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import { E } from '#generated/entities.ids.generated'
import { CustomerCompanyIdentifier, CustomerCompanyProfile, type CustomerEntity } from '../data/entities'
import {
  COMPANY_TAX_ID_MAX_LENGTH,
  companyIdentifierCreateSchema,
  companyIdentifierDeleteSchema,
  companyIdentifierUpdateSchema,
  type CompanyIdentifierCreateInput,
  type CompanyIdentifierDeleteInput,
  type CompanyIdentifierUpdateInput,
} from '../data/validators'
import { COMPANY_IDENTIFIER_RESOURCE_KIND, requireCompanyIdentifierAccess } from '../lib/companyIdentifierAccess'
import {
  duplicateIdentifier,
  identifierConflict,
  identifierValues,
  invalidIdentifier,
  isIdentifierCiphertext,
  legacyTaxIdentifier,
  sameIdentifier,
  type IdentifierValues,
} from '../lib/companyIdentifierValues'
import {
  assertIdentifierAvailable,
  identifierScope,
  identifierSnapshot,
  matchesUndoVersion,
  restoreIdentifierValues,
  type IdentifierSnapshot,
} from './companyIdentifierRecords'

type IdentifierResult = { id: string; updatedAt: Date }
type IdentifierChange = { before: IdentifierSnapshot | null; after: IdentifierSnapshot }
type Operation = 'create' | 'update' | 'delete'
type Write =
  | { operation: 'create'; input: CompanyIdentifierCreateInput }
  | { operation: 'update'; input: CompanyIdentifierUpdateInput }
  | { operation: 'delete'; input: CompanyIdentifierDeleteInput }
  | { operation: 'undo' | 'redo'; original: Operation; logEntry: CommandUndoLogEntry }

const changes = new WeakMap<IdentifierResult, IdentifierChange>()
const cacheAliases = ['customers.company']
const identifierEvents: CrudEventsConfig<CustomerCompanyIdentifier> = {
  module: 'customers',
  entity: 'company_identifier',
  persistent: true,
  buildPayload: ({ identifiers, entity }) => ({ ...identifiers, companyEntityId: entity.companyEntityId }),
}

function editedValues(before: IdentifierSnapshot, input: CompanyIdentifierUpdateInput, hasPrimary: boolean, translate: TranslateWithFallbackFn) {
  const category = input.category ?? before.category
  const type = input.type ?? before.type
  const country = input.country ?? before.country
  const value = input.value ?? before.rawValue
  if (sameIdentifier({ ...before, value: before.rawValue }, { category, type, country, value })) return null
  if (country === null) {
    if (type !== 'generic_tax' || category !== 'tax') throw invalidIdentifier('country', translate('customers.identifiers.errors.country'))
    const taxId = value.trim()
    if (taxId.length > COMPANY_TAX_ID_MAX_LENGTH) throw invalidIdentifier('value', translate('customers.identifiers.errors.primaryLength'))
    if (isIdentifierCiphertext(taxId)) throw invalidIdentifier('value', translate('customers.identifiers.errors.value'))
    return { ...legacyTaxIdentifier(taxId, before.organizationId), rawValue: value }
  }
  return identifierValues({ category, type, country, value }, before.organizationId, translate, { hasPrimary, editingPrimary: before.isPrimary })
}

function readChange(operation: Operation, logEntry: CommandUndoLogEntry, translate: TranslateWithFallbackFn) {
  const change = extractUndoPayload<IdentifierChange>(logEntry, { dateFields: ['createdAt', 'updatedAt', 'deletedAt', 'verifiedAt'] })
  if (!change?.after) throw identifierConflict(translate)
  const { before, after } = change
  if (logEntry.resourceId !== after.id || logEntry.tenantId !== after.tenantId || logEntry.organizationId !== after.organizationId ||
      (operation === 'create' ? before !== null : !before) || (operation === 'delete') !== Boolean(after.deletedAt) ||
      (before && (before.id !== after.id || before.companyEntityId !== after.companyEntityId || before.tenantId !== after.tenantId ||
        before.organizationId !== after.organizationId || before.deletedAt))) throw identifierConflict(translate)
  return change
}

function replayTarget(write: Extract<Write, { original: Operation }>, change: IdentifierChange, current: IdentifierSnapshot, translate: TranslateWithFallbackFn) {
  if (write.operation === 'undo') {
    if (!isDeepStrictEqual(current, change.after)) throw identifierConflict(translate)
    return change.before
  }
  const expected = change.before ?? { ...change.after, deletedAt: current.deletedAt }
  if (!matchesUndoVersion(current.updatedAt, change.after.updatedAt, write.logEntry.updatedAt) || (!change.before && !current.deletedAt) ||
      !isDeepStrictEqual(current, { ...expected, updatedAt: current.updatedAt })) throw identifierConflict(translate)
  return change.after
}

async function queueEffects(
  ctx: CommandRuntimeContext, row: CustomerCompanyIdentifier, company: CustomerEntity, profile: CustomerCompanyProfile,
  action: CrudEventAction, undo: boolean, mirrorChanged: boolean,
) {
  const emit = undo ? emitCrudUndoSideEffects : emitCrudSideEffects
  const dataEngine = ctx.container.resolve<DataEngine>('dataEngine')
  const scope = { tenantId: company.tenantId, organizationId: company.organizationId }
  const options = { dataEngine, syncOrigin: ctx.syncOrigin, actorUserId: ctx.auth?.sub }
  await emit({
    ...options, action, entity: row, identifiers: { ...scope, id: row.id },
    indexer: { entityType: E.customers.customer_company_identifier, cacheAliases },
    events: identifierEvents,
  })
  await emit({
    ...options, action: 'updated', entity: company, identifiers: { ...scope, id: company.id },
    indexer: { entityType: E.customers.customer_entity, cacheAliases },
  })
  await emit({
    ...options, action: 'updated', entity: profile, identifiers: { ...scope, id: profile.id },
    indexer: { entityType: E.customers.customer_company_profile, cacheAliases },
    events: mirrorChanged ? {
      module: 'customers', entity: 'company', persistent: true,
      buildPayload: ({ identifiers }) => ({ ...identifiers, entityId: company.id }),
    } : undefined,
  })
}

async function writeIdentifier(write: Write, ctx: CommandRuntimeContext): Promise<IdentifierResult> {
  const { translate } = await resolveTranslations()
  const em = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em').fork()
  const replay = 'original' in write ? readChange(write.original, write.logEntry, translate) : null
  const target = write.operation === 'create' ? { companyEntityId: write.input.companyEntityId }
    : 'original' in write ? { id: replay!.after.id, companyEntityId: replay!.after.companyEntityId, includeDeleted: true }
    : { id: write.input.id }
  let company!: CustomerEntity
  let profile!: CustomerCompanyProfile
  let row!: CustomerCompanyIdentifier
  let before: IdentifierSnapshot | null = null
  let after!: IdentifierSnapshot
  let action!: CrudEventAction
  let mirrorChanged = false
  let changed = true
  try {
    await withAtomicFlush(em, [async () => {
      await ctx.beforeTransactionalWrite?.(em, 'input' in write ? write.input : target)
      const access = await requireCompanyIdentifierAccess(em, ctx, { ...target, mode: 'manage', lockParent: true })
      company = access.company
      const { identifier, scope } = access
      if (write.operation !== 'create') {
        row = assertFound(identifier, translate('customers.identifiers.errors.notFound'))
        await enforceCommandOptimisticLockWithGuards(ctx.container, {
          resourceKind: COMPANY_IDENTIFIER_RESOURCE_KIND, resourceId: row.id, current: row.updatedAt,
          request: ctx.request, expected: write.operation === 'undo' ? replay!.after.updatedAt : undefined,
        })
        before = identifierSnapshot(row)
      }
      profile = assertFound(await findOneWithDecryption(em, CustomerCompanyProfile, {
        ...scope, entity: company.id,
      }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scope), translate('customers.errors.company_not_found'))
      const owner = identifierScope(company)
      const wasPrimary = before?.isPrimary && !before.deletedAt
      if (wasPrimary && profile.taxId !== before?.value) throw identifierConflict(translate)
      const hasPrimary = !wasPrimary && (profile.taxId != null ||
        await em.count(CustomerCompanyIdentifier, { ...owner, isPrimary: true, deletedAt: null }) > 0)
      let next: IdentifierValues | null | undefined
      if (write.operation === 'create') {
        next = identifierValues(write.input, scope.organizationId, translate, { hasPrimary })
      } else if (write.operation === 'update') {
        next = editedValues(before!, write.input, hasPrimary, translate)
        if (!next) {
          changed = false
          return
        }
      } else if (write.operation !== 'delete') {
        const restore = replayTarget(write, replay!, before!, translate)
        if (restore && !restore.deletedAt) next = restoreIdentifierValues(restore)
      }
      if (next) {
        if (next.isPrimary && hasPrimary) throw identifierConflict(translate)
        await assertIdentifierAvailable(em, owner, next, translate, before?.id)
      }
      if (!next) {
        row.deletedAt = new Date()
      } else if (identifier) {
        Object.assign(row, next)
      } else {
        row = em.create(CustomerCompanyIdentifier, { ...owner, ...next })
        em.persist(row)
      }
      if (before) row.updatedAt = new Date(Math.max(Date.now(), before.updatedAt.getTime() + 1))
      if (wasPrimary || next?.isPrimary) {
        const taxId = next?.isPrimary ? next.value : null
        company.updatedAt = new Date(Math.max(Date.now(), company.updatedAt.getTime() + 1))
        if (profile.taxId !== taxId) {
          profile.taxId = taxId
          mirrorChanged = true
        }
      }
    }, () => {
      after = identifierSnapshot(row)
      action = after.deletedAt ? 'deleted' : !before || before.deletedAt ? 'created' : 'updated'
    }], { transaction: true, label: `customers.company_identifiers.${write.operation}` })
  } catch (error) {
    const constraint = getUniqueViolationConstraint(error)
    if (constraint === 'customer_company_identifiers_active_unique') throw duplicateIdentifier(translate)
    if (constraint === 'customer_company_identifiers_primary_unique') throw identifierConflict(translate)
    throw error
  }
  const result = { id: after.id, updatedAt: after.updatedAt }
  if (!changed) return result
  if (write.operation !== 'undo') {
    changes.set(result, { before: action === 'created' ? null : before, after })
  }
  const notify = () => queueEffects(ctx, row, company, profile, action, write.operation === 'undo', mirrorChanged)
  if (ctx.transactionalEm?.isInTransaction()) await deferAfterTransactionCommit(em, notify)
  else await notify()
  return result
}

function replayHandlers(operation: Operation): Pick<CommandHandler<unknown, IdentifierResult>, 'atomicReplay' | 'buildLog' | 'undo' | 'redo'> {
  return {
    atomicReplay: true,
    async buildLog({ result }) {
      const change = changes.get(result)
      if (!change) return { skipLog: true, replayable: false }
      const { translate } = await resolveTranslations()
      const { id, tenantId, organizationId, companyEntityId } = change.after
      return {
        actionLabel: translate(`customers.audit.companyIdentifiers.${operation}`),
        resourceKind: COMPANY_IDENTIFIER_RESOURCE_KIND, resourceId: id,
        parentResourceKind: 'customers.company', parentResourceId: companyEntityId,
        tenantId, organizationId, context: { cacheAliases }, redoInput: { id }, payload: { undo: change },
      }
    },
    async undo({ logEntry, ctx }) {
      await writeIdentifier({ operation: 'undo', original: operation, logEntry }, ctx)
    },
    redo({ logEntry, ctx }) {
      return writeIdentifier({ operation: 'redo', original: operation, logEntry }, ctx)
    },
  }
}

registerCommand({
  id: 'customers.company_identifiers.create',
  ...replayHandlers('create'),
  execute: (input, ctx) => writeIdentifier({ operation: 'create', input: companyIdentifierCreateSchema.parse(input) }, ctx),
})
registerCommand({
  id: 'customers.company_identifiers.update',
  ...replayHandlers('update'),
  execute: (input, ctx) => writeIdentifier({ operation: 'update', input: companyIdentifierUpdateSchema.parse(input) }, ctx),
})
registerCommand({
  id: 'customers.company_identifiers.delete',
  ...replayHandlers('delete'),
  execute: (input, ctx) => writeIdentifier({ operation: 'delete', input: companyIdentifierDeleteSchema.parse(input) }, ctx),
})
