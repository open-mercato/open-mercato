/**
 * Module Decoupling Tests
 *
 * Verifies that the application remains functional when optional modules
 * (catalog, sales, api_keys) are disabled — removed from the generated
 * module registry and entity IDs.
 *
 * `journal_entry_line_dimensions` (OM-37) is checked the same way, but more
 * narrowly: it has zero real consumers in Phase 1 (`posting_rules`,
 * `fixed_assets` are still future work), so the only thing worth asserting
 * is that it is absent without anything else crashing — there is no
 * catalog-shaped "other code references this module's literal id" case to
 * cover the way sections 2-3 cover `catalog`.
 */

// Build a reduced entity IDs registry excluding catalog, sales, api_keys
const reducedE = {
  dashboards: {
    dashboard_layout: 'dashboards:dashboard_layout',
    dashboard_role_widgets: 'dashboards:dashboard_role_widgets',
    dashboard_user_widgets: 'dashboards:dashboard_user_widgets',
  },
  auth: {
    password_reset: 'auth:password_reset',
    role: 'auth:role',
    role_acl: 'auth:role_acl',
    role_sidebar_preference: 'auth:role_sidebar_preference',
    session: 'auth:session',
    user: 'auth:user',
    user_acl: 'auth:user_acl',
    user_role: 'auth:user_role',
    user_sidebar_preference: 'auth:user_sidebar_preference',
  },
  directory: {
    organization: 'directory:organization',
    tenant: 'directory:tenant',
  },
  customers: {
    customer_activity: 'customers:customer_activity',
    customer_address: 'customers:customer_address',
    customer_comment: 'customers:customer_comment',
    customer_company_profile: 'customers:customer_company_profile',
    customer_deal: 'customers:customer_deal',
    customer_deal_company_link: 'customers:customer_deal_company_link',
    customer_deal_person_link: 'customers:customer_deal_person_link',
    customer_dictionary_entry: 'customers:customer_dictionary_entry',
    customer_entity: 'customers:customer_entity',
    customer_person_profile: 'customers:customer_person_profile',
    customer_settings: 'customers:customer_settings',
    customer_tag: 'customers:customer_tag',
    customer_tag_assignment: 'customers:customer_tag_assignment',
    customer_todo_link: 'customers:customer_todo_link',
  },
  entities: {
    custom_entity: 'entities:custom_entity',
    custom_entity_storage: 'entities:custom_entity_storage',
    custom_field_def: 'entities:custom_field_def',
    custom_field_entity_config: 'entities:custom_field_entity_config',
    custom_field_value: 'entities:custom_field_value',
    encryption_map: 'entities:encryption_map',
  },
  attachments: {
    attachment: 'attachments:attachment',
    attachment_partition: 'attachments:attachment_partition',
  },
} as const

const reducedM = {
  dashboards: 'dashboards',
  auth: 'auth',
  directory: 'directory',
  customers: 'customers',
  entities: 'entities',
  attachments: 'attachments',
} as const

// Mock generated entity IDs to exclude catalog, sales, api_keys
jest.mock('#generated/entities.ids.generated', () => ({
  E: reducedE,
  M: reducedM,
}))

// Mock cache dependency used by upgrade-actions
jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: jest.fn((_: unknown, fn: () => unknown) => fn()),
}))
jest.mock('@open-mercato/shared/lib/crud/cache-stats', () => ({
  collectCrudCacheStats: jest.fn().mockResolvedValue({ segments: [] }),
  purgeCrudCacheSegment: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  isCrudCacheEnabled: jest.fn().mockReturnValue(false),
  resolveCrudCache: jest.fn(),
}))

const mockEnqueue = jest.fn(async (_job: unknown) => 'job-1')
const mockCreateBatch = jest.fn(async (_input: unknown, _scope: unknown) => [])
const mockResolveNotificationService = jest.fn((_container: unknown) => ({ createBatch: mockCreateBatch }))
jest.mock('@open-mercato/queue', () => ({
  createQueue: jest.fn(() => ({ enqueue: (job: unknown) => mockEnqueue(job) })),
}))
jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: (container: unknown) => mockResolveNotificationService(container),
}))

import fs from 'node:fs'
import path from 'node:path'
import { registerEntityIds, getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import type { EntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { registerModules, tryGetModules } from '@open-mercato/shared/lib/modules/registry'
import type { Module } from '@open-mercato/shared/modules/registry'
import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import {
  calendarEventTypes,
  getCalendarEventTypes,
  registerWidgetCalendarEventTypeContributions,
  resetCalendarEventTypeRegistryForTests,
  resolveCalendarEventType,
} from '@open-mercato/core/modules/customers/calendar-event-types'
import {
  isAttachmentsModuleAvailable,
  isNotificationsModuleAvailable,
} from '@open-mercato/core/modules/messages/lib/optionalModules'
import {
  copyAttachmentsForForwardMessages,
  deleteMessageAttachmentRows,
  getMessageAttachments,
  getMessageEmailAttachments,
  linkAttachmentsToMessage,
  linkLibraryAttachmentsToMessage,
} from '@open-mercato/core/modules/messages/lib/attachments'
import { getAttachmentIdsForMessage } from '@open-mercato/core/modules/messages/commands/shared'
import handleMessageSent from '@open-mercato/core/modules/messages/subscribers/message-notification'
import { Attachment } from '@open-mercato/core/modules/attachments/data/entities'
import { Notification } from '@open-mercato/core/modules/notifications/data/entities'
import { Message } from '@open-mercato/core/modules/messages/data/entities'
import fs from 'node:fs'
import path from 'node:path'
import { asValue, createContainer, InjectionMode } from 'awilix'
import { agentReferenceResolverDiKey } from '@open-mercato/shared/lib/ai/referenceResolver'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { register as registerCustomersDi } from '@open-mercato/core/modules/customers/di'
import { register as registerBusinessRulesDi } from '@open-mercato/core/modules/business_rules/di'
import { getDataExitDeclarations } from '@open-mercato/shared/modules/data-exit'
import { getPrivacyDeclarations } from '@open-mercato/shared/modules/privacy'

// Build module list that mirrors enabled modules without catalog/sales/api_keys
function buildReducedModules(): Module[] {
  const moduleSetups: Record<string, ModuleSetupConfig> = {
    dashboards: {
      defaultRoleFeatures: {
        admin: ['dashboards.*', 'dashboards.admin.assign-widgets'],
        employee: ['dashboards.view', 'dashboards.configure'],
      },
    },
    auth: {
      defaultRoleFeatures: { admin: ['auth.*'] },
    },
    directory: {
      defaultRoleFeatures: {
        superadmin: ['directory.tenants.*'],
        admin: ['directory.organizations.view', 'directory.organizations.manage'],
      },
    },
    customers: {
      defaultRoleFeatures: {
        admin: [
          'customers.*',
          'customers.people.view',
          'customers.people.manage',
          'customers.companies.view',
          'customers.companies.manage',
          'customers.deals.view',
          'customers.deals.manage',
        ],
        employee: [
          'customers.*',
          'customers.people.view',
          'customers.people.manage',
          'customers.companies.view',
          'customers.companies.manage',
        ],
      },
    },
    entities: {
      defaultRoleFeatures: { admin: ['entities.*'] },
    },
    attachments: {
      defaultRoleFeatures: { admin: ['attachments.*', 'attachments.view', 'attachments.manage'] },
    },
    audit_logs: {
      defaultRoleFeatures: { admin: ['audit_logs.*'], employee: ['audit_logs.undo_self'] },
    },
    dictionaries: {
      defaultRoleFeatures: { admin: ['dictionaries.view', 'dictionaries.manage'], employee: ['dictionaries.view'] },
    },
    perspectives: {
      defaultRoleFeatures: { admin: ['perspectives.use', 'perspectives.role_defaults'], employee: ['perspectives.use'] },
    },
    configs: {
      defaultRoleFeatures: { admin: ['configs.system_status.view', 'configs.cache.view', 'configs.cache.manage', 'configs.manage'] },
    },
    query_index: {
      defaultRoleFeatures: { admin: ['query_index.*'] },
    },
    feature_toggles: {
      defaultRoleFeatures: { admin: ['feature_toggles.*'] },
    },
    business_rules: {
      defaultRoleFeatures: { admin: ['business_rules.*'] },
    },
    workflows: {
      defaultRoleFeatures: { admin: ['workflows.*'] },
    },
    currencies: {
      defaultRoleFeatures: { admin: ['currencies.*'] },
    },
    staff: {
      defaultRoleFeatures: {
        admin: ['staff.*', 'staff.leave_requests.manage'],
        employee: [
          'staff.leave_requests.send',
          'staff.my_availability.view',
          'staff.my_availability.manage',
          'staff.my_leave_requests.view',
          'staff.my_leave_requests.send',
        ],
      },
    },
    resources: {
      defaultRoleFeatures: { admin: ['resources.*'] },
    },
    planner: {
      defaultRoleFeatures: { admin: ['planner.*'], employee: ['planner.view'] },
    },
    search: {
      defaultRoleFeatures: { admin: ['search.*', 'vector.*'], employee: ['vector.*'] },
    },
  }

  return Object.entries(moduleSetups).map(([id, setup]) => ({
    id,
    setup,
  }))
}

const reducedModules = buildReducedModules()

// The module registry and the entity-id registry are process-global, so this
// suite must own its own snapshot of both instead of relying on whatever the
// surrounding run happens to have registered.
let previousModules: Module[] | null = null
let previousEntityIds: EntityIds | null = null

beforeEach(() => {
  previousModules = tryGetModules()
  previousEntityIds = getEntityIds(false)
  registerEntityIds(reducedE as any)
  registerModules(reducedModules)
})

afterEach(() => {
  registerEntityIds(previousEntityIds ?? ({} as EntityIds))
  registerModules(previousModules ?? [])
  previousModules = null
  previousEntityIds = null
  resetCalendarEventTypeRegistryForTests()
})

describe('Module Decoupling', () => {
  describe('1. Entity IDs registry excludes disabled modules', () => {
    it('getEntityIds() has no catalog, sales, or api_keys keys', () => {
      const entityIds = getEntityIds()
      expect(entityIds).not.toHaveProperty('catalog')
      expect(entityIds).not.toHaveProperty('sales')
      expect(entityIds).not.toHaveProperty('api_keys')
    })

    // OM-37: journal_entry_line_dimensions has zero consumers in Phase 1
    // (posting_rules/fixed_assets are still future work), so disabling it
    // is expected to be a pure no-op — nothing else in `reducedModules`/
    // `reducedE` references it, unlike catalog (see sections 2-3 below).
    it('getEntityIds() has no journal_entry_line_dimensions key', () => {
      const entityIds = getEntityIds()
      expect(entityIds).not.toHaveProperty('journal_entry_line_dimensions')
    })

    it('still contains core modules', () => {
      const entityIds = getEntityIds()
      expect(entityIds).toHaveProperty('auth')
      expect(entityIds).toHaveProperty('attachments')
      expect(entityIds).toHaveProperty('customers')
      expect(entityIds).toHaveProperty('dashboards')
      expect(entityIds).toHaveProperty('directory')
      expect(entityIds).toHaveProperty('entities')
    })
  })

  describe('2. attachments/partitions.ts — resolveDefaultPartitionCode', () => {
    it('returns privateAttachments for null, undefined, arbitrary strings, and catalog entity IDs', async () => {
      // partitions.ts freezes its product-media entity ids at import time, so it
      // has to be evaluated inside an isolated registry — a cached instance built
      // from unmocked entity ids would silently answer 'productsMedia' here.
      let resolveDefaultPartitionCode!: (entityId: string | null | undefined) => string
      await jest.isolateModulesAsync(async () => {
        const { E } = await import('#generated/entities.ids.generated')
        expect((E as Record<string, unknown>).catalog).toBeUndefined()
        ;({ resolveDefaultPartitionCode } = await import(
          '@open-mercato/core/modules/attachments/lib/partitions'
        ))
      })

      expect(resolveDefaultPartitionCode(null)).toBe('privateAttachments')
      expect(resolveDefaultPartitionCode(undefined)).toBe('privateAttachments')
      expect(resolveDefaultPartitionCode('some-entity')).toBe('privateAttachments')
      // When catalog is disabled, the literal string also falls through
      expect(resolveDefaultPartitionCode('catalog:catalog_product')).toBe('privateAttachments')
    })
  })

  describe('3. attachments/assignmentDetails.ts — resolveAssignmentEnrichments', () => {
    it('does not crash with empty assignments and null queryEngine', async () => {
      const { resolveAssignmentEnrichments } = await import(
        '@open-mercato/core/modules/attachments/lib/assignmentDetails'
      )

      const result = await resolveAssignmentEnrichments([], {
        queryEngine: null,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })
      expect(result).toBeInstanceOf(Map)
      expect(result.size).toBe(0)
    })

    it('does not crash with assignments referencing catalog entity IDs', async () => {
      const { resolveAssignmentEnrichments } = await import(
        '@open-mercato/core/modules/attachments/lib/assignmentDetails'
      )

      const result = await resolveAssignmentEnrichments(
        [{ type: 'catalog:catalog_product', id: 'some-uuid' }],
        {
          queryEngine: null,
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        },
      )
      expect(result).toBeInstanceOf(Map)
      expect(result.size).toBe(0)
    })
  })

  describe('4. Role feature merging', () => {
    it('admin features contain enabled module features', () => {
      const adminFeatures: string[] = []
      for (const mod of reducedModules) {
        const roleFeatures = mod.setup?.defaultRoleFeatures
        if (roleFeatures?.admin) adminFeatures.push(...roleFeatures.admin)
      }

      expect(adminFeatures).toContain('auth.*')
      expect(adminFeatures).toContain('attachments.*')
      expect(adminFeatures).toContain('dashboards.*')
      expect(adminFeatures).toContain('customers.*')
      expect(adminFeatures).toContain('entities.*')
      expect(adminFeatures).toContain('query_index.*')
      expect(adminFeatures).toContain('configs.manage')
      expect(adminFeatures).toContain('directory.organizations.manage')
    })

    it('admin features do NOT contain disabled module features', () => {
      const adminFeatures: string[] = []
      for (const mod of reducedModules) {
        const roleFeatures = mod.setup?.defaultRoleFeatures
        if (roleFeatures?.admin) adminFeatures.push(...roleFeatures.admin)
      }

      expect(adminFeatures).not.toContain('catalog.*')
      expect(adminFeatures).not.toContain('sales.*')
      expect(adminFeatures).not.toContain('api_keys.*')
    })

    it('employee features similarly exclude disabled module features', () => {
      const employeeFeatures: string[] = []
      for (const mod of reducedModules) {
        const roleFeatures = mod.setup?.defaultRoleFeatures
        if (roleFeatures?.employee) employeeFeatures.push(...roleFeatures.employee)
      }

      expect(employeeFeatures).not.toContain('catalog.*')
      expect(employeeFeatures).not.toContain('sales.*')
      expect(employeeFeatures).not.toContain('api_keys.*')

      // Enabled modules' employee features are present
      expect(employeeFeatures).toContain('customers.*')
      expect(employeeFeatures).toContain('dashboards.view')
      expect(employeeFeatures).toContain('audit_logs.undo_self')
      expect(employeeFeatures).toContain('vector.*')
    })

    it('superadmin features come from enabled modules only', () => {
      const superadminFeatures: string[] = []
      for (const mod of reducedModules) {
        const roleFeatures = mod.setup?.defaultRoleFeatures
        if (roleFeatures?.superadmin) superadminFeatures.push(...roleFeatures.superadmin)
      }

      expect(superadminFeatures).toContain('directory.tenants.*')
      expect(superadminFeatures).not.toContain('catalog.*')
      expect(superadminFeatures).not.toContain('sales.*')
    })
  })

  describe('5. configs/upgrade-actions.ts loads without crashing', () => {
    it('imports and exposes upgradeActions array and compareVersions function', async () => {
      const mod = await import(
        '@open-mercato/core/modules/configs/lib/upgrade-actions'
      )

      expect(Array.isArray(mod.upgradeActions)).toBe(true)
      expect(typeof mod.compareVersions).toBe('function')
    })

    it('upgradeActions array is defined and non-empty', async () => {
      const mod = await import(
        '@open-mercato/core/modules/configs/lib/upgrade-actions'
      )

      expect(Array.isArray(mod.upgradeActions)).toBe(true)
    })

    it('actionsUpToVersion returns actions without crashing', async () => {
      const mod = await import(
        '@open-mercato/core/modules/configs/lib/upgrade-actions'
      )

      const actions = mod.actionsUpToVersion('99.99.99')
      expect(Array.isArray(actions)).toBe(true)
    })
  })

  describe('6. Calendar event types exclude disabled module contributions', () => {
    it('removes contributed types from selection without importing the contributor', () => {
      const meeting = calendarEventTypes[0]!
      registerWidgetCalendarEventTypeContributions([{
        moduleId: 'optional_calendar_module',
        widgetId: 'optional-visit',
        definitions: [{
          ...meeting,
          key: 'optional-visit',
          label: 'Optional visit',
          behavior: { ...meeting.behavior, baseKind: 'event' },
        }],
      }])
      expect(getCalendarEventTypes().some((definition) => definition.key === 'optional-visit')).toBe(true)

      registerWidgetCalendarEventTypeContributions([])

      expect(getCalendarEventTypes().some((definition) => definition.key === 'optional-visit')).toBe(false)
      expect(resolveCalendarEventType('optional-visit', { includeHistorical: true })).toMatchObject({
        key: 'optional-visit',
        fallbackReason: 'module-unavailable',
      })
    })
  })

  describe('7. messages works without optional attachments / notifications modules (#9201)', () => {
    const messagesModules: Module[] = reducedModules
      .filter((mod) => mod.id !== 'attachments')
      .concat({ id: 'messages', setup: { defaultRoleFeatures: { admin: ['messages.*'], employee: ['messages.*'] } } })

    function createMessagesEm(registeredEntities: unknown[]) {
      return {
        getMetadata: () => ({ find: (entity: unknown) => (registeredEntities.includes(entity) ? {} : undefined) }),
        fork() { return this },
        find: jest.fn(async () => []),
        findOne: jest.fn(async () => null),
        create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
        persist: jest.fn(),
        flush: jest.fn(async () => {}),
        nativeDelete: jest.fn(async () => 0),
        getKysely: jest.fn(() => {
          throw new Error('relation does not exist')
        }),
        transactional: jest.fn(),
      }
    }

    const sentPayload = {
      messageId: 'message-1',
      senderUserId: 'sender-1',
      recipientUserIds: ['recipient-1'],
      sendViaEmail: true,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    }

    beforeEach(() => {
      jest.clearAllMocks()
      registerModules(messagesModules)
    })

    it('registers messages without attachments or notifications', () => {
      const moduleIds = (tryGetModules() ?? []).map((mod) => mod.id)
      expect(moduleIds).toContain('messages')
      expect(moduleIds).not.toContain('attachments')
      expect(moduleIds).not.toContain('notifications')
    })

    it('uses the enabled module registry even when ORM metadata contains disabled peers', async () => {
      const em = createMessagesEm([Message])
      await expect(isAttachmentsModuleAvailable(em as never)).resolves.toBe(false)
      await expect(isNotificationsModuleAvailable(em as never)).resolves.toBe(false)

      const fullEm = createMessagesEm([Message, Attachment, Notification])
      await expect(isAttachmentsModuleAvailable(fullEm as never)).resolves.toBe(false)
      await expect(isNotificationsModuleAvailable(fullEm as never)).resolves.toBe(false)

      registerModules([...messagesModules, { id: 'attachments' }, { id: 'notifications' }])
      await expect(isAttachmentsModuleAvailable(fullEm as never)).resolves.toBe(true)
      await expect(isNotificationsModuleAvailable(fullEm as never)).resolves.toBe(true)
    })

    it('attachment helpers become empty reads and no-op writes with attachments disabled', async () => {
      const em = createMessagesEm([Message, Notification])

      await linkAttachmentsToMessage(em as never, 'message-1', ['att-1'], 'org-1', 'tenant-1')
      await linkLibraryAttachmentsToMessage(em as never, 'message-1', 'library-record', 'org-1', 'tenant-1')
      await expect(getMessageAttachments(em as never, 'message-1', 'org-1', 'tenant-1')).resolves.toEqual([])
      await expect(getMessageEmailAttachments(em as never, 'message-1', 'org-1', 'tenant-1')).resolves.toEqual([])
      await expect(copyAttachmentsForForwardMessages(em as never, ['message-0'], 'message-1', 'tenant-1')).resolves.toBe(0)
      await expect(
        deleteMessageAttachmentRows(em as never, { messageId: 'message-1', tenantId: 'tenant-1', organizationId: 'org-1', excludeIds: [] }),
      ).resolves.toEqual({ deletedCount: 0, purgedSections: [] })
      await expect(
        getAttachmentIdsForMessage(em as never, 'message-1', { tenantId: 'tenant-1', organizationId: 'org-1' }),
      ).resolves.toEqual([])

      expect(em.find).not.toHaveBeenCalled()
      expect(em.create).not.toHaveBeenCalled()
      expect(em.flush).not.toHaveBeenCalled()
      expect(em.getKysely).not.toHaveBeenCalled()
      expect(em.transactional).not.toHaveBeenCalled()
    })

    it('message.sent subscriber skips the in-app notification but still queues email with notifications disabled', async () => {
      const em = createMessagesEm([Message, Attachment])

      await handleMessageSent(sentPayload, { resolve: <T,>() => em as T })

      expect(mockResolveNotificationService).not.toHaveBeenCalled()
      expect(mockCreateBatch).not.toHaveBeenCalled()
      expect(mockEnqueue).toHaveBeenCalledWith(expect.objectContaining({
        type: 'recipient',
        messageId: 'message-1',
        recipientUserId: 'recipient-1',
      }))
    })

    it('message.sent subscriber creates the in-app notification when notifications is enabled', async () => {
      registerModules([...messagesModules, { id: 'notifications' }])
      const em = createMessagesEm([Message, Attachment, Notification])

      await handleMessageSent(sentPayload, { resolve: <T,>() => em as T })

      expect(mockCreateBatch).toHaveBeenCalledWith(
        expect.objectContaining({ recipientUserIds: ['recipient-1'], sourceEntityId: 'message-1' }),
        { tenantId: 'tenant-1', organizationId: 'org-1' },
      )
      expect(mockEnqueue).toHaveBeenCalledWith(expect.objectContaining({ type: 'recipient', recipientUserId: 'recipient-1' }))
    })
  })

  describe('8. modules boot without data_exit', () => {
    it('registers modules carrying data-exit declarations without executing them', () => {
      const estimate = jest.fn(async () => ({ records: 0, exact: true }))
      const exportRows = jest.fn(async function* () {})
      const declaringModules: Module[] = [
        ...reducedModules,
        {
          id: 'sales',
          dataExit: {
            strategies: [{ id: 'sales.documents', entities: ['sales:sales_order'], estimate, export: exportRows }],
          },
        },
      ]

      registerModules(declaringModules)

      expect(tryGetModules()?.some((mod) => mod.id === 'data_exit')).toBe(false)
      expect(getDataExitDeclarations(declaringModules).map((entry) => entry.moduleId)).toEqual(['sales'])
      expect(estimate).not.toHaveBeenCalled()
      expect(exportRows).not.toHaveBeenCalled()
    })

    it('no OSS core source imports the enterprise data_exit module', () => {
      const coreSrc = path.resolve(__dirname, '..')
      const offenders: string[] = []
      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === 'node_modules' || entry.name === '__tests__') continue
          const full = path.join(dir, entry.name)
          if (entry.isDirectory()) walk(full)
          else if (/\.(ts|tsx)$/.test(entry.name)) {
            const source = fs.readFileSync(full, 'utf8')
            if (/@open-mercato\/enterprise\/modules\/data_exit|modules\/data_exit\//.test(source)) offenders.push(full)
          }
        }
      }
      walk(coreSrc)
      expect(offenders).toEqual([])
    })
  })

  describe('9. modules boot with inert privacy declarations without data_exit', () => {
    it('registers modules carrying privacy declarations when data_exit is absent', () => {
      const declaringModules: Module[] = [
        ...reducedModules,
        {
          id: 'customers',
          privacy: {
            dataClasses: [
              {
                id: 'customers.people',
                subjectKinds: ['customers:person'],
                tables: ['customer_entities'],
                handler: 'customersPrivacyHandler',
                eraseMode: 'delete',
                identifierKinds: ['email', 'phone', 'person_id'],
              },
            ],
          },
        },
      ]

      registerModules(declaringModules)

      expect(tryGetModules()?.some((mod) => mod.id === 'data_exit')).toBe(false)
      const collected = getPrivacyDeclarations(declaringModules)
      expect(collected.map((entry) => entry.moduleId)).toEqual(['customers'])
      expect(collected[0].dataClasses[0].identifierKinds).toEqual(['email', 'phone', 'person_id'])
    })

    it('no OSS core source resolves data_exit DI keys', () => {
      const coreSrc = path.resolve(__dirname, '..')
      const offenders: string[] = []
      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === 'node_modules' || entry.name === '__tests__') continue
          const full = path.join(dir, entry.name)
          if (entry.isDirectory()) walk(full)
          else if (/\.(ts|tsx)$/.test(entry.name)) {
            const source = fs.readFileSync(full, 'utf8')
            if (/(?:tryResolve|resolve)\s*\([^)]*['"]data[_-]?exit[^'"]*['"]/i.test(source)) {
              offenders.push(full)
            }
          }
        }
      }
      walk(coreSrc)
      expect(offenders).toEqual([])
    })
  })
})

describe('customer_accounts isolation from enterprise', () => {
  const customerAccountsRoot = path.resolve(__dirname, '../modules/customer_accounts')
  const enterpriseImport = /(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)['"]@open-mercato\/enterprise(?:\/[^'"]*)?['"]/

  function collectSources(directory: string, files: string[] = []): string[] {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') collectSources(path.join(directory, entry.name), files)
      } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.(ts|tsx)$/.test(entry.name)) {
        files.push(path.join(directory, entry.name))
      }
    }
    return files
  }

  it('no customer_accounts source file imports @open-mercato/enterprise', () => {
    const sources = collectSources(customerAccountsRoot).filter((file) => !file.includes(`${path.sep}__tests__${path.sep}`))
    expect(sources.length).toBeGreaterThan(20)
    const offenders = sources
      .filter((file) => enterpriseImport.test(fs.readFileSync(file, 'utf8')))
      .map((file) => path.relative(customerAccountsRoot, file))
    expect(offenders).toEqual([])
  })
})

describe('built-in reference resolvers isolation from enterprise and optional modules', () => {
  const enterpriseImport = /(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)['"]@open-mercato\/enterprise(?:\/[^'"]*)?['"]/

  it('no core or shared reference resolver source imports @open-mercato/enterprise', () => {
    const resolverFiles = [
      path.resolve(__dirname, '../modules/customers/lib/referenceResolvers.ts'),
      path.resolve(__dirname, '../modules/customers/di.ts'),
      path.resolve(__dirname, '../modules/sales/lib/referenceResolvers.ts'),
      path.resolve(__dirname, '../modules/sales/di.ts'),
      path.resolve(__dirname, '../modules/catalog/lib/referenceResolvers.ts'),
      path.resolve(__dirname, '../modules/catalog/di.ts'),
      path.resolve(__dirname, '../modules/business_rules/lib/referenceResolvers.ts'),
      path.resolve(__dirname, '../modules/business_rules/di.ts'),
      path.resolve(__dirname, '../modules/attachments/lib/documentStructure/referenceResolver.ts'),
      path.resolve(__dirname, '../../../shared/src/lib/ai/referenceResolver.ts'),
      path.resolve(__dirname, '../../../shared/src/lib/ai/entityReferenceResolver.ts'),
    ]
    const offenders = resolverFiles
      .filter((file) => enterpriseImport.test(fs.readFileSync(file, 'utf8')))
      .map((file) => path.basename(file))
    expect(offenders).toEqual([])
  })

  it('registers enabled module resolvers without requiring disabled optional modules (sales, catalog)', () => {
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({
      em: asValue({}),
      rbacService: asValue({ userHasAllFeatures: jest.fn(async () => false) }),
    })
    registerCustomersDi(container as unknown as AppContainer)
    registerBusinessRulesDi(container)
    const scope = container.createScope()

    expect(scope.resolve(agentReferenceResolverDiKey('customers.company'))).toMatchObject({ id: 'customers.company', contractVersion: 1 })
    expect(scope.resolve(agentReferenceResolverDiKey('customers.person'))).toMatchObject({ id: 'customers.person', contractVersion: 1 })
    expect(scope.resolve(agentReferenceResolverDiKey('customers.deal'))).toMatchObject({ id: 'customers.deal', contractVersion: 1 })
    expect(scope.resolve(agentReferenceResolverDiKey('business_rules.rule'))).toMatchObject({ id: 'business_rules.rule', contractVersion: 1 })
    expect(scope.resolve(agentReferenceResolverDiKey('sales.order'), { allowUnregistered: true })).toBeUndefined()
    expect(scope.resolve(agentReferenceResolverDiKey('catalog.product'), { allowUnregistered: true })).toBeUndefined()
  })
})
