import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  enforceCommandOptimisticLockWithGuards,
  isCommandOptimisticLockEnabled,
  readOptimisticLockExpected,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CustomerSettings, type CustomerAddressFormat } from '../data/entities'
import {
  customerDictionarySortModesUpsertSchema,
  customerFreeMailDomainsUpsertSchema,
  customerSettingsUpsertSchema,
  customerStuckThresholdUpsertSchema,
  type CustomerDictionarySortModesUpsertInput,
  type CustomerFreeMailDomainsUpsertInput,
  type CustomerSettingsUpsertInput,
  type CustomerStuckThresholdUpsertInput,
} from '../data/validators'
import {
  validateFreeMailDomainLists,
  type FreeMailDomainListIssue,
  type FreeMailDomainOverrides,
} from '../lib/freeMailDomains'
import {
  readFreeMailDomainOverrides,
  writeFreeMailDomainOverrides,
} from '../lib/freeMailDomainSettingsStore'
import { ensureOrganizationScope, ensureTenantScope, extractUndoPayload } from './shared'

/**
 * Tenant-scoped settings lookup. `CustomerSettings` carries no encrypted columns today
 * (just enum + int scalars + scope/timestamps), so `findOneWithDecryption` is effectively
 * a passthrough. We use it anyway per the production-code rule in `packages/core/AGENTS.md`
 * § Encryption — the wrapper is mandatory regardless of current encrypted-field count so
 * future GDPR additions don't need a route-level migration. Scope hints are required so the
 * decryption helper can resolve the tenant DEK if any encrypted field is added later.
 */
export async function loadCustomerSettings(
  em: EntityManager,
  params: { tenantId: string; organizationId: string }
): Promise<CustomerSettings | null> {
  return findOneWithDecryption(
    em,
    CustomerSettings,
    {
      tenantId: params.tenantId,
      organizationId: params.organizationId,
    },
    undefined,
    { tenantId: params.tenantId, organizationId: params.organizationId },
  )
}

const saveCustomerSettingsCommand: CommandHandler<
  CustomerSettingsUpsertInput,
  { settingsId: string; addressFormat: CustomerAddressFormat }
> = {
  id: 'customers.settings.save',
  async execute(rawInput, ctx) {
    const input = customerSettingsUpsertSchema.parse(rawInput)
    ensureTenantScope(ctx, input.tenantId)
    ensureOrganizationScope(ctx, input.organizationId)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let settings = await loadCustomerSettings(em, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    })

    if (!settings) {
      settings = em.create(CustomerSettings, {
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        addressFormat: input.addressFormat,
      })
      em.persist(settings)
    } else if (settings.addressFormat !== input.addressFormat) {
      settings.addressFormat = input.addressFormat
      settings.updatedAt = new Date()
    }

    await em.flush()

    return {
      settingsId: settings.id,
      addressFormat: settings.addressFormat,
    }
  },
}

registerCommand(saveCustomerSettingsCommand)

const saveStuckThresholdCommand: CommandHandler<
  CustomerStuckThresholdUpsertInput,
  { settingsId: string; stuckThresholdDays: number }
> = {
  id: 'customers.settings.save_stuck_threshold',
  async execute(rawInput, ctx) {
    const input = customerStuckThresholdUpsertSchema.parse(rawInput)
    ensureTenantScope(ctx, input.tenantId)
    ensureOrganizationScope(ctx, input.organizationId)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let settings = await loadCustomerSettings(em, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    })

    if (!settings) {
      settings = em.create(CustomerSettings, {
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        stuckThresholdDays: input.stuckThresholdDays,
      })
      em.persist(settings)
    } else if (settings.stuckThresholdDays !== input.stuckThresholdDays) {
      settings.stuckThresholdDays = input.stuckThresholdDays
      settings.updatedAt = new Date()
    }

    await em.flush()

    return {
      settingsId: settings.id,
      stuckThresholdDays: settings.stuckThresholdDays,
    }
  },
}

registerCommand(saveStuckThresholdCommand)

const saveDictionarySortModesCommand: CommandHandler<
  CustomerDictionarySortModesUpsertInput,
  { settingsId: string; dictionarySortModes: CustomerDictionarySortModesUpsertInput['dictionarySortModes'] }
> = {
  id: 'customers.settings.save_dictionary_sort_modes',
  async execute(rawInput, ctx) {
    const input = customerDictionarySortModesUpsertSchema.parse(rawInput)
    ensureTenantScope(ctx, input.tenantId)
    ensureOrganizationScope(ctx, input.organizationId)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let settings = await loadCustomerSettings(em, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    })

    if (!settings) {
      settings = em.create(CustomerSettings, {
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        dictionarySortModes: input.dictionarySortModes,
      })
      em.persist(settings)
    } else {
      settings.dictionarySortModes = input.dictionarySortModes
      settings.updatedAt = new Date()
    }

    await em.flush()

    return {
      settingsId: settings.id,
      dictionarySortModes: settings.dictionarySortModes ?? {},
    }
  },
}

registerCommand(saveDictionarySortModesCommand)

export const FREE_MAIL_DOMAINS_RESOURCE_KIND = 'customers.settings.free_mail_domains'

export type FreeMailDomainsSnapshot = {
  tenantId: string
  organizationId: string
  overrides: FreeMailDomainOverrides | null
}

type FreeMailDomainsUndoPayload = {
  before?: FreeMailDomainsSnapshot | null
  after?: FreeMailDomainsSnapshot | null
}

export type SaveFreeMailDomainsResult = {
  tenantId: string
  organizationId: string
  overrides: FreeMailDomainOverrides
}

const FREE_MAIL_DOMAIN_ISSUE_MESSAGES: Record<FreeMailDomainListIssue['code'], { key: string; fallback: string }> = {
  invalid_domain: {
    key: 'customers.settings.freeMailDomains.invalidDomain',
    fallback: 'Enter a valid domain name, for example example.com',
  },
  not_a_default: {
    key: 'customers.settings.freeMailDomains.notADefault',
    fallback: 'Only domains from the default list can be excluded',
  },
}

async function throwFreeMailDomainIssues(issues: FreeMailDomainListIssue[]): Promise<never> {
  const { translate } = await resolveTranslations()
  const fieldErrors: Record<string, string> = {}
  for (const issue of issues) {
    const message = FREE_MAIL_DOMAIN_ISSUE_MESSAGES[issue.code]
    fieldErrors[`${issue.list}.${issue.index}`] = translate(message.key, message.fallback)
  }
  throw new CrudHttpError(400, {
    error: translate('customers.errors.validationFailed', 'Validation failed'),
    fieldErrors,
  })
}

const saveFreeMailDomainsCommand: CommandHandler<CustomerFreeMailDomainsUpsertInput, SaveFreeMailDomainsResult> = {
  id: 'customers.settings.save_free_mail_domains',
  async prepare(rawInput, ctx) {
    const input = customerFreeMailDomainsUpsertSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const overrides = await readFreeMailDomainOverrides(em, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    })
    const before: FreeMailDomainsSnapshot = {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      overrides,
    }
    return { before }
  },
  async execute(rawInput, ctx) {
    const input = customerFreeMailDomainsUpsertSchema.parse(rawInput)
    ensureTenantScope(ctx, input.tenantId)
    ensureOrganizationScope(ctx, input.organizationId)

    const { lists, issues } = validateFreeMailDomainLists({
      additional: input.additional,
      excluded: input.excluded,
    })
    if (issues.length > 0) await throwFreeMailDomainIssues(issues)

    const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const stored = await readFreeMailDomainOverrides(em, scope)

    await enforceCommandOptimisticLockWithGuards(ctx.container, {
      resourceKind: FREE_MAIL_DOMAINS_RESOURCE_KIND,
      resourceId: input.organizationId,
      current: stored?.updatedAt ?? null,
      request: ctx.request ?? null,
    })

    const expectedUpdatedAt = stored !== null && isCommandOptimisticLockEnabled(FREE_MAIL_DOMAINS_RESOURCE_KIND)
      ? readOptimisticLockExpected(ctx.request ?? null)
      : null

    const overrides = await writeFreeMailDomainOverrides(em, {
      ...scope,
      overrides: lists,
      expectedUpdatedAt,
    })

    return { ...scope, overrides }
  },
  captureAfter(_input, result) {
    const after: FreeMailDomainsSnapshot = {
      tenantId: result.tenantId,
      organizationId: result.organizationId,
      overrides: result.overrides,
    }
    return after
  },
  async buildLog({ result, snapshots }) {
    const { translate } = await resolveTranslations()
    const before = (snapshots.before as FreeMailDomainsSnapshot | undefined) ?? null
    const after = (snapshots.after as FreeMailDomainsSnapshot | undefined) ?? null
    return {
      actionLabel: translate('customers.audit.settings.freeMailDomains.save', 'Save free-mail domains'),
      resourceKind: FREE_MAIL_DOMAINS_RESOURCE_KIND,
      resourceId: result.organizationId,
      tenantId: result.tenantId,
      organizationId: result.organizationId,
      snapshotBefore: before,
      snapshotAfter: after,
      payload: {
        undo: { before, after } satisfies FreeMailDomainsUndoPayload,
      },
    }
  },
  async undo({ logEntry, ctx }) {
    const payload = extractUndoPayload<FreeMailDomainsUndoPayload>(logEntry)
    const before = payload?.before ?? null
    if (!before) return
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await writeFreeMailDomainOverrides(em, {
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      overrides: {
        additional: before.overrides?.additional ?? [],
        excluded: before.overrides?.excluded ?? [],
      },
      expectedUpdatedAt: null,
    })
  },
}

registerCommand(saveFreeMailDomainsCommand)
