import { createLogger } from '@open-mercato/shared/lib/logger'
import type {
  RegisterRetentionScheduleResult,
  RetentionScheduleContainer,
  RetentionScheduleTransactionOptions,
} from '@open-mercato/shared/lib/retention/schedule'
import {
  getEnabledModuleIds,
  isModuleEnabled,
} from '@open-mercato/shared/security/enabledModulesRegistry'

const logger = createLogger('configs').child({ component: 'retention-schedules' })

export type EnabledModuleEntry = { id: string }

export interface CoreRetentionScheduleRegistrar {
  readonly moduleId: string
  readonly isEnabled: (enabledModules: readonly EnabledModuleEntry[]) => boolean
  readonly register: (
    container: RetentionScheduleContainer | null | undefined,
    options?: RetentionScheduleTransactionOptions,
  ) => Promise<RegisterRetentionScheduleResult | RegisterRetentionScheduleResult[]>
}

export interface RegisterCoreRetentionSchedulesOptions extends RetentionScheduleTransactionOptions {
  /** Optional enabled-module list override for tests; defaults to `getEnabledModuleIds()`. */
  enabledModuleIds?: Iterable<string>
  /** Optional registrar list override for tests; defaults to `CORE_RETENTION_SCHEDULE_REGISTRARS`. */
  registrars?: readonly CoreRetentionScheduleRegistrar[]
}

export interface RegisterCoreRetentionSchedulesResult {
  registered: RegisterRetentionScheduleResult[]
  skippedModules: string[]
  unavailable: RegisterRetentionScheduleResult[]
}

/**
 * Declarative registry of core module operational retention schedule registrars.
 *
 * Each entry checks module enablement via `isModuleEnabled('<moduleId>', enabledModules)`
 * before dynamically importing only the owning module's `lib/retention` registration helper
 * (never an owner entity). Later GDPR WP7 core modules extend this action by appending
 * an entry here, listing the module in `configs/index.ts` `optionalRequires`, and adding
 * its `configs.optionalRequires.<moduleId>` label in `configs/i18n/*.json`.
 */
export const CORE_RETENTION_SCHEDULE_REGISTRARS: readonly CoreRetentionScheduleRegistrar[] = [
  {
    moduleId: 'auth',
    isEnabled: (enabledModules) => isModuleEnabled('auth', enabledModules),
    register: async (container, options) => {
      const { registerAuthRetentionSchedule } = await import(
        '@open-mercato/core/modules/auth/lib/retention'
      )
      return registerAuthRetentionSchedule(container, options)
    },
  },
  {
    moduleId: 'messages',
    isEnabled: (enabledModules) => isModuleEnabled('messages', enabledModules),
    register: async (container, options) => {
      const { registerMessagesRetentionSchedule } = await import(
        '@open-mercato/core/modules/messages/lib/retention'
      )
      return registerMessagesRetentionSchedule(container, options)
    },
  },
  {
    moduleId: 'customer_accounts',
    isEnabled: (enabledModules) => isModuleEnabled('customer_accounts', enabledModules),
    register: async (container, options) => {
      const { registerCustomerAccountsRetentionSchedules } = await import(
        '@open-mercato/core/modules/customer_accounts/lib/retention'
      )
      return registerCustomerAccountsRetentionSchedules(container, options)
    },
  },
  {
    moduleId: 'integrations',
    isEnabled: (enabledModules) => isModuleEnabled('integrations', enabledModules),
    register: async (container, options) => {
      const { registerIntegrationsRetentionSchedule } = await import(
        '@open-mercato/core/modules/integrations/lib/retention'
      )
      return registerIntegrationsRetentionSchedule(container, options)
    },
  },
  {
    moduleId: 'query_index',
    isEnabled: (enabledModules) => isModuleEnabled('query_index', enabledModules),
    register: async (container, options) => {
      const { registerQueryIndexRetentionSchedule } = await import(
        '@open-mercato/core/modules/query_index/lib/retention'
      )
      return registerQueryIndexRetentionSchedule(container, options)
    },
  },
  {
    moduleId: 'push_notifications',
    isEnabled: (enabledModules) => isModuleEnabled('push_notifications', enabledModules),
    register: async (container, options) => {
      const { registerPushNotificationsRetentionSchedule } = await import(
        '@open-mercato/core/modules/push_notifications/lib/retention'
      )
      return registerPushNotificationsRetentionSchedule(container, options)
    },
  },
  {
    moduleId: 'progress',
    isEnabled: (enabledModules) => isModuleEnabled('progress', enabledModules),
    register: async (container, options) => {
      const { registerProgressRetentionSchedule } = await import(
        '@open-mercato/core/modules/progress/lib/retention'
      )
      return registerProgressRetentionSchedule(container, options)
    },
  },
  {
    moduleId: 'data_sync',
    isEnabled: (enabledModules) => isModuleEnabled('data_sync', enabledModules),
    register: async (container, options) => {
      const { registerDataSyncRetentionSchedule } = await import(
        '@open-mercato/core/modules/data_sync/lib/retention'
      )
      return registerDataSyncRetentionSchedule(container, options)
    },
  },
  {
    moduleId: 'sync_excel',
    isEnabled: (enabledModules) => isModuleEnabled('sync_excel', enabledModules),
    register: async (container, options) => {
      const { registerSyncExcelRetentionSchedule } = await import(
        '@open-mercato/core/modules/sync_excel/lib/retention'
      )
      return registerSyncExcelRetentionSchedule(container, options)
    },
  },
  {
    moduleId: 'business_rules',
    isEnabled: (enabledModules) => isModuleEnabled('business_rules', enabledModules),
    register: async (container, options) => {
      const { registerBusinessRulesRetentionSchedule } = await import(
        '@open-mercato/core/modules/business_rules/lib/retention'
      )
      return registerBusinessRulesRetentionSchedule(container, options)
    },
  },
  {
    moduleId: 'communication_channels',
    isEnabled: (enabledModules) => isModuleEnabled('communication_channels', enabledModules),
    register: async (container, options) => {
      const { registerCommunicationChannelsRetentionSchedule } = await import(
        '@open-mercato/core/modules/communication_channels/lib/retention'
      )
      return registerCommunicationChannelsRetentionSchedule(container, options)
    },
  },
  {
    moduleId: 'payment_gateways',
    isEnabled: (enabledModules) => isModuleEnabled('payment_gateways', enabledModules),
    register: async (container, options) => {
      const { registerPaymentGatewaysRetentionSchedule } = await import(
        '@open-mercato/core/modules/payment_gateways/lib/retention'
      )
      return registerPaymentGatewaysRetentionSchedule(container, options)
    },
  },
  {
    moduleId: 'inbox_ops',
    isEnabled: (enabledModules) => isModuleEnabled('inbox_ops', enabledModules),
    register: async (container, options) => {
      const { registerInboxOpsRetentionSchedule } = await import(
        '@open-mercato/core/modules/inbox_ops/lib/retention'
      )
      return registerInboxOpsRetentionSchedule(container, options)
    },
  },
  {
    moduleId: 'notifications',
    isEnabled: (enabledModules) => isModuleEnabled('notifications', enabledModules),
    register: async (container, options) => {
      const { registerNotificationsRetentionSchedule } = await import(
        '@open-mercato/core/modules/notifications/lib/retention'
      )
      return registerNotificationsRetentionSchedule(container, options)
    },
  },
  {
    moduleId: 'attachments',
    isEnabled: (enabledModules) => isModuleEnabled('attachments', enabledModules),
    register: async (container, options) => {
      const { registerAttachmentsRetentionSchedule } = await import(
        '@open-mercato/core/modules/attachments/lib/retention'
      )
      return registerAttachmentsRetentionSchedule(container, options)
    },
  },
  {
    moduleId: 'forms',
    isEnabled: (enabledModules) => isModuleEnabled('forms', enabledModules),
    register: async (container, options) => {
      const { registerFormsRetentionSchedule } = await import(
        '@open-mercato/core/modules/forms/lib/retention'
      )
      return registerFormsRetentionSchedule(container, options)
    },
  },
]

/**
 * Registers daily system-scoped operational retention schedules for every enabled
 * core module in `CORE_RETENTION_SCHEDULE_REGISTRARS`.
 *
 * - Skips modules absent from `getEnabledModuleIds()` without importing them.
 * - Delegates scheduler availability checks to `@open-mercato/shared/lib/retention/schedule`
 *   so installations without the scheduler module no-op cleanly.
 * - Forwards caller transaction options (`{ em, afterCommit }`) when present.
 * - Preserves administratively disabled schedules because owner registrations omit `isEnabled`.
 */
export async function registerCoreRetentionSchedules(
  container: RetentionScheduleContainer | null | undefined,
  options?: RegisterCoreRetentionSchedulesOptions,
): Promise<RegisterCoreRetentionSchedulesResult> {
  const enabledModules: EnabledModuleEntry[] = Array.from(
    options?.enabledModuleIds ?? getEnabledModuleIds(),
    (id) => ({ id }),
  )
  const registrars = options?.registrars ?? CORE_RETENTION_SCHEDULE_REGISTRARS
  const txOptions: RetentionScheduleTransactionOptions | undefined =
    options?.em || options?.afterCommit
      ? {
          ...(options.em ? { em: options.em } : {}),
          ...(options.afterCommit ? { afterCommit: options.afterCommit } : {}),
        }
      : undefined

  const registered: RegisterRetentionScheduleResult[] = []
  const skippedModules: string[] = []
  const unavailable: RegisterRetentionScheduleResult[] = []

  for (const registrar of registrars) {
    if (!registrar.isEnabled(enabledModules)) {
      skippedModules.push(registrar.moduleId)
      continue
    }
    const raw = await registrar.register(container, txOptions)
    const results = Array.isArray(raw) ? raw : [raw]
    for (const result of results) {
      if (result.registered) {
        registered.push(result)
      } else {
        unavailable.push(result)
      }
    }
  }

  logger.info('Core operational retention schedule registration finished', {
    registeredCount: registered.length,
    registeredKeys: registered.map((item) => item.key),
    skippedModules,
    unavailableCount: unavailable.length,
  })

  return {
    registered,
    skippedModules,
    unavailable,
  }
}
