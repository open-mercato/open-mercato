import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { ModuleConfig } from '@open-mercato/core/modules/configs/data/entities'
import { LedgerAccount } from '@open-mercato/ledger/modules/ledger/data/entities'
import {
  SETTINGS_MODULE_ID,
  assertConfigsEnabled,
  checkSettingsAccountDeletion,
  organizationConfigKey,
  readSettingsSnapshot,
  saveSettings,
  settingsLockKey,
} from '../moduleConfig'

type ConfigRow = {
  id: string
  moduleId: string
  name: string
  valueJson: unknown
  organizationId: string | null
  tenantId: string | null
  createdAt: Date
  updatedAt: Date
}

type AccountRow = { id: string; tenantId: string; organizationId: string; deletedAt: Date | null }

const store: { configs: ConfigRow[]; accounts: AccountRow[] } = { configs: [], accounts: [] }

const mockLock = jest.fn(async (em: unknown, _key: string, fn: (txEm: unknown) => Promise<unknown>) => fn(em))

jest.mock('@open-mercato/shared/lib/db/advisoryLock', () => ({
  withAdvisoryXactLock: (em: unknown, key: string, fn: (txEm: unknown) => Promise<unknown>) => mockLock(em, key, fn),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: async (_em: unknown, entity: unknown, where: Record<string, any>) => {
    if (entity === ModuleConfig) {
      return store.configs
        .filter((row) => row.moduleId === where.moduleId && row.tenantId === where.tenantId && where.name.$in.includes(row.name))
        .map((row) => ({ ...row, updatedAt: new Date(row.updatedAt.getTime()) }))
    }
    if (entity === LedgerAccount) {
      return store.accounts.filter(
        (account) =>
          where.id.$in.includes(account.id) &&
          account.tenantId === where.tenantId &&
          account.organizationId === where.organizationId &&
          account.deletedAt === null,
      )
    }
    return []
  },
}))

const mockIsModuleEnabled = jest.fn()

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  isModuleEnabled: (...args: unknown[]) => mockIsModuleEnabled(...args),
}))

const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ORG_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ORG_B = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const RECEIVABLE = '11111111-1111-4111-8111-111111111111'
const VAT = '22222222-2222-4222-8222-222222222222'
const ROUNDING = '33333333-3333-4333-8333-333333333333'
const FOREIGN = '44444444-4444-4444-8444-444444444444'

const scopeA = { tenantId: TENANT, organizationId: ORG_A }
const scopeB = { tenantId: TENANT, organizationId: ORG_B }
const translate = (_key: string, fallback: string) => fallback

const UPSERT_COLUMNS = 7

function applyUpsert(params: unknown[]) {
  for (let offset = 0; offset < params.length; offset += UPSERT_COLUMNS) {
    const [moduleId, name, valueJson, organizationId, tenantId, createdAt, updatedAt] = params.slice(offset, offset + UPSERT_COLUMNS) as [
      string,
      string,
      string | null,
      string,
      string,
      Date,
      Date,
    ]
    const value = valueJson === null ? null : JSON.parse(valueJson)
    const existing = store.configs.find(
      (row) => row.moduleId === moduleId && row.name === name && row.tenantId === tenantId,
    )
    if (existing) {
      Object.assign(existing, { valueJson: value, organizationId, updatedAt })
    } else {
      store.configs.push({ id: randomUUID(), moduleId, name, valueJson: value, organizationId, tenantId, createdAt, updatedAt })
    }
  }
}

const em = {
  execute: jest.fn(async (_sql: string, params: unknown[]) => {
    applyUpsert(params)
    return []
  }),
  nativeUpdate: jest.fn(),
  insert: jest.fn(),
} as unknown as EntityManager

const input = {
  receivableAccountId: RECEIVABLE,
  vatOutputAccountId: VAT,
  roundingAccountId: null,
  postingEnabled: true,
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.restoreAllMocks()
  store.configs = []
  store.accounts = [
    { id: RECEIVABLE, tenantId: TENANT, organizationId: ORG_A, deletedAt: null },
    { id: VAT, tenantId: TENANT, organizationId: ORG_A, deletedAt: null },
    { id: ROUNDING, tenantId: TENANT, organizationId: ORG_A, deletedAt: null },
    { id: FOREIGN, tenantId: TENANT, organizationId: ORG_B, deletedAt: null },
  ]
})

describe('organizationConfigKey', () => {
  it('qualifies the setting name with the organization', () => {
    expect(organizationConfigKey('postingEnabled', ORG_A)).toBe(`postingEnabled:${ORG_A}`)
    expect(settingsLockKey(scopeA)).toBe(`ledger_invoices:settings:${TENANT}:${ORG_A}`)
  })
})

describe('readSettingsSnapshot', () => {
  it('returns empty values and postingEnabled false before the first save', async () => {
    await expect(readSettingsSnapshot(em, scopeA)).resolves.toEqual({
      receivableAccountId: null,
      vatOutputAccountId: null,
      roundingAccountId: null,
      postingEnabled: false,
      updatedAt: null,
    })
  })
})

describe('saveSettings', () => {
  it('protects accounts used by enabled invoice settings only in their own organization', async () => {
    mockIsModuleEnabled.mockReturnValue(true)
    const saved = await saveSettings(em, scopeA, { ...input, roundingAccountId: ROUNDING }, null, { translate })
    for (const id of [RECEIVABLE, VAT, ROUNDING]) {
      await expect(checkSettingsAccountDeletion(em, scopeA, [id])).rejects.toMatchObject({ status: 409 })
    }
    await expect(checkSettingsAccountDeletion(em, scopeB, [RECEIVABLE])).resolves.toBeUndefined()
    await saveSettings(em, scopeA, { ...input, postingEnabled: false }, saved.updatedAt!.toISOString(), { translate })
    await expect(checkSettingsAccountDeletion(em, scopeA, [RECEIVABLE])).resolves.toBeUndefined()
  })

  it('allows disabling an existing stale selection, but never enabling it or adding invalid account ids', async () => {
    const saved = await saveSettings(em, scopeA, input, null, { translate })
    store.accounts[0].deletedAt = new Date()
    const disabled = { ...input, postingEnabled: false }
    const version = saved.updatedAt!.toISOString()
    await expect(saveSettings(em, scopeA, { ...disabled, vatOutputAccountId: FOREIGN }, version, { translate }))
      .rejects.toMatchObject({ status: 422 })
    const result = await saveSettings(em, scopeA, disabled, version, { translate })
    expect(result.postingEnabled).toBe(false)
    await expect(saveSettings(em, scopeA, input, result.updatedAt!.toISOString(), { translate }))
      .rejects.toMatchObject({ status: 422 })
  })

  it('writes all four values with one timestamp, and a read after the save sees them', async () => {
    const invalidate = jest.fn(async () => undefined)
    const saved = await saveSettings(em, scopeA, input, null, { translate, invalidate })

    expect(mockLock).toHaveBeenCalledWith(em, settingsLockKey(scopeA), expect.any(Function))
    expect(store.configs).toHaveLength(4)
    expect(new Set(store.configs.map((row) => row.updatedAt.getTime())).size).toBe(1)
    expect(store.configs.every((row) => row.moduleId === SETTINGS_MODULE_ID && row.organizationId === ORG_A)).toBe(true)

    const snapshot = await readSettingsSnapshot(em, scopeA)
    expect(snapshot).toEqual({ ...input, updatedAt: saved.updatedAt })
    expect(invalidate.mock.calls.map((call) => call[1])).toEqual([
      `receivableAccountId:${ORG_A}`,
      `vatOutputAccountId:${ORG_A}`,
      `roundingAccountId:${ORG_A}`,
      `postingEnabled:${ORG_A}`,
    ])
  })

  it('writes the four settings with one upsert on the lock transaction, on the first save and on later saves', async () => {
    const execute = em.execute as unknown as jest.Mock
    const first = await saveSettings(em, scopeA, input, null, { translate })
    expect(execute).toHaveBeenCalledTimes(1)
    const [sql, params] = execute.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain('on conflict (module_id, name, tenant_id) where tenant_id is not null')
    expect(params).toHaveLength(4 * UPSERT_COLUMNS)
    const versions = params.filter((param): param is Date => param instanceof Date)
    expect(versions).toHaveLength(8)
    expect(new Set(versions.map((value) => value.getTime())).size).toBe(1)

    execute.mockClear()
    const createdAtBefore = store.configs.map((row) => row.createdAt.getTime())
    const second = await saveSettings(em, scopeA, { ...input, postingEnabled: false }, first.updatedAt!.toISOString(), { translate })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(store.configs).toHaveLength(4)
    expect(store.configs.map((row) => row.createdAt.getTime())).toEqual(createdAtBefore)
    expect(second.updatedAt!.getTime()).toBeGreaterThan(first.updatedAt!.getTime())
    expect((em.nativeUpdate as unknown as jest.Mock)).not.toHaveBeenCalled()
    expect((em.insert as unknown as jest.Mock)).not.toHaveBeenCalled()
  })

  it('keeps each organization apart', async () => {
    await saveSettings(em, scopeA, input, null, { translate })
    await expect(readSettingsSnapshot(em, scopeB)).resolves.toMatchObject({ receivableAccountId: null, postingEnabled: false })
  })

  it('assigns a version strictly greater than the previous one, even within the same millisecond', async () => {
    const fixed = new Date('2026-11-28T12:00:00.000Z').getTime()
    jest.spyOn(Date, 'now').mockReturnValue(fixed)
    const first = await saveSettings(em, scopeA, input, null, { translate })
    const second = await saveSettings(em, scopeA, { ...input, postingEnabled: false }, first.updatedAt!.toISOString(), { translate })
    expect(second.updatedAt!.getTime()).toBe(fixed + 1)
    await expect(readSettingsSnapshot(em, scopeA)).resolves.toMatchObject({ postingEnabled: false, updatedAt: second.updatedAt })
  })

  it('answers 409 for a stale version and writes nothing', async () => {
    const first = await saveSettings(em, scopeA, input, null, { translate })
    await saveSettings(em, scopeA, { ...input, postingEnabled: false }, first.updatedAt!.toISOString(), { translate })
    const before = JSON.stringify(store.configs)
    const invalidate = jest.fn(async () => undefined)

    await expect(
      saveSettings(em, scopeA, { ...input, roundingAccountId: ROUNDING }, first.updatedAt!.toISOString(), { translate, invalidate }),
    ).rejects.toMatchObject({ status: 409 })
    expect(JSON.stringify(store.configs)).toBe(before)
    expect(invalidate).not.toHaveBeenCalled()
  })

  it('answers 409 for a null version once settings exist', async () => {
    await saveSettings(em, scopeA, input, null, { translate })
    await expect(saveSettings(em, scopeA, input, null, { translate })).rejects.toMatchObject({ status: 409 })
  })

  it('answers 422 ACCOUNT_OUT_OF_SCOPE for an account of another organization or a deleted one', async () => {
    await expect(
      saveSettings(em, scopeA, { ...input, vatOutputAccountId: FOREIGN }, null, { translate }),
    ).rejects.toMatchObject({ status: 422, body: expect.objectContaining({ code: 'ACCOUNT_OUT_OF_SCOPE' }) })
    store.accounts = store.accounts.map((account) => (account.id === ROUNDING ? { ...account, deletedAt: new Date() } : account))
    await expect(
      saveSettings(em, scopeA, { ...input, roundingAccountId: ROUNDING }, null, { translate }),
    ).rejects.toMatchObject({ status: 422 })
    expect(store.configs).toHaveLength(0)
  })
})

describe('assertConfigsEnabled', () => {
  const translate = (_key: string, fallback: string) => fallback

  it('passes when the configs module is enabled', () => {
    mockIsModuleEnabled.mockReturnValue(true)
    expect(() => assertConfigsEnabled(translate)).not.toThrow()
    expect(mockIsModuleEnabled).toHaveBeenCalledWith('configs')
  })

  it('throws a 503 SETTINGS_STORAGE_UNAVAILABLE when the configs module is disabled', () => {
    mockIsModuleEnabled.mockReturnValue(false)
    expect(() => assertConfigsEnabled(translate)).toThrow(
      expect.objectContaining({ status: 503, body: expect.objectContaining({ code: 'SETTINGS_STORAGE_UNAVAILABLE' }) }),
    )
  })
})
