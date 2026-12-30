import { getCurrentCacheTenant } from '@open-mercato/cache'
import { commandRegistry, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import '../dateLocale'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (key: string) => `t:${key}` })),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '44444444-4444-4444-8444-444444444444'

const getRecordMock = jest.fn()
const setValueMock = jest.fn()
const invalidateMock = jest.fn()
const resolveFeatureOrgAccessWithEmMock = jest.fn()

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'moduleConfigService') {
      return {
        getRecord: (...args: unknown[]) => getRecordMock(...args),
        setValue: (...args: unknown[]) => setValueMock(...args),
        invalidate: (...args: unknown[]) => invalidateMock(...args),
      }
    }
    if (name === 'rbacService') {
      return {
        resolveFeatureOrganizationAccessWithEntityManager: (...args: unknown[]) =>
          resolveFeatureOrgAccessWithEmMock(...args),
        resolveFeatureOrganizationAccess: async () => ({ unrestricted: true, filterOrganizationIds: () => [] }),
      }
    }
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

const ctx = {
  container,
  auth: { tenantId, sub: 'user-1', orgId: null },
  organizationScope: null,
  selectedOrganizationId: null,
  organizationIds: null,
} as unknown as CommandRuntimeContext

const empty = { locale: null, dateFormat: null, dateTimeFormat: null, timeFormat: null, timeZone: null, firstDayOfWeek: null }
const previous = { ...empty, timeZone: 'Europe/Warsaw', dateFormat: 'dd.MM.yyyy' }
const next = { ...empty, timeZone: 'Asia/Tokyo', firstDayOfWeek: 0 as const }

function handler() {
  const found = commandRegistry.get('configs.date_locale.update')
  if (!found) throw new Error('command not registered')
  return found
}

describe('configs.date_locale.update command', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    getRecordMock.mockResolvedValue({ value: previous, source: 'tenant', updatedAt: '2026-11-01T10:00:00.000Z' })
    setValueMock.mockResolvedValue(null)
  })

  it('writes the settings and logs the previous and new values for undo', async () => {
    const command = handler()
    const input = { tenantId, settings: next }
    const prepared = await command.prepare!(input, ctx)
    const result = await command.execute(input, ctx)
    const after = await command.captureAfter!(input, result, ctx)
    const log = await command.buildLog!({ input, result, ctx, snapshots: { before: prepared?.before, after } })

    expect(setValueMock).toHaveBeenCalledWith('configs', 'date_locale', next, { tenantId })
    expect(log).toEqual(
      expect.objectContaining({
        actionLabel: 't:configs.audit.dateLocale.update',
        resourceKind: 'configs.date_locale',
        resourceId: tenantId,
        tenantId,
        snapshotBefore: { tenantId, settings: previous },
        snapshotAfter: { tenantId, settings: next },
      }),
    )
  })

  it('writes inside the tenant cache namespace the settings are read from', async () => {
    let cacheTenant: string | null | undefined
    setValueMock.mockImplementation(async () => {
      cacheTenant = getCurrentCacheTenant()
      return null
    })
    await handler().execute({ tenantId, settings: next }, ctx)
    expect(cacheTenant).toBe(tenantId)
  })

  it('restores the previous settings on undo', async () => {
    await handler().undo!({
      input: { tenantId, settings: next },
      ctx,
      logEntry: { commandPayload: { undo: { before: { tenantId, settings: previous }, after: { tenantId, settings: next } } } },
    } as never)
    expect(setValueMock).toHaveBeenCalledWith('configs', 'date_locale', previous, { tenantId })
  })

  it('refuses to write another tenant', async () => {
    await expect(handler().execute({ tenantId: otherTenantId, settings: next }, ctx)).rejects.toMatchObject({ status: 404 })
    expect(setValueMock).not.toHaveBeenCalled()
  })

  describe('replay', () => {
    const findOneMock = jest.fn()
    const flushMock = jest.fn()
    const persistMock = jest.fn()
    const em = {
      findOne: (...args: unknown[]) => findOneMock(...args),
      flush: (...args: unknown[]) => flushMock(...args),
      persist: (...args: unknown[]) => persistMock(...args),
      create: (_entity: unknown, data: Record<string, unknown>) => ({ ...data }),
    }
    const replayCtx = { ...ctx, transactionalEm: em } as unknown as CommandRuntimeContext
    const invalidateCacheTenants: Array<string | null> = []
    const logEntry = {
      tenantId,
      commandPayload: { undo: { before: { tenantId, settings: previous }, after: { tenantId, settings: next } } },
    }
    const authorize = (operation: 'undo' | 'redo', context: CommandRuntimeContext = replayCtx) =>
      handler().authorizeReplay!({ operation, input: { tenantId, settings: next }, ctx: context, logEntry } as never)

    beforeEach(() => {
      resolveFeatureOrgAccessWithEmMock.mockResolvedValue({ unrestricted: true })
      findOneMock.mockResolvedValue({ valueJson: next })
      flushMock.mockResolvedValue(undefined)
      invalidateCacheTenants.length = 0
      invalidateMock.mockImplementation(async () => {
        invalidateCacheTenants.push(getCurrentCacheTenant())
      })
    })

    it('runs undo and redo inside the replay transaction and declares tenant-wide replayAuthorization', () => {
      expect(handler().atomicReplay).toBe(true)
      expect(handler().replayAuthorization).toEqual({
        features: ['configs.date_locale.manage'],
        tenantWide: true,
      })
    })

    it('allows undo while the actor has tenant-wide manage access and nothing changed since', async () => {
      await expect(authorize('undo')).resolves.toBeUndefined()
      expect(resolveFeatureOrgAccessWithEmMock).toHaveBeenCalledWith(em, 'user-1', ['configs.date_locale.manage'], {
        tenantId,
      })
      expect(findOneMock).toHaveBeenCalledWith(
        expect.anything(),
        { moduleId: 'configs', name: 'date_locale', tenantId },
        expect.objectContaining({ lockMode: expect.anything() }),
      )
    })

    it('refuses undo when the actor lacks tenant-wide unrestricted manage access', async () => {
      resolveFeatureOrgAccessWithEmMock.mockResolvedValue({ unrestricted: false })
      await expect(authorize('undo')).rejects.toMatchObject({ status: 403 })
      expect(findOneMock).not.toHaveBeenCalled()
    })

    it('refuses undo once another administrator changed the settings', async () => {
      findOneMock.mockResolvedValue({ valueJson: { ...next, timeZone: 'America/New_York' } })
      await expect(authorize('undo')).rejects.toMatchObject({ status: 409 })
    })

    it('refuses undo when the settings row is gone', async () => {
      findOneMock.mockResolvedValue(null)
      await expect(authorize('undo')).rejects.toMatchObject({ status: 409 })
    })

    it('checks redo against the restored settings', async () => {
      findOneMock.mockResolvedValue({ valueJson: previous })
      await expect(authorize('redo')).resolves.toBeUndefined()
      findOneMock.mockResolvedValue({ valueJson: next })
      await expect(authorize('redo')).rejects.toMatchObject({ status: 409 })
    })

    it('refuses replay for another tenant', async () => {
      const otherCtx = { ...replayCtx, auth: { tenantId: otherTenantId, sub: 'user-1', orgId: null } } as unknown as CommandRuntimeContext
      await expect(authorize('undo', otherCtx)).rejects.toMatchObject({ status: 404 })
      expect(resolveFeatureOrgAccessWithEmMock).not.toHaveBeenCalled()
    })

    it('skips the feature check for a pure system actor (auth: null) but still rejects stale state', async () => {
      const systemCtx = {
        ...replayCtx,
        auth: null,
        organizationScope: { tenantId, selectedId: null, filterIds: null, allowedIds: null },
        systemActor: true,
      } as unknown as CommandRuntimeContext
      await expect(authorize('undo', systemCtx)).resolves.toBeUndefined()
      expect(resolveFeatureOrgAccessWithEmMock).not.toHaveBeenCalled()
      findOneMock.mockResolvedValue({ valueJson: previous })
      await expect(authorize('undo', systemCtx)).rejects.toMatchObject({ status: 409 })
    })

    it('still enforces tenant-wide RBAC when systemActor is true alongside non-null auth', async () => {
      resolveFeatureOrgAccessWithEmMock.mockResolvedValue({ unrestricted: false })
      const mixedCtx = { ...replayCtx, systemActor: true } as unknown as CommandRuntimeContext
      await expect(authorize('undo', mixedCtx)).rejects.toMatchObject({ status: 403 })
      expect(resolveFeatureOrgAccessWithEmMock).toHaveBeenCalledWith(em, 'user-1', ['configs.date_locale.manage'], {
        tenantId,
      })
      expect(findOneMock).not.toHaveBeenCalled()
    })

    it('writes the restored settings through the transaction and drops the cached value', async () => {
      const row = { valueJson: next, updatedAt: new Date('2026-11-01T10:00:00.000Z') }
      findOneMock.mockResolvedValue(row)
      await handler().undo!({ input: { tenantId, settings: next }, ctx: replayCtx, logEntry } as never)
      expect(row.valueJson).toEqual(previous)
      expect(flushMock).toHaveBeenCalled()
      expect(setValueMock).not.toHaveBeenCalled()
      expect(invalidateMock).toHaveBeenCalledWith('configs', 'date_locale', { tenantId })
      expect(invalidateCacheTenants).toEqual(expect.arrayContaining([tenantId]))
      expect(invalidateCacheTenants).not.toContain(null)
    })
  })
})
