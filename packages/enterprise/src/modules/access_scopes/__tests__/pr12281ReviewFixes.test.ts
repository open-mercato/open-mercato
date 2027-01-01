/** @jest-environment node */

import { describe, expect, it, jest } from '@jest/globals'
import { asValue, createContainer, type AwilixContainer } from 'awilix'
import {
  ACCESS_SCOPE_QUERY_HOOK_DI_KEY,
  createRecordReadGuard,
  markSystemAuthContext,
} from '@open-mercato/shared/lib/access'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { defineCommandBinding, defineFieldBinding, defineParentBinding, defineRelationshipBinding } from '../lib/declarations'
import { findGrantEscalation, type FeatureReach, type GrantProposal, type GrantorReach } from '../lib/antiEscalation'
import { ACCESS_SCOPE_DEFAULT_MASK } from '../lib/fieldMasks'
import { isFlatRecordPayload, maskChangeSet, projectSiblingPayload } from '../lib/fieldResponses'
import type { FieldPolicyRules } from '../lib/fieldAccess'
import { createDeclaredCommandBefore } from '../lib/recordInterceptors'
import type { AccessScopeEntityBindings } from '../lib/registry'
import {
  canEditAsSingleScopeDraft,
  grantsToScopeDraft,
  hasOutdatedViewOnlyScope,
  isScopeDraftUnchanged,
  scopeDraftToPayloads,
  type ScopeGrantRecord,
} from '../lib/scopeDraft'
import { createAccessScopeFieldHook } from '../services/accessScopeFieldHook'
import { createAccessScopeQueryHook } from '../services/accessScopeQueryHook'
import { EnterpriseRbacService } from '../services/enterpriseRbacService'
import { createFieldWriteBefore, createFieldWriteBeforeUndo } from '../services/fieldWrites'
import {
  assignment,
  createEm,
  createHierarchy,
  grant,
  ORG_A,
  ORG_B,
  organizations as baseOrganizations,
  roleAcl,
  TENANT,
  user,
  type Dataset,
} from './support/rbacFixture'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const ORG_B_CHILD = '20000000-0000-4000-8000-0000000000b1'
const USER = '30000000-0000-4000-8000-000000000001'
const DEAL = 'customers:customer_deal'
const INTERACTION = 'customers:customer_interaction'
const INTERACTION_NO_DEAL = '50000000-0000-4000-8000-000000000001'
const INTERACTION_WITH_DEAL = '50000000-0000-4000-8000-000000000002'
const DEAL_ID = '40000000-0000-4000-8000-000000000001'

function makeDataset(partial: Partial<Dataset> = {}): Dataset {
  return {
    users: [],
    userAcls: [],
    userRoles: [],
    roleAcls: [],
    organizations: baseOrganizations,
    apiKeys: [],
    grants: [],
    ...partial,
  }
}

function makeBindings(entityId: string, partial: Partial<AccessScopeEntityBindings>): AccessScopeEntityBindings {
  return { entityId, restrictions: [], relationship: null, parent: null, fields: [], ...partial }
}

const dealBindings = makeBindings(DEAL, {
  relationship: {
    ...defineRelationshipBinding({
      entityId: DEAL,
      owner: ['owner_user_id'],
      recordFeatures: { read: 'customers.deals.view', write: 'customers.deals.manage' },
    }),
    moduleId: 'access_scopes',
  },
})

const interactionBindings = makeBindings(INTERACTION, {
  parent: {
    ...defineParentBinding({
      entityId: INTERACTION,
      parent: { entityId: DEAL, column: 'deal_id' },
      recordFeatures: { read: 'customers.interactions.view', write: 'customers.interactions.manage' },
    }),
    moduleId: 'access_scopes',
  },
})

describe('PR #12281 review fixes regressions', () => {
  describe('M1: explicit system auth actor bypasses principal ACL check without trusting string prefix', () => {
    it('allows marked system:calendar_sync on create/update while rejecting unmarked spoofed prefix', async () => {
      const data = makeDataset()
      const rbacService = new EnterpriseRbacService(createEm(data), null, createHierarchy(data))
      const hook = createAccessScopeQueryHook({
        resolveRbac: () => rbacService,
        resolveTable: (entityId) => (entityId === DEAL ? 'customer_deals' : 'customer_interactions'),
        bindingsOf: (entityId) => (entityId === DEAL ? dealBindings : entityId === INTERACTION ? interactionBindings : null),
      })
      const container = createContainer() as AwilixContainer
      container.register({
        [ACCESS_SCOPE_QUERY_HOOK_DI_KEY]: asValue(hook),
        rbacService: asValue(rbacService),
      })
      const before = createDeclaredCommandBefore({
        commands: () => new Map([
          ['customers.interactions.create', { ...defineCommandBinding({ entityId: INTERACTION, commandIds: ['customers.interactions.create'] }), moduleId: 'access_scopes' }],
        ]),
        bindingsOf: (entityId) => (entityId === DEAL ? dealBindings : entityId === INTERACTION ? interactionBindings : null),
        createGuard: createRecordReadGuard,
        createWriteGuard: (c, subject) => createRecordReadGuard(c, subject),
        resolveScope: async () => null,
      })

      const trustedSystemAuth = markSystemAuthContext({
        sub: 'system:calendar_sync',
        tenantId: TENANT,
        orgId: ORG_A,
        isSuperAdmin: true,
        roles: ['system'],
      }, 'calendar_sync')
      await expect(before(
        { organizationId: ORG_A },
        { commandId: 'customers.interactions.create', auth: trustedSystemAuth, selectedOrganizationId: ORG_A, container },
      )).resolves.toBeUndefined()

      const spoofedAuth = {
        sub: 'system:calendar_sync',
        tenantId: TENANT,
        orgId: ORG_A,
        isSuperAdmin: true,
        roles: ['system'],
      } as unknown as AuthContext
      await expect(before(
        { organizationId: ORG_A },
        { commandId: 'customers.interactions.create', auth: spoofedAuth, selectedOrganizationId: ORG_A, container },
      )).rejects.toMatchObject({ status: 403 })

      // Field write interceptor also skips marked system actors
      const fieldBefore = createFieldWriteBefore({
        commands: () => new Map([
          ['customers.interactions.create', { ...defineCommandBinding({ entityId: INTERACTION, commandIds: ['customers.interactions.create'] }), moduleId: 'access_scopes' }],
        ]),
        bindingsOf: () => makeBindings(INTERACTION, {
          fields: [{ ...defineFieldBinding({ entityId: INTERACTION, fields: ['title'] }), moduleId: 'test' }],
        }),
        resolveFieldAccess: jest.fn(async () => {
          throw new Error('should not be called for marked system actor')
        }),
        loadTargets: jest.fn(async () => new Map()),
      })
      await expect(fieldBefore(
        { title: 'Sync' },
        { commandId: 'customers.interactions.create', auth: trustedSystemAuth, selectedOrganizationId: ORG_A, container },
      )).resolves.toBeUndefined()
    })
  })

  describe('M2: parent-bound child commands stay inert when deal_id is null and enforce deal read when deal_id is set', () => {
    it('allows user with customers.interactions.manage (no customers.deals.view) when deal_id is null, and denies with 404 when deal_id is set', async () => {
      const interactionUser = '30000000-0000-4000-8000-000000000099'
      const interactionRole = '40000000-0000-4000-8000-000000000099'
      const data = makeDataset({
        users: [user(interactionUser, ORG_A)],
        userRoles: [assignment('ua-int', interactionUser, interactionRole)],
        roleAcls: [roleAcl(interactionRole, ['customers.interactions.manage'], [ORG_A])],
      })
      const rbacService = new EnterpriseRbacService(createEm(data), null, createHierarchy(data))
      const rowsById: Record<string, { id: string; organization_id: string; deal_id: string | null }> = {
        [INTERACTION_NO_DEAL]: { id: INTERACTION_NO_DEAL, organization_id: ORG_A, deal_id: null },
        [INTERACTION_WITH_DEAL]: { id: INTERACTION_WITH_DEAL, organization_id: ORG_A, deal_id: DEAL_ID },
      }
      const queryBuilder = (ids: string[]) => ({
        where: () => queryBuilder(ids),
        execute: async () => ids.map((id) => rowsById[id]).filter(Boolean),
      })
      const em = {
        getMetadata: () => ({
          getAll: () => new Map([
            ['CustomerInteraction', {
              tableName: 'customer_interactions',
              props: [
                { fieldNames: ['id'] },
                { fieldNames: ['organization_id'] },
                { fieldNames: ['tenant_id'] },
                { fieldNames: ['deleted_at'] },
                { fieldNames: ['deal_id'] },
              ],
            }],
          ]),
        }),
        getKysely: () => ({
          selectFrom: () => ({
            select: () => ({
              where: (_col: string, _op: string, val: unknown) => queryBuilder(Array.isArray(val) ? val : [String(val)]),
            }),
          }),
        }),
      }
      const hook = createAccessScopeQueryHook({
        resolveRbac: () => rbacService,
        resolveTable: (entityId) => (entityId === DEAL ? 'customer_deals' : 'customer_interactions'),
        bindingsOf: (entityId) => (entityId === DEAL ? dealBindings : entityId === INTERACTION ? interactionBindings : null),
      })
      const container = createContainer() as AwilixContainer
      container.register({
        [ACCESS_SCOPE_QUERY_HOOK_DI_KEY]: asValue(hook),
        rbacService: asValue(rbacService),
        em: asValue(em),
      })
      const before = createDeclaredCommandBefore({
        commands: () => new Map([
          ['customers.interactions.update', { ...defineCommandBinding({ entityId: INTERACTION, commandIds: ['customers.interactions.update'] }), moduleId: 'access_scopes' }],
        ]),
        bindingsOf: (entityId) => (entityId === DEAL ? dealBindings : entityId === INTERACTION ? interactionBindings : null),
        createGuard: createRecordReadGuard,
        createWriteGuard: (c, subject) => createRecordReadGuard(c, subject),
        resolveScope: async () => null,
      })
      const userAuth = { sub: interactionUser, userId: interactionUser, tenantId: TENANT, orgId: ORG_A } as unknown as AuthContext

      // Interaction without deal succeeds on inert tenant even without customers.deals.view
      await expect(before(
        { id: INTERACTION_NO_DEAL, title: 'Updated' },
        { commandId: 'customers.interactions.update', auth: userAuth, selectedOrganizationId: ORG_A, container },
      )).resolves.toBeUndefined()

      // Interaction linked to a deal still requires customers.deals.view -> 404
      await expect(before(
        { id: INTERACTION_WITH_DEAL, title: 'Updated' },
        { commandId: 'customers.interactions.update', auth: userAuth, selectedOrganizationId: ORG_A, container },
      )).rejects.toMatchObject({ status: 404 })
    })
  })

  describe('M4: anti-escalation blocks includeDescendants when grantor lacks descendant reach', () => {
    it('rejects includeDescendants: true and inherited role orgs when grantor only holds exact org', async () => {
      const exactOnlyReach: GrantorReach = {
        isSuperAdmin: false,
        forFeature: (): FeatureReach => ({
          held: true,
          organizations: [ORG_B],
          expandableOrganizations: [],
          restrictions: {},
        }),
      }
      const expandDescendants = (ids: string[]) => [...ids] // ORG_B currently has no children
      const baseProposal: GrantProposal = {
        subjectKind: 'role_assignment',
        subjectFeatures: ['customers.deals.view'],
        subjectOrganizations: [ORG_B],
        featurePatterns: null,
        organizationIds: [ORG_B],
        includeDescendants: true,
        restrictions: {},
      }
      expect(findGrantEscalation(baseProposal, exactOnlyReach, { expandDescendants })).toEqual({
        reason: 'organization',
        feature: 'customers.deals.view',
        organizationId: ORG_B,
      })
      expect(findGrantEscalation({ ...baseProposal, organizationIds: null, includeDescendants: false }, exactOnlyReach, { expandDescendants })).toEqual({
        reason: 'organization',
        feature: 'customers.deals.view',
        organizationId: ORG_B,
      })
      expect(findGrantEscalation({ ...baseProposal, includeDescendants: false }, exactOnlyReach, { expandDescendants })).toBeNull()

      // Verify EnterpriseRbacService.resolveFeatureExpandableOrganizationScope distinguishes exact vs expanding
      const exactAdmin = '30000000-0000-4000-8000-000000000081'
      const expandingAdmin = '30000000-0000-4000-8000-000000000082'
      const roleId = '40000000-0000-4000-8000-000000000081'
      const data = makeDataset({
        organizations: [
          { id: ORG_B, tenant: TENANT, ancestorIds: [], deletedAt: null },
          { id: ORG_B_CHILD, tenant: TENANT, ancestorIds: [ORG_B], deletedAt: null },
        ],
        users: [user(exactAdmin, ORG_B), user(expandingAdmin, ORG_B)],
        userRoles: [
          assignment('ua-exact', exactAdmin, roleId),
          assignment('ua-expand', expandingAdmin, roleId),
        ],
        roleAcls: [roleAcl(roleId, ['customers.deals.view'], null)],
        grants: [
          grant({
            id: 'g-exact',
            subjectKind: 'role_assignment',
            subjectId: exactAdmin,
            roleId,
            organizationIds: [ORG_B],
            includeDescendants: false,
          }),
          grant({
            id: 'g-expand',
            subjectKind: 'role_assignment',
            subjectId: expandingAdmin,
            roleId,
            organizationIds: [ORG_B],
            includeDescendants: true,
          }),
        ],
      })
      const rbac = new EnterpriseRbacService(createEm(data), null, createHierarchy(data))
      expect((await rbac.resolveFeatureExpandableOrganizationScope(exactAdmin, ['customers.deals.view'], { tenantId: TENANT })).organizations).toEqual([])
      expect((await rbac.resolveFeatureExpandableOrganizationScope(expandingAdmin, ['customers.deals.view'], { tenantId: TENANT })).organizations).toEqual([ORG_B, ORG_B_CHILD])
    })
  })

  describe('M5: owner-bound session API key respects overriding role_assignment and replacesGeneral user grants', () => {
    it('allows session key in ORG_B when role grant is ORG_A and owner assignment grant overrides it to ORG_B', async () => {
      const ownerId = '30000000-0000-4000-8000-000000000071'
      const roleId = '40000000-0000-4000-8000-000000000071'
      const keyId = '50000000-0000-4000-8000-000000000071'
      const data = makeDataset({
        users: [user(ownerId, ORG_B)],
        userRoles: [assignment('ua-owner', ownerId, roleId)],
        roleAcls: [roleAcl(roleId, ['customers.deals.view'], null)],
        apiKeys: [{
          id: keyId,
          tenantId: TENANT,
          organizationId: null,
          rolesJson: [roleId],
          sessionUserId: ownerId,
          actingUserId: null,
          deletedAt: null,
          expiresAt: null,
        }],
        grants: [
          grant({
            id: 'g-role-a',
            subjectKind: 'role',
            subjectId: roleId,
            organizationIds: [ORG_A],
          }),
          grant({
            id: 'g-assign-b',
            subjectKind: 'role_assignment',
            subjectId: ownerId,
            roleId,
            organizationIds: [ORG_B],
          }),
        ],
      })
      const rbac = new EnterpriseRbacService(createEm(data), null, createHierarchy(data))
      const keyPrincipal = `api_key:${keyId}`
      const scope = await rbac.resolveFeatureOrganizationScope(keyPrincipal, ['customers.deals.view'], { tenantId: TENANT })
      expect(scope.organizations).toEqual([ORG_B])
      expect(await rbac.userHasAllFeatures(keyPrincipal, ['customers.deals.view'], { tenantId: TENANT, organizationId: ORG_B })).toBe(true)
      expect(await rbac.userHasAllFeatures(keyPrincipal, ['customers.deals.view'], { tenantId: TENANT, organizationId: ORG_A })).toBe(false)
    })
  })

  describe('M6, M7 & m9: customFields { from, to } audit redaction, undo customBefore/customAfter guard, and case-insensitive UUID detail projection', () => {
    const fieldBindings = makeBindings(DEAL, {
      fields: [{ ...defineFieldBinding({ entityId: DEAL, fields: ['value_amount', 'cf:margin', 'cf:secret'] }), moduleId: 'test' }],
    })
    const policies: FieldPolicyRules[] = [
      { field: 'value_amount', defaultAccess: 'hidden', maskRule: null, revealFeatures: [], editFeatures: [], revealRequiresAction: false },
      { field: 'cf:margin', defaultAccess: 'masked', maskRule: null, revealFeatures: [], editFeatures: [], revealRequiresAction: false },
      { field: 'cf:secret', defaultAccess: 'hidden', maskRule: null, revealFeatures: [], editFeatures: [], revealRequiresAction: false },
    ]

    it('M6: redacts masked and hidden cf: fields nested under customFields.{from,to}', async () => {
      const hook = createAccessScopeFieldHook({
        resolveRbac: () => ({ resolveFeatureOrganizationScope: async () => ({ subjectId: USER, organizations: [] }) }),
        loadPolicies: async () => policies,
        bindingsOf: (entityId) => (entityId === DEAL ? fieldBindings : null),
      })
      const access = await hook.resolveFieldAccess(DEAL, TENANT, {
        kind: 'principal',
        userId: USER,
        tenantId: TENANT,
        requiredFeatures: ['customers.deals.view'],
        effectiveOrganizationId: ORG_A,
      })
      expect(access).not.toBeNull()
      const masked = maskChangeSet(
        {
          customFields: {
            from: { margin: '0.20', secret: 'top-secret', region: 'north' },
            to: { margin: '0.35', secret: 'updated-secret', region: 'south' },
          },
        },
        access!,
        ORG_A,
      )
      expect(masked).toEqual({
        customFields: {
          from: { margin: ACCESS_SCOPE_DEFAULT_MASK, region: 'north' },
          to: { margin: ACCESS_SCOPE_DEFAULT_MASK, region: 'south' },
        },
      })
    })

    it('M7: blocks undo when protected custom field is stored in undo.customBefore / undo.customAfter', async () => {
      const hook = createAccessScopeFieldHook({
        resolveRbac: () => ({ resolveFeatureOrganizationScope: async () => ({ subjectId: USER, organizations: [] }) }),
        loadPolicies: async () => policies,
        bindingsOf: (entityId) => (entityId === DEAL ? fieldBindings : null),
      })
      const beforeUndo = createFieldWriteBeforeUndo({
        commands: () => new Map([
          ['customers.deals.update', { ...defineCommandBinding({ entityId: DEAL, commandIds: ['customers.deals.update'] }), moduleId: 'test' }],
        ]),
        bindingsOf: (entityId) => (entityId === DEAL ? fieldBindings : null),
        resolveFieldAccess: (_c, entityId, tenantId, subject) => hook.resolveFieldAccess(entityId, tenantId, subject),
        loadTargets: async () => new Map([[DEAL_ID, { organizationId: ORG_A, stored: { 'cf:margin': '0.50' } }]]),
      })
      const result = await beforeUndo(
        {
          input: { id: DEAL_ID },
          logEntry: {
            resourceId: DEAL_ID,
            snapshotBefore: { id: DEAL_ID, organizationId: ORG_A },
            snapshotAfter: { id: DEAL_ID, organizationId: ORG_A },
            commandPayload: {
              undo: {
                before: { id: DEAL_ID, organizationId: ORG_A },
                after: { id: DEAL_ID, organizationId: ORG_A },
                customBefore: { margin: '0.20' },
                customAfter: { margin: '0.35' },
              },
            },
          },
        } as never,
        {
          commandId: 'customers.deals.update',
          auth: { sub: USER, userId: USER, tenantId: TENANT, orgId: ORG_A } as unknown as AuthContext,
          selectedOrganizationId: ORG_A,
          container: createContainer(),
        },
      )
      expect(result).toMatchObject({ ok: false, status: 403 })
    })

    it('m9: projects flat and sibling detail payloads when URL recordId has uppercase hex chars', async () => {
      const hook = createAccessScopeFieldHook({
        resolveRbac: () => ({ resolveFeatureOrganizationScope: async () => ({ subjectId: USER, organizations: [] }) }),
        loadPolicies: async () => policies,
        bindingsOf: (entityId) => (entityId === DEAL ? fieldBindings : null),
      })
      const access = await hook.resolveFieldAccess(DEAL, TENANT, {
        kind: 'principal',
        userId: USER,
        tenantId: TENANT,
        requiredFeatures: ['customers.deals.view'],
        effectiveOrganizationId: ORG_A,
      })
      const upperId = DEAL_ID.toUpperCase()
      const flat = { id: DEAL_ID, organizationId: ORG_A, valueAmount: '1250.00', title: 'Deal' }
      expect(isFlatRecordPayload(flat, upperId)).toBe(true)
      const projectedFlat = projectSiblingPayload(flat, upperId, access!)
      expect(projectedFlat).not.toHaveProperty('valueAmount')

      const sibling = { deal: { id: DEAL_ID, organizationId: ORG_A, valueAmount: '1250.00', title: 'Deal' }, customFields: { margin: '0.31' } }
      const projectedSibling = projectSiblingPayload(sibling, upperId, access!)
      expect(projectedSibling.deal).not.toHaveProperty('valueAmount')
      expect(projectedSibling.customFields).toEqual({ margin: ACCESS_SCOPE_DEFAULT_MASK })
    })
  })

  describe('M9: LimitScopeEditor stays editable when role gains or loses .view features', () => {
    function makeGrant(overrides: Partial<ScopeGrantRecord>): ScopeGrantRecord {
      return {
        id: '00000000-0000-4000-8000-000000000001',
        subjectKind: 'role_assignment',
        subjectId: USER,
        featurePatterns: null,
        organizationIds: [ORG_A],
        includeDescendants: true,
        replacesGeneral: false,
        restrictions: {},
        source: 'manual',
        note: null,
        updatedAt: '2026-12-11T10:00:00.000Z',
        ...overrides,
      }
    }

    it('keeps mixed view_edit + view_only editable when a .view feature is gained or lost', () => {
      const editGrant = makeGrant({ id: 'e1', organizationIds: [ORG_A], featurePatterns: null })
      const viewGrant = makeGrant({ id: 'v1', organizationIds: [ORG_B], featurePatterns: ['a.view', 'b.view'] })
      const pair = [editGrant, viewGrant]

      // Role gains c.view
      const gained = ['a.view', 'b.view', 'c.view']
      expect(canEditAsSingleScopeDraft(pair, gained)).toBe(true)
      expect(hasOutdatedViewOnlyScope(pair, gained)).toBe(true)
      const gainedDraft = grantsToScopeDraft(pair, gained)
      expect(gainedDraft.featurePatterns).toEqual([])
      expect(isScopeDraftUnchanged(pair, gainedDraft, gained)).toBe(false)
      expect(scopeDraftToPayloads(gainedDraft, gained)).toEqual([
        { level: 'view_edit', featurePatterns: null, organizationIds: [ORG_A], includeDescendants: true, replacesGeneral: false, restrictions: {} },
        { level: 'view_only', featurePatterns: gained, organizationIds: [ORG_B], includeDescendants: true, replacesGeneral: false, restrictions: {} },
      ])

      // Role loses b.view
      const lost = ['a.view']
      expect(canEditAsSingleScopeDraft(pair, lost)).toBe(true)
      expect(hasOutdatedViewOnlyScope(pair, lost)).toBe(true)
      const lostDraft = grantsToScopeDraft(pair, lost)
      expect(lostDraft.featurePatterns).toEqual([])
      expect(scopeDraftToPayloads(lostDraft, lost)[1]?.featurePatterns).toEqual(['a.view'])
    })

    it('keeps a single view_only grant editable when the role loses a .view feature, while still locking distinct multi-grant rules', () => {
      const singleView = [makeGrant({ id: 'v1', organizationIds: [ORG_B], featurePatterns: ['a.view', 'b.view'] })]
      expect(canEditAsSingleScopeDraft(singleView, ['a.view'])).toBe(true)
      expect(hasOutdatedViewOnlyScope(singleView, ['a.view'])).toBe(true)
      expect(grantsToScopeDraft(singleView, ['a.view']).featurePatterns).toEqual([])

      // Distinct feature rules via API still lock
      const distinct = [
        makeGrant({ id: 'e1', organizationIds: [ORG_A], featurePatterns: ['customers.deals.*'] }),
        makeGrant({ id: 'v1', organizationIds: [ORG_B], featurePatterns: ['sales.orders.view'] }),
      ]
      expect(canEditAsSingleScopeDraft(distinct, ['customers.deals.view', 'sales.orders.view'])).toBe(false)
    })
  })
})
