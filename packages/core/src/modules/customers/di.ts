import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { readAttachmentParentFeature } from './lib/attachment-parent-feature'
import { customerAttachmentAssignmentLinks } from './lib/attachment-assignment-links'
import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import { asValue } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { relationOptionAccessKey, type RelationOptionAccess } from '@open-mercato/shared/lib/query/relationOptionAccess'
import type { OptimisticLockCurrentReader } from '@open-mercato/shared/lib/crud/optimistic-lock'
import { registerOptimisticLockReaders } from '@open-mercato/shared/lib/crud/optimistic-lock-store'
import { registerPrivacyEntitySubjectLink } from '@open-mercato/shared/modules/privacy'
import { registerOutboundPolicy } from '../messages/lib/outboundPolicy'
import { crmOutreachOutboundPolicy } from './lib/outreachSuppression'
import { createCalendarEventTypeRegistry } from './calendar-event-types'
import { resolveCatalogEventType, resolveScopedCalendarEventTypes } from './lib/calendar/eventTypeResolver'
import type { OrganizationHierarchyService } from '@open-mercato/shared/lib/auth/principal-service'
import { CustomerEntity, CustomerAddress, CustomerInteraction, CustomerPersonProfile } from './data/entities'
import { loadCustomerAuditRedactionContext, redactCustomerAuditEntry } from './lib/auditRedaction'
import { createCustomersEmailThreadSummaryPrivacyHandler } from './lib/emailThreadSummaryPrivacy'
import type { EmailThreadSummaryEventBus } from './lib/emailThreadSummaryStore'
import { createCustomersPrivacyHandler, customerPersonProfilePrivacyLink } from './lib/privacy'
import type { AttachmentService } from '../attachments/lib/attachment-service'
import type { CacheStrategy } from '@open-mercato/cache'
import { createInboundEmailContactLookup } from './lib/findPeopleByAddresses'
import { createCustomerPersonEmailMatcher } from './lib/personEmailMatcher'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { CUSTOMER_INTERACTION_ENTITY_ID } from './lib/interactionCompatibility'
import { createCustomerInteractionAccess } from './lib/interactionAccess'
import { listGrantsForViewer, listSharedChannelIds } from './lib/conversationShares'
import { buildEmailVisibilityQueryFilter } from './lib/visibilityFilter'
import { customerInteractionReader } from './services/customerInteractionReader'
import { customerReferenceReader } from './services/customerReferenceReader'
import { customerAnalyticsFixtures } from './seed/analytics-fixtures'
import { ACCESS_SCOPE_FIELD_HOOK_DI_KEY, ACCESS_SCOPE_QUERY_HOOK_DI_KEY } from '@open-mercato/shared/lib/access/types'
import { createRecordAccessFixtureHooks, isRecordAccessFixtureEnabled } from './lib/testing/recordAccessFixture'
import { agentReferenceResolverDiKey } from '@open-mercato/shared/lib/ai/referenceResolver'
import type { ReferenceResolverRbacService } from '@open-mercato/shared/lib/ai/entityReferenceResolver'
import {
  createCustomerCompanyReferenceResolver,
  createCustomerDealReferenceResolver,
  createCustomerPersonReferenceResolver,
  CUSTOMER_COMPANY_REFERENCE_RESOLVER_ID,
  CUSTOMER_DEAL_REFERENCE_RESOLVER_ID,
  CUSTOMER_PERSON_REFERENCE_RESOLVER_ID,
} from './lib/referenceResolvers'

const RESOURCE_KIND_COMPANY = 'customers.company'
// The CRUD factory derives resourceKind via singularize-the-second-segment of
// the commandId. For `customers.companies.update` it produces 'customers.company'.
// For `customers.people.update` it does NOT singularize 'people' → 'person' (the
// irregular plural is preserved), so the runtime resourceKind is
// 'customers.people'. We register the reader under BOTH names so the
// env opt-in entry can use either form (`customers.person` per spec or
// `customers.people` matching the factory's derivation).
const RESOURCE_KIND_PERSON = 'customers.person'
const RESOURCE_KIND_PEOPLE = 'customers.people'

const readCustomerCompanyUpdatedAt: OptimisticLockCurrentReader = async (
  em: EntityManager,
  { resourceId, tenantId, organizationId },
) => {
  const row = await em.findOne(
    CustomerEntity,
    {
      id: resourceId,
      tenantId,
      ...(organizationId ? { organizationId } : {}),
      kind: 'company',
      deletedAt: null,
    },
    { fields: ['updatedAt'] as const },
  )
  return row?.updatedAt instanceof Date ? row.updatedAt.toISOString() : null
}

const readCustomerPersonUpdatedAt: OptimisticLockCurrentReader = async (
  em: EntityManager,
  { resourceId, tenantId, organizationId },
) => {
  const row = await em.findOne(
    CustomerEntity,
    {
      id: resourceId,
      tenantId,
      ...(organizationId ? { organizationId } : {}),
      kind: 'person',
      deletedAt: null,
    },
    { fields: ['updatedAt'] as const },
  )
  return row?.updatedAt instanceof Date ? row.updatedAt.toISOString() : null
}

// Hand-wired readers must register at module-load time so they LAND BEFORE
// the factory's `registerOptimisticLockReaderIfAbsent` calls in
// `makeCrudRoute`. The discriminator (`kind: 'company' | 'person'`) cannot
// be expressed by the generic auto-reader because both kinds share the
// `customer_entities` polymorphic table. Registered unconditionally — the
// guard's mode check short-circuits when `OM_OPTIMISTIC_LOCK=off`.
registerOptimisticLockReaders({
  [RESOURCE_KIND_COMPANY]: readCustomerCompanyUpdatedAt,
  [RESOURCE_KIND_PERSON]: readCustomerPersonUpdatedAt,
  [RESOURCE_KIND_PEOPLE]: readCustomerPersonUpdatedAt,
})

registerPrivacyEntitySubjectLink(customerPersonProfilePrivacyLink)
if (!hasEnabledModulesRegistry() || isModuleEnabled('messages')) registerOutboundPolicy(crmOutreachOutboundPolicy)

const calendarEventTypeRegistry = createCalendarEventTypeRegistry()

const interactionRelationAccess: RelationOptionAccess = async ({ auth, container, tenantId, organizationId }) => {
  const em = container.resolve<EntityManager>('em')
  const viewerUserId = auth.isApiKey ? null : auth.sub
  const scope = { tenantId, organizationId }
  const [sharedConversations, sharedChannelIds] = await Promise.all([
    listGrantsForViewer(em, scope, viewerUserId),
    listSharedChannelIds(em, scope, viewerUserId),
  ])
  return {
    filters: buildEmailVisibilityQueryFilter({
      currentUserId: viewerUserId,
      userFeatures: undefined,
      sharedConversations,
      sharedChannelIds,
    }),
  }
}

export function register(container: AppContainer) {
  registerPrivacyEntitySubjectLink(customerPersonProfilePrivacyLink)
  if (!hasEnabledModulesRegistry() || isModuleEnabled('messages')) registerOutboundPolicy(crmOutreachOutboundPolicy)
  container.register({
    'attachmentParentFeature.customers': asValue(readAttachmentParentFeature),
    customerAnalyticsFixtures: asValue(customerAnalyticsFixtures),
    'attachmentAssignmentLinks.customers': asValue(customerAttachmentAssignmentLinks),
    customerReferenceReader: asValue(customerReferenceReader),
    customerInteractionReader: asValue(customerInteractionReader),
    CustomerEntity: asValue(CustomerEntity),
    CustomerAddress: asValue(CustomerAddress),
    CustomerInteraction: asValue(CustomerInteraction),
    [relationOptionAccessKey(CUSTOMER_INTERACTION_ENTITY_ID)]: asValue(interactionRelationAccess),
    inboundEmailContactLookup: asScopedService((container) =>
      createInboundEmailContactLookup(
        container.resolve<EntityManager>('em'),
        container.resolve<TenantDataEncryptionService>('tenantEncryptionService', { allowUnregistered: true }),
      ),
    ),
    customerPersonEmailMatcher: asScopedService((container) =>
      createCustomerPersonEmailMatcher(container.resolve<EntityManager>('em')),
    ),
    customerInteractionAccess: asScopedService((container) =>
      createCustomerInteractionAccess(
        container.resolve<EntityManager>('em'),
        container.resolve<OrganizationHierarchyService>('organizationHierarchyService', { allowUnregistered: true }) ?? null,
        async ({ tenantId, organizationId, userId, interactionId }) => {
          if (!userId) return false
          const guard = resolveRouteRecordReadGuard(container, {
            auth: { sub: userId, tenantId, orgId: organizationId },
            requiredFeatures: ['customers.interactions.view'],
            effectiveOrganizationId: organizationId,
          })
          return guard.canRead(CUSTOMER_INTERACTION_ENTITY_ID, interactionId)
        },
      ),
    ),
    calendarEventTypeRegistry: asValue(calendarEventTypeRegistry),
    calendarEventTypeCatalogService: asScopedService((container) => ({
      async resolveBehavior(input: { tenantId: string; organizationId: string; key: string }) {
        const hierarchy = container.resolve('organizationHierarchyService') as OrganizationHierarchyService
        const ancestors = await hierarchy.resolveAncestorIds({ tenantId: input.tenantId, organizationId: input.organizationId })
        if (ancestors === null) throw new Error('[internal] Calendar organization not found')
        const em = container.resolve('em') as EntityManager
        const catalog = await resolveScopedCalendarEventTypes({
          em,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          readableOrganizationIds: [input.organizationId, ...ancestors.slice().reverse()],
        })
        return resolveCatalogEventType(catalog, input.key)?.behavior ?? null
      },
    })),
    // Registers this module's implementation of `audit_logs`'s generic
    // `ActionLogRedactionProvider` extension point (see
    // `audit_logs/lib/actionLogRedaction.ts`). The optional consumer
    // (`customers`) owns this glue and resolves the peer's generic DI key —
    // `audit_logs` never imports, resolves, or names `customers` (see
    // `packages/core/AGENTS.md` § Cross-Module Coupling).
    actionLogRedactionProvider: asValue({
      loadContext: loadCustomerAuditRedactionContext,
      redactEntry: redactCustomerAuditEntry,
    }),
    customersEmailThreadSummaryPrivacyHandler: asScopedService((container) =>
      createCustomersEmailThreadSummaryPrivacyHandler(
        container.resolve<EntityManager>('em'),
        () => container.resolve<EmailThreadSummaryEventBus>('eventBus', { allowUnregistered: true }) ?? null,
      ),
    ),
    customersPrivacyHandler: asScopedService((container) =>
      createCustomersPrivacyHandler(
        container.resolve<EntityManager>('em'),
        container.resolve<AttachmentService>('attachmentService', { allowUnregistered: true }) ?? null,
        container.resolve<CacheStrategy>('cache', { allowUnregistered: true }) ?? null,
      ),
    ),
    customerPersonLookupService: asScopedService((container) => {
      const em = container.resolve<EntityManager>('em')
      return {
        async getProfileIds(
          scope: { tenantId: string; organizationId?: string },
          personEntityIds: readonly string[],
        ): Promise<ReadonlyMap<string, string>> {
          if (!scope.tenantId || personEntityIds.length === 0) return new Map()
          const profiles = await em.find(
            CustomerPersonProfile,
            {
              tenantId: scope.tenantId,
              ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
              entity: { $in: [...personEntityIds] },
            },
            { fields: ['id', 'entity'] as const },
          )
          return new Map(profiles.map((profile) => [profile.entity.id, profile.id]))
        },
        async getProfileId(
          scope: { tenantId: string; organizationId?: string },
          personEntityId: string,
        ): Promise<string | null> {
          if (!scope.tenantId || !personEntityId) return null
          const profile = await em.findOne(
            CustomerPersonProfile,
            {
              tenantId: scope.tenantId,
              ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
              entity: personEntityId,
            },
            { fields: ['id'] as const },
          )
          return profile?.id ?? null
        },
      }
    }),
    [agentReferenceResolverDiKey(CUSTOMER_COMPANY_REFERENCE_RESOLVER_ID)]: asScopedService((container) =>
      createCustomerCompanyReferenceResolver(
        container.resolve<EntityManager>('em'),
        container.resolve<ReferenceResolverRbacService>('rbacService', { allowUnregistered: true }) ?? null,
      ),
    ),
    [agentReferenceResolverDiKey(CUSTOMER_PERSON_REFERENCE_RESOLVER_ID)]: asScopedService((container) =>
      createCustomerPersonReferenceResolver(
        container.resolve<EntityManager>('em'),
        container.resolve<ReferenceResolverRbacService>('rbacService', { allowUnregistered: true }) ?? null,
      ),
    ),
    [agentReferenceResolverDiKey(CUSTOMER_DEAL_REFERENCE_RESOLVER_ID)]: asScopedService((container) =>
      createCustomerDealReferenceResolver(
        container.resolve<EntityManager>('em'),
        container.resolve<ReferenceResolverRbacService>('rbacService', { allowUnregistered: true }) ?? null,
      ),
    ),
  })
  if (isRecordAccessFixtureEnabled()) registerRecordAccessFixture(container)
  // `crudMutationGuardService` is registered platform-wide in the shared
  // DI bootstrap (`packages/shared/src/lib/di/container.ts`). It already
  // resolves the hand-wired readers above from the global store, so this
  // module no longer needs its own DI binding.
}

function registerRecordAccessFixture(container: AppContainer) {
  container.register({
    [ACCESS_SCOPE_QUERY_HOOK_DI_KEY]: asScopedService((scope) =>
      createRecordAccessFixtureHooks(() => scope.resolve<EntityManager>('em')).queryHook,
    ),
    [ACCESS_SCOPE_FIELD_HOOK_DI_KEY]: asScopedService((scope) =>
      createRecordAccessFixtureHooks(() => scope.resolve<EntityManager>('em')).fieldHook,
    ),
  })
}

defineProcessDiRegistrar(register)
