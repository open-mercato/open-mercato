import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import { ModuleConfig } from '@open-mercato/core/modules/configs/data/entities'
import { LedgerAccount } from '@open-mercato/ledger/modules/ledger/data/entities'
import { withAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { buildOptimisticLockConflictBody } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { conflict, CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'

export const SETTINGS_MODULE_ID = 'ledger_invoices'
export const SETTINGS_RESOURCE_KIND = 'ledger_invoices.settings'

export const SETTINGS_KEY_NAMES = [
  'receivableAccountId',
  'vatOutputAccountId',
  'roundingAccountId',
  'postingEnabled',
] as const

export type SettingsKeyName = (typeof SETTINGS_KEY_NAMES)[number]

export type SettingsScope = {
  tenantId: string
  organizationId: string
}

export type SalesInvoiceGlPostingSettings = {
  receivableAccountId: string | null
  vatOutputAccountId: string | null
  roundingAccountId: string | null
  postingEnabled: boolean
  updatedAt: Date | null
}

export type SalesInvoiceGlPostingSettingsInput = {
  receivableAccountId: string
  vatOutputAccountId: string
  roundingAccountId: string | null
  postingEnabled: boolean
}

export type ModuleConfigInvalidator = (moduleId: string, name: string, scope: SettingsScope) => Promise<void>

export type ModuleConfigCacheInvalidator = { invalidate: ModuleConfigInvalidator }

export function assertConfigsEnabled(translate: (key: string, fallback: string) => string): void {
  if (isModuleEnabled('configs')) return
  throw new CrudHttpError(503, {
    error: translate(
      'ledger_invoices.errors.settingsStorageUnavailable',
      'Posting settings cannot be stored because the configs module is disabled.',
    ),
    code: 'SETTINGS_STORAGE_UNAVAILABLE',
  })
}

export type SaveSettingsOptions = {
  translate: (key: string, fallback: string) => string
  invalidate?: ModuleConfigInvalidator
}

/**
 * Builds the organization-qualified `ModuleConfig.name` for one setting.
 * `ModuleConfigService` keys rows by module, name and tenant only, so the
 * organization is part of the name to keep each organization's values apart.
 */
export function organizationConfigKey(name: SettingsKeyName, organizationId: string): string {
  return `${name}:${organizationId}`
}

export function settingsLockKey(scope: SettingsScope): string {
  return `${SETTINGS_MODULE_ID}:settings:${scope.tenantId}:${scope.organizationId}`
}

function qualifiedNames(organizationId: string): string[] {
  return SETTINGS_KEY_NAMES.map((name) => organizationConfigKey(name, organizationId))
}

async function loadSettingsRows(em: EntityManager, scope: SettingsScope): Promise<ModuleConfig[]> {
  return findWithDecryption(
    em,
    ModuleConfig,
    {
      moduleId: SETTINGS_MODULE_ID,
      tenantId: scope.tenantId,
      name: { $in: qualifiedNames(scope.organizationId) },
    },
    undefined,
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function toSettings(rows: ModuleConfig[], organizationId: string): SalesInvoiceGlPostingSettings {
  const byName = new Map(rows.map((row) => [row.name, row]))
  const value = (name: SettingsKeyName) => byName.get(organizationConfigKey(name, organizationId))?.valueJson
  const newest = rows.reduce<Date | null>((latest, row) => {
    const updatedAt = row.updatedAt instanceof Date ? row.updatedAt : null
    if (!updatedAt) return latest
    return !latest || updatedAt.getTime() > latest.getTime() ? updatedAt : latest
  }, null)
  return {
    receivableAccountId: readString(value('receivableAccountId')),
    vatOutputAccountId: readString(value('vatOutputAccountId')),
    roundingAccountId: readString(value('roundingAccountId')),
    postingEnabled: value('postingEnabled') === true,
    updatedAt: newest,
  }
}

/**
 * Reads the organization's four settings in one scoped query, so a caller
 * (the settings route or a posting) sees one committed snapshot.
 */
export async function readSettingsSnapshot(
  em: EntityManager,
  scope: SettingsScope,
): Promise<SalesInvoiceGlPostingSettings> {
  return toSettings(await loadSettingsRows(em, scope), scope.organizationId)
}

export async function checkSettingsAccountDeletion(
  em: EntityManager,
  scope: SettingsScope,
  accountIds: string[],
): Promise<void> {
  if (!isModuleEnabled('configs')) return
  const current = await readSettingsSnapshot(em, scope)
  if (!current.postingEnabled) return
  const references = [current.receivableAccountId, current.vatOutputAccountId, current.roundingAccountId]
  if (references.some((id) => id && accountIds.includes(id.toLowerCase()))) {
    const { translate } = await resolveTranslations()
    throw conflict(translate('ledger_invoices.errors.accountInUse', 'Change the sales invoice posting settings or disable posting before deleting this account.'))
  }
}

async function assertAccountsInScope(
  em: EntityManager,
  scope: SettingsScope,
  input: SalesInvoiceGlPostingSettingsInput,
  translate: SaveSettingsOptions['translate'],
): Promise<void> {
  const requested = [input.receivableAccountId, input.vatOutputAccountId, input.roundingAccountId]
    .filter((id): id is string => typeof id === 'string')
  const unique = Array.from(new Set(requested))
  const found = await findWithDecryption(
    em,
    LedgerAccount,
    { id: { $in: unique }, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
    { fields: ['id'], lockMode: LockMode.PESSIMISTIC_READ, orderBy: { id: 'asc' } },
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  const foundIds = new Set(found.map((account) => account.id))
  if (unique.some((id) => !foundIds.has(id))) {
    throw new CrudHttpError(422, {
      error: translate(
        'ledger_invoices.errors.accountOutOfScope',
        'Each account must be an active ledger account of the selected organization.',
      ),
      code: 'ACCOUNT_OUT_OF_SCOPE',
    })
  }
}

function assertExpectedVersion(current: SalesInvoiceGlPostingSettings, rowCount: number, expected: string | null): void {
  if (expected === null) {
    if (rowCount === 0) return
    const currentIso = current.updatedAt ? current.updatedAt.toISOString() : ''
    throw new CrudHttpError(409, buildOptimisticLockConflictBody(currentIso, ''))
  }
  const expectedTime = Date.parse(expected)
  const currentTime = current.updatedAt ? current.updatedAt.getTime() : Number.NaN
  if (Number.isFinite(expectedTime) && expectedTime === currentTime) return
  throw new CrudHttpError(
    409,
    buildOptimisticLockConflictBody(current.updatedAt ? current.updatedAt.toISOString() : '', expected),
  )
}

function nextVersion(previous: Date | null): Date {
  const now = Date.now()
  const floor = previous ? previous.getTime() + 1 : 0
  return new Date(Math.max(now, floor))
}

function valueFor(name: SettingsKeyName, input: SalesInvoiceGlPostingSettingsInput): unknown {
  return input[name]
}

const UPSERT_ROW_PLACEHOLDERS = '(?, ?, ?::jsonb, ?, ?, ?, ?)'

/**
 * Writes the four settings rows in one statement on the lock transaction
 * (`txEm.execute`, never `getConnection().execute`). It relies on the partial
 * unique index `module_configs_scoped_unique` (`module_id`, `name`,
 * `tenant_id` where `tenant_id` is not null): a missing row is inserted with the
 * version as `created_at` and `updated_at`, an existing row keeps its
 * `created_at` and takes the new value, organization and version.
 */
async function upsertSettingsRows(
  txEm: EntityManager,
  scope: SettingsScope,
  input: SalesInvoiceGlPostingSettingsInput,
  version: Date,
): Promise<void> {
  const params: unknown[] = []
  for (const name of SETTINGS_KEY_NAMES) {
    const value = valueFor(name, input)
    params.push(
      SETTINGS_MODULE_ID,
      organizationConfigKey(name, scope.organizationId),
      value === null || value === undefined ? null : JSON.stringify(value),
      scope.organizationId,
      scope.tenantId,
      version,
      version,
    )
  }
  await txEm.execute(
    `insert into module_configs (module_id, name, value_json, organization_id, tenant_id, created_at, updated_at)
      values ${SETTINGS_KEY_NAMES.map(() => UPSERT_ROW_PLACEHOLDERS).join(', ')}
      on conflict (module_id, name, tenant_id) where tenant_id is not null
      do update set value_json = excluded.value_json,
                    organization_id = excluded.organization_id,
                    updated_at = excluded.updated_at`,
    params,
  )
}

/**
 * Saves the four settings of one organization atomically. Inside a
 * transaction-scoped advisory lock (module, tenant, organization) it reads the
 * rows, compares their newest `updatedAt` with `expectedUpdatedAt` (`null`
 * requires that no row exists yet), validates the accounts and writes all four
 * values with one common timestamp strictly greater than the previous version.
 * The four rows are written by one upsert statement on the transaction, so the
 * entity's `onUpdate` hook cannot replace that timestamp. The four qualified
 * keys are invalidated in `ModuleConfigService` only after the lock transaction
 * has committed.
 */
export async function saveSettings(
  em: EntityManager,
  scope: SettingsScope,
  input: SalesInvoiceGlPostingSettingsInput,
  expectedUpdatedAt: string | null,
  options: SaveSettingsOptions,
): Promise<SalesInvoiceGlPostingSettings> {
  const saved = await withAdvisoryXactLock(em, settingsLockKey(scope), async (txEm) => {
    const rows = await loadSettingsRows(txEm, scope)
    const current = toSettings(rows, scope.organizationId)
    assertExpectedVersion(current, rows.length, expectedUpdatedAt)
    const disablingOnly = !input.postingEnabled &&
      current.receivableAccountId === input.receivableAccountId &&
      current.vatOutputAccountId === input.vatOutputAccountId &&
      current.roundingAccountId === input.roundingAccountId
    if (!disablingOnly) await assertAccountsInScope(txEm, scope, input, options.translate)
    const version = nextVersion(current.updatedAt)
    await upsertSettingsRows(txEm, scope, input, version)
    return { ...input, updatedAt: version }
  })
  if (options.invalidate) {
    for (const name of SETTINGS_KEY_NAMES) {
      await options.invalidate(SETTINGS_MODULE_ID, organizationConfigKey(name, scope.organizationId), scope)
    }
  }
  return saved
}
