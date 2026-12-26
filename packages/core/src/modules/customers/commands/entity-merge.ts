import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { registerCommand, type CommandHandler } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { emitCrudSideEffects, normalizeAuthorUserId } from '@open-mercato/shared/lib/commands/helpers'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { decimalToString, parseDecimal } from '@open-mercato/shared/lib/decimal'
import { CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards, enforceRecordGoneIsConflict } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { isReadProjectionAlwaysConsistent } from '@open-mercato/shared/lib/data/consistency'
import { DefaultDataEngine, type DataEngine } from '@open-mercato/shared/lib/data/engine'
import { listEntityMergeParticipants, validateEntityMergeParticipantChoices, type EntityMergeParticipantInput, type EntityMergeParticipantResult } from '@open-mercato/shared/lib/entities/merge-participants'
import { lockEntityReferences } from '@open-mercato/shared/lib/entities/reference-lock'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { CustomFieldValue } from '@open-mercato/core/modules/entities/data/entities'
import { CustomerEntity, CustomerAddress, CustomerPersonProfile, CustomerCompanyProfile, CustomerCompanyBilling, CustomerInteraction } from '../data/entities'
import { CUSTOMER_INTERACTION_ENTITY_ID } from '../lib/interactionCompatibility'
import { INTERACTION_STATUS_COMPLETED } from '../lib/interactionStatus'
import { personMergeRequestSchema, companyMergeRequestSchema, type PersonMergeRequest, type CompanyMergeRequest } from '../data/validators'
import { customerMergeFields, customerMergeProfileEntityId, loadCustomerMergePreviews, loadCustomerMergeRecords, type CustomerMergeKind, type CustomerMergeRecord } from '../lib/entityMergeRecords'
import { buildCustomerMergeNote, type CustomerMergeNoteSide } from '../lib/entityMergeNote'
import { customerMergeFeatureCheck, customerMergePreflight } from '../lib/entityMergePreflight'
import { mergeCustomerReferences } from '../lib/entityMergeReferences'
import { emitEmailThreadSummaryIndexPurge, type EmailThreadSummaryEventBus } from '../lib/emailThreadSummaryStore'
import { CUSTOMER_ENTITY_ID, resolvePersonCustomFieldRouting, resolveCompanyCustomFieldRouting } from '../lib/customFieldRouting'
import { findInteractionUserInScope } from '../lib/interactionUsers'
import {
  canonicalizeCompanyRelationshipTypes, loadCompanyRelationshipTypeRows, resolveAssignableCompanyRelationshipTypes,
  stageCompanyRelationshipTypeReplacement,
} from '../lib/companyRelationshipTypes'
import { lockCompanyHierarchy } from '../lib/companyHierarchy'
import { applyRelationshipHealth } from '../lib/relationshipHealth'
import { resolveCompanyRelationshipHealthBridge } from '../lib/relationshipHealthBridge'
import { RELATIONSHIP_HEALTH_LEGACY_CF_KEY } from '../lib/relationshipHealthConstants'
import { syncLegacyPrimaryCompanyLink } from '../lib/personCompanies'
import { enqueueDealMergeEffects, hasDealMergeEffectsConsumer, markDealMergeEffects, readDealMergeMovedVersion, type DealMergeMovedRecords } from '../lib/dealMergeEffects'
import { emitQueryIndexUpsertEvents, emitQueryIndexDeleteEvents } from './shared'
import { emitCompanyIdentifierEffects } from './companyCommit'
import { mergeCompanyIdentifiers } from './companyIdentifierMirror'
import { identifierScope } from './companyIdentifierRecords'
import { emitCustomersEvent } from '../events'

const logger = createLogger('customers').child({ component: 'entity.merge' })
type MergeRequest = PersonMergeRequest | CompanyMergeRequest
type MergeResult = { survivorId: string; sourceId: string; tenantId: string; organizationId: string; participantResults: Record<string, EntityMergeParticipantResult> }

export function createCustomerMergeCommand(kind: CustomerMergeKind): CommandHandler<MergeRequest, MergeResult> {
  const collection = kind === 'person' ? 'people' : 'companies'
  return {
    id: `customers.${collection}.merge`,
    async execute(rawInput, ctx) {
      const input = (kind === 'person' ? personMergeRequestSchema : companyMergeRequestSchema).parse(rawInput)
      const { translate } = await resolveTranslations()
      const message = (key: string) => translate(`customers.merge.errors.${key}`)
      const tenantId = ctx.auth?.tenantId
      const organizationId = ctx.selectedOrganizationId ?? ctx.auth?.orgId
      if (!tenantId || !organizationId) throw notFound(message('not_found'))
      const scope = { tenantId, organizationId }
      const callerHasFeatures = customerMergeFeatureCheck(ctx, organizationId)
      const requiredFeatures = [`customers.${collection}.manage`, `customers.${collection}.merge`]
      if (!await callerHasFeatures(requiredFeatures)) {
        throw new CrudHttpError(403, { error: message('forbidden') })
      }
      const recordAccess = resolveRouteRecordReadGuard(ctx.container, {
        request: ctx.request, auth: ctx.auth, requiredFeatures, effectiveOrganizationId: organizationId,
      })
      const em = (ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()) as EntityManager
      let survivor!: CustomerMergeRecord
      let source!: CustomerMergeRecord
      let participantInput!: EntityMergeParticipantInput
      let survivorBefore!: CustomerMergeNoteSide
      let sourceBefore!: CustomerMergeNoteSide
      let note!: CustomerInteraction
      let moved: DealMergeMovedRecords = { activities: [], comments: [], interactions: [] }
      let movedVersion: string | null = null
      let droppedEmailSummaries = 0
      let childIndexChanges: Array<{ entityType: string; recordId: string; tenantId: string; organizationId: string }> = []
      let indexChanges: Array<{ entityType: string; recordId: string; tenantId: string; organizationId: string }> = []
      let identifierChanges: Awaited<ReturnType<typeof mergeCompanyIdentifiers>> = []
      const participantResults: Record<string, EntityMergeParticipantResult> = {}
      const profileEntityId = customerMergeProfileEntityId(kind)
      const chosenCompanyId = 'companyEntityId' in input.values ? input.values.companyEntityId : null
      await withAtomicFlush(em, [
        async () => {
          if (kind === 'company') await lockCompanyHierarchy(em, scope, translate)
          const ids = [...new Set([input.survivorId, input.sourceId, ...(chosenCompanyId ? [chosenCompanyId] : [])])]
          await lockEntityReferences(em, ids.map((recordId) => ({ entityId: CUSTOMER_ENTITY_ID, recordId, ...scope })))
          const records = await loadCustomerMergeRecords(em, kind, [input.survivorId, input.sourceId], scope, true)
          if ((await recordAccess.filterIds(CUSTOMER_ENTITY_ID, records.map(({ entity }) => entity.id))).length !== records.length) {
            throw notFound(message('not_found'))
          }
          for (const [id, expected] of [[input.survivorId, input.survivorUpdatedAt], [input.sourceId, input.sourceUpdatedAt]]) {
            const record = records.find((entry) => entry.entity.id === id)
            if (!record) {
              enforceRecordGoneIsConflict({ resourceKind: `customers.${kind}`, resourceId: id, expected, envValue: 'all' })
              throw notFound(message('not_found'))
            }
            await enforceCommandOptimisticLockWithGuards(ctx.container, {
              resourceKind: `customers.${kind}`, resourceId: id, expected, current: record.entity.updatedAt,
              request: ctx.request ?? null, envValue: 'all',
            })
          }
          survivor = records.find((record) => record.entity.id === input.survivorId)!
          source = records.find((record) => record.entity.id === input.sourceId)!
          const previews = await loadCustomerMergePreviews(em, kind, [survivor, source], scope, recordAccess)
          survivorBefore = previews.find((preview) => preview.id === survivor.entity.id)!
          sourceBefore = previews.find((preview) => preview.id === source.entity.id)!
          participantInput = { em, entityId: CUSTOMER_ENTITY_ID, survivorId: input.survivorId, sourceId: input.sourceId,
            ...scope, callerHasFeatures, decisionContext: input,
            relatedRecords: [{ entityId: profileEntityId, survivorId: survivor.profile.id, sourceId: source.profile.id }],
          }
          const preflight = await customerMergePreflight(participantInput, kind)
          if (preflight.blockers.length) throw new CrudHttpError(409, { error: message('blocked'), code: 'merge_blocked', blockers: preflight.blockers })
          const selection = validateEntityMergeParticipantChoices(preflight.choices, input.choices)
          if (selection.changed.length) throw new CrudHttpError(409, { error: message('prices_changed'), code: 'merge_prices_changed' })
          if (selection.missing.length) throw new CrudHttpError(422, { error: message('choice_required'), code: 'merge_choice_required' })
          if (preflight.confirmations.some((finding) => !input.confirmations.includes(finding.code))) {
            throw new CrudHttpError(422, { error: message('confirmation_required'), code: 'merge_confirmation_required' })
          }
          if (input.primaryAddressId && !await findOneWithDecryption(em, CustomerAddress, {
            ...scope, id: input.primaryAddressId, entity: { $in: [input.survivorId, input.sourceId] },
          }, {}, scope)) throw new CrudHttpError(400, { error: message('invalid_address') })
          if (input.values.ownerUserId && !await findInteractionUserInScope(em, input.values.ownerUserId, scope)) {
            throw new CrudHttpError(400, { error: message('invalid_owner') })
          }
          if (chosenCompanyId && !await findOneWithDecryption(em, CustomerEntity, {
            ...scope, id: chosenCompanyId, kind: 'company', deletedAt: null,
          }, {}, scope)) throw new CrudHttpError(400, { error: message('invalid_company') })
        },
        async () => {
          const values = input.values
          for (const key of ['displayName', 'description', 'ownerUserId', 'primaryEmail', 'primaryPhone', 'status', 'lifecycleStage', 'source', 'temperature', 'renewalQuarter', 'isActive'] as const) {
            Object.assign(survivor.entity, { [key]: values[key] })
          }
          const next = values.nextInteraction
          survivor.entity.nextInteractionAt = next ? new Date(next.at) : null
          survivor.entity.nextInteractionName = next?.name ?? null
          survivor.entity.nextInteractionRefId = next?.refId ?? null
          survivor.entity.nextInteractionIcon = next?.icon ?? null
          survivor.entity.nextInteractionColor = next?.color ?? null
          if (kind === 'person') {
            const person = personMergeRequestSchema.parse(input).values
            const profile = survivor.profile as CustomerPersonProfile
            for (const key of ['firstName', 'lastName', 'preferredName', 'jobTitle', 'department', 'seniority', 'timezone', 'linkedInUrl', 'twitterUrl'] as const) profile[key] = person[key]
            const sourceProfile = source.profile as CustomerPersonProfile
            profile.doNotContact = profile.doNotContact || sourceProfile.doNotContact
            profile.doNotEmail = profile.doNotEmail || sourceProfile.doNotEmail
          } else {
            const company = companyMergeRequestSchema.parse(input).values
            const profile = survivor.profile as CustomerCompanyProfile
            const sourceProfile = source.profile as CustomerCompanyProfile
            if (profile.parentCompanyId?.toLowerCase() === source.entity.id.toLowerCase()) profile.parentCompanyId = sourceProfile.parentCompanyId ?? null
            const children = await em.execute<Array<{ id: string; entity_id: string }>>(
              `update customer_companies set parent_company_id = ?, updated_at = now()
               where parent_company_id = ? and tenant_id = ? and organization_id = ? and entity_id <> ? returning id, entity_id`,
              [survivor.entity.id, source.entity.id, tenantId, organizationId, survivor.entity.id],
            )
            childIndexChanges = children.map(({ id }) => ({ entityType: profileEntityId, recordId: id, ...scope }))
            if (children.length) {
              await em.execute(
                `update customer_entities set updated_at = now() where tenant_id = ? and organization_id = ? and id in (${children.map(() => '?').join(', ')})`,
                [tenantId, organizationId, ...children.map(({ entity_id: entityId }) => entityId)],
              )
            }
            for (const key of ['legalName', 'brandName', 'domain', 'websiteUrl', 'industry', 'sizeBucket', 'taxId'] as const) Object.assign(profile, { [key]: company[key] ?? null })
            const revenue = parseDecimal(company.annualRevenue)
            profile.annualRevenue = revenue ? decimalToString(revenue) : null
            const billing = survivor.billing ?? source.billing ?? em.create(CustomerCompanyBilling, { id: randomUUID(), entity: survivor.entity, ...scope })
            billing.entity = survivor.entity
            const rows = await Promise.all([survivor, source].map((record) => loadCompanyRelationshipTypeRows(em, { companyEntityId: record.entity.id, ...scope })))
            const requested = company.relationshipType ?? []
            const retained = rows.flat()
            const unassigned = requested.filter((token) => !retained.some(({ value }) => value === token))
            const assignable = unassigned.length ? await resolveAssignableCompanyRelationshipTypes(em, ctx.container, scope, unassigned) : new Map()
            const { tokens, unknown } = canonicalizeCompanyRelationshipTypes(requested, assignable, retained)
            if (unknown.length) {
              const error = translate('customers.companies.relationshipTypes.errors.unknown')
              throw new CrudHttpError(400, { error, fieldErrors: { relationshipType: error } })
            }
            stageCompanyRelationshipTypeReplacement(em, survivor.entity, tokens, rows[0])
            survivor.relationshipTypes = tokens
            for (const key of ['bankName', 'bankAccountMasked', 'paymentTerms', 'preferredCurrency'] as const) billing[key] = company[key]
            const health = Object.entries(input.customFields).find(([key]) => key.replace(/^cf_/, '') === RELATIONSHIP_HEALTH_LEGACY_CF_KEY)
            const { native } = resolveCompanyRelationshipHealthBridge({
              nativePresent: false, nativeValue: undefined, legacyPresent: health !== undefined, legacyValue: health?.[1],
              storedMirror: survivorBefore.customFields[RELATIONSHIP_HEALTH_LEGACY_CF_KEY], legacyDefinitionPresent: true, allowedLegacyOptions: null,
            })
            if (native.write) applyRelationshipHealth(survivor.entity, native.value)
            em.persist(billing)
            survivor.billing = billing
          }
          survivor.entity.updatedAt = new Date()
          survivor.profile.updatedAt = new Date()
        },
        async () => {
          const refs = await mergeCustomerReferences({ em, ...scope, kind, sourceId: source.entity.id, survivorId: survivor.entity.id,
            survivorLabel: survivor.entity.displayName, primaryAddressId: input.primaryAddressId })
          moved = refs.moved
          droppedEmailSummaries = refs.droppedEmailSummaries
          movedVersion = await readDealMergeMovedVersion(em)
          indexChanges = [
            ...childIndexChanges,
            ...refs.changedAddresses.map((recordId) => ({ entityType: 'customers:customer_address', recordId, ...scope })),
            ...refs.changedDeals.map((recordId) => ({ entityType: 'customers:customer_deal', recordId, ...scope })),
            ...refs.changedPeople.map((recordId) => ({ entityType: 'customers:customer_person_profile', recordId, ...scope })),
          ]
          if (kind === 'company') {
            identifierChanges = await mergeCompanyIdentifiers(
              em, identifierScope(survivor.entity), source.entity.id, (survivor.profile as CustomerCompanyProfile).taxId ?? null, ctx,
            )
          }
          if (kind === 'person') await syncLegacyPrimaryCompanyLink(em, survivor.entity, survivor.profile as CustomerPersonProfile, chosenCompanyId)
        },
        async () => {
          const routing = await (kind === 'person' ? resolvePersonCustomFieldRouting : resolveCompanyCustomFieldRouting)(em, tenantId, organizationId)
          const engine = new DefaultDataEngine(em, ctx.container)
          for (const [entityId, recordId, sourceRecordId] of [[CUSTOMER_ENTITY_ID, survivor.entity.id, source.entity.id], [profileEntityId, survivor.profile.id, source.profile.id]]) {
            const values = Object.fromEntries(Object.entries(input.customFields).filter(([key]) => (routing.get(key.replace(/^cf_/, '')) ?? profileEntityId) === entityId))
            await engine.setCustomFields({ entityId, recordId, ...scope, values: values as Parameters<DataEngine['setCustomFields']>[0]['values'], notify: false })
            await em.nativeDelete(CustomFieldValue, { entityId, recordId: sourceRecordId, ...scope })
          }
          for (const participant of listEntityMergeParticipants(CUSTOMER_ENTITY_ID)) participantResults[participant.id] = await participant.merge(participantInput)
          if (kind === 'person') {
            (source.profile as CustomerPersonProfile).company = null
          } else {
            (source.profile as CustomerCompanyProfile).parentCompanyId = null
          }
          source.entity.deletedAt = new Date()
          source.entity.updatedAt = new Date()
          const now = new Date()
          const mergeNote = buildCustomerMergeNote({
            translate, sourceName: typeof sourceBefore.fields.displayName === 'string' ? sourceBefore.fields.displayName : null, sourceId: source.entity.id,
            survivorBefore, sourceBefore, finalFields: customerMergeFields(survivor),
            requestedCustomFields: input.customFields, participantResults,
          })
          note = em.create(CustomerInteraction, {
            ...scope,
            entity: survivor.entity,
            dealId: null,
            interactionType: 'note',
            title: mergeNote.title,
            body: mergeNote.body,
            bodyFormat: 'text',
            status: INTERACTION_STATUS_COMPLETED,
            occurredAt: now,
            scheduledAt: null,
            authorUserId: normalizeAuthorUserId(null, ctx.auth),
            ownerUserId: null,
            appearanceIcon: null,
            appearanceColor: null,
            source: null,
            pinned: false,
            createdAt: now,
            updatedAt: now,
          })
          em.persist(note)
        },
      ], { transaction: true, label: `customers.${collection}.merge` })
      const engine = ctx.container.resolve('dataEngine') as DataEngine
      for (const [record, action] of [[survivor, 'updated'], [source, 'deleted']] as const) {
        await emitCrudSideEffects({ dataEngine: engine, action, entity: record.entity,
          identifiers: { id: record.profile.id, ...scope }, indexer: { entityType: profileEntityId },
          events: { module: 'customers', entity: kind, persistent: true,
            buildPayload: () => ({ id: record.profile.id, entityId: record.entity.id, ...scope }) },
        })
      }
      for (const { row, action } of identifierChanges) await emitCompanyIdentifierEffects(ctx, engine, row, action)
      await emitCrudSideEffects({
        dataEngine: engine,
        action: 'created',
        entity: note,
        identifiers: { id: note.id, ...scope },
        indexer: { entityType: CUSTOMER_INTERACTION_ENTITY_ID },
        events: {
          module: 'customers',
          entity: 'interaction',
          persistent: true,
          buildPayload: () => ({
            id: note.id,
            ...scope,
            entityId: survivor.entity.id,
            interactionType: note.interactionType,
            status: note.status,
            source: note.source ?? null,
          }),
        },
      })
      for (const result of Object.values(participantResults)) {
        for (const affected of result.affectedRecords ?? []) {
          const identifiers = { id: affected.recordId, ...scope }
          await emitCrudSideEffects({ dataEngine: engine, action: affected.action, entity: identifiers, identifiers,
            indexer: { entityType: affected.entityId, cacheAliases: affected.cacheAliases } })
          for (const alias of affected.cacheAliases ?? []) await invalidateCrudCache(ctx.container, alias, identifiers, tenantId, 'merge')
        }
      }
      for (const resource of ['customers.comment', 'customers.interaction', 'customers.address']) {
        await invalidateCrudCache(ctx.container, resource, scope, tenantId, 'merge')
      }
      await emitQueryIndexUpsertEvents(ctx, [{ entityType: CUSTOMER_ENTITY_ID, recordId: survivor.entity.id, ...scope }, ...indexChanges])
      await emitQueryIndexDeleteEvents(ctx, [{ entityType: CUSTOMER_ENTITY_ID, recordId: source.entity.id, ...scope }])
      if (droppedEmailSummaries > 0) {
        await emitEmailThreadSummaryIndexPurge(em, tryResolve<EmailThreadSummaryEventBus>(ctx.container, 'eventBus') ?? null, scope)
      }
      const movedEffects = { ...scope, moved, movedVersion }
      let queued = false
      if (Object.values(moved).reduce((total, records) => total + records.length, 0) > 32 && hasDealMergeEffectsConsumer() && !ctx.bulkImport && !isReadProjectionAlwaysConsistent()) {
        try { await enqueueDealMergeEffects(movedEffects); queued = true } catch (error) {
          logger.warn('Customer merge effects queue failed', { err: error })
          getTelemetryRuntime()?.reportError(error, { module: 'customers', code: 'customers.merge_effects_queue_failed' })
        }
      }
      if (!queued) markDealMergeEffects(engine, movedEffects)
      try {
        await emitCustomersEvent(kind === 'person' ? 'customers.person.merged' : 'customers.company.merged', {
          id: survivor.entity.id, survivorId: survivor.entity.id, sourceId: source.entity.id, ...scope,
        }, { persistent: true, ...scope })
      } catch (error) {
        logger.warn('Customer merge event emission failed', { err: error })
        getTelemetryRuntime()?.reportError(error, { module: 'customers', code: 'customers.merge_event_failed' })
      }
      return { survivorId: survivor.entity.id, sourceId: source.entity.id, ...scope, participantResults }
    },
    async buildLog({ result }) {
      const { translate } = await resolveTranslations()
      return { replayable: false, resourceKind: `customers.${kind}`, resourceId: result.survivorId,
        relatedResourceKind: `customers.${kind}`, relatedResourceId: result.sourceId,
        tenantId: result.tenantId, organizationId: result.organizationId,
        actionLabel: translate(`customers.${collection}.merge.action`), payload: { ...result },
      }
    },
  }
}

export const mergePeopleCommand = createCustomerMergeCommand('person')
export const mergeCompaniesCommand = createCustomerMergeCommand('company')
registerCommand(mergePeopleCommand)
registerCommand(mergeCompaniesCommand)
