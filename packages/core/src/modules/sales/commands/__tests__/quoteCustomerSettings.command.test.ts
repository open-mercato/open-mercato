/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string, fallback?: string) => fallback ?? key,
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

const lockedRows: Array<Record<string, unknown> | null> = []

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async () => lockedRows[0] ?? null),
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('@open-mercato/shared/lib/crud/optimistic-lock-command', () => ({
  enforceCommandOptimisticLockWithGuards: jest.fn(async () => undefined),
}))

import { asValue, createContainer, InjectionMode } from 'awilix'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler, CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  QUOTE_CUSTOMER_SETTINGS_COMMAND_ID,
  QUOTE_CUSTOMER_SETTINGS_RESOURCE_KIND,
  type QuoteCustomerSettingsSaveResult,
  type QuoteCustomerSettingsUndoPayload,
} from '../settings'
import { createCapturingKysely } from '../../lib/__tests__/helpers/capturingKysely'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SETTINGS_ID = '99999999-9999-4999-8999-999999999999'
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PREVIOUS_UPDATED_AT = new Date('2026-11-01T10:00:00.000Z')

type Row = {
  id: string
  trackingMode: string
  retentionDays: number
  privacyPolicyUrl: string | null
  portalLinksEnabled: boolean
  updatedAt: Date
}

function storedRow(overrides: Partial<Row> = {}): Row {
  return {
    id: SETTINGS_ID,
    trackingMode: 'off',
    retentionDays: 180,
    privacyPolicyUrl: null,
    portalLinksEnabled: false,
    updatedAt: PREVIOUS_UPDATED_AT,
    ...overrides,
  }
}

function setup(options: { canManage: boolean; row: Row }) {
  lockedRows.length = 0
  lockedRows.push(options.row as unknown as Record<string, unknown>)
  const { em: kyselyEm, queries } = createCapturingKysely(() => [])
  const em: Record<string, unknown> = {
    getKysely: kyselyEm.getKysely,
    flush: jest.fn(async () => undefined),
  }
  em.fork = jest.fn(() => em)
  em.transactional = jest.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(em))
  const userHasAllFeatures = jest.fn(async () => options.canManage)
  const container = createContainer({ injectionMode: InjectionMode.PROXY })
  container.register({ em: asValue(em), rbacService: asValue({ userHasAllFeatures }) })
  const ctx: CommandRuntimeContext = {
    container,
    auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID } as CommandRuntimeContext['auth'],
    organizationScope: null,
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
  }
  return { ctx, em, queries, userHasAllFeatures }
}

function callerEntityManager(inTransaction: boolean) {
  const { em: kyselyEm, queries } = createCapturingKysely(() => [])
  const em: Record<string, unknown> = {
    getKysely: kyselyEm.getKysely,
    flush: jest.fn(async () => undefined),
    isInTransaction: jest.fn(() => inTransaction),
  }
  em.fork = jest.fn(() => em)
  em.transactional = jest.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(em))
  return { em, queries }
}

function handler(): CommandHandler<unknown, QuoteCustomerSettingsSaveResult> {
  const registered = commandRegistry.get<unknown, QuoteCustomerSettingsSaveResult>(QUOTE_CUSTOMER_SETTINGS_COMMAND_ID)
  if (!registered) throw new Error('[internal] command not registered')
  return registered
}

function undoLogEntry(undo: QuoteCustomerSettingsUndoPayload): CommandUndoLogEntry {
  return {
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    commandPayload: { undo },
  } as unknown as CommandUndoLogEntry
}

const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }

describe('sales.settings.quote_customer.save', () => {
  test('upserts the row, locks it, applies the values and logs before/after', async () => {
    const row = storedRow()
    const { ctx, queries } = setup({ canManage: true, row })
    const result = await handler().execute(
      { ...scope, trackingMode: 'notice', retentionDays: 90, privacyPolicyUrl: 'https://example.com/privacy' },
      ctx,
    )
    expect(queries[0].sql).toContain('on conflict (tenant_id, organization_id) do nothing')
    expect(result).toMatchObject({
      settingsId: SETTINGS_ID,
      trackingMode: 'notice',
      retentionDays: 90,
      privacyPolicyUrl: 'https://example.com/privacy',
      portalLinksEnabled: false,
    })
    expect(row.trackingMode).toBe('notice')
    expect(row.updatedAt.getTime()).toBeGreaterThan(PREVIOUS_UPDATED_AT.getTime())
    expect(enforceCommandOptimisticLockWithGuards).toHaveBeenCalledWith(
      ctx.container,
      expect.objectContaining({
        resourceKind: QUOTE_CUSTOMER_SETTINGS_RESOURCE_KIND,
        resourceId: SETTINGS_ID,
        current: PREVIOUS_UPDATED_AT,
      }),
    )
    const log = await handler().buildLog!({ input: { ...scope }, result, ctx } as never)
    expect(log).toMatchObject({
      resourceKind: QUOTE_CUSTOMER_SETTINGS_RESOURCE_KIND,
      resourceId: SETTINGS_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      payload: {
        undo: {
          settingsId: SETTINGS_ID,
          before: { trackingMode: 'off', retentionDays: 180, privacyPolicyUrl: null, portalLinksEnabled: false },
          after: { trackingMode: 'notice', retentionDays: 90, privacyPolicyUrl: 'https://example.com/privacy', portalLinksEnabled: false },
        },
      },
    })
  })

  test('an omitted portalLinksEnabled keeps the stored value', async () => {
    const row = storedRow({ portalLinksEnabled: true })
    const { ctx } = setup({ canManage: true, row })
    const result = await handler().execute({ ...scope, trackingMode: 'off', retentionDays: 180 }, ctx)
    expect(result.portalLinksEnabled).toBe(true)
    expect(row.portalLinksEnabled).toBe(true)
  })

  test('changing tracking fields without sales.quote_views.manage answers 403 and changes nothing', async () => {
    const row = storedRow()
    const { ctx, userHasAllFeatures } = setup({ canManage: false, row })
    const attempt = handler().execute({ ...scope, trackingMode: 'consent', retentionDays: 180 }, ctx)
    await expect(attempt).rejects.toBeInstanceOf(CrudHttpError)
    await expect(attempt).rejects.toMatchObject({ status: 403 })
    expect(userHasAllFeatures).toHaveBeenCalledWith(USER_ID, ['sales.quote_views.manage'], scope)
    expect(row.trackingMode).toBe('off')
  })

  test('a save that keeps the tracking fields needs no extra feature', async () => {
    const row = storedRow({ trackingMode: 'notice', portalLinksEnabled: true })
    const { ctx, userHasAllFeatures } = setup({ canManage: false, row })
    const result = await handler().execute(
      { ...scope, trackingMode: 'notice', retentionDays: 180, portalLinksEnabled: false },
      ctx,
    )
    expect(result.portalLinksEnabled).toBe(false)
    expect(userHasAllFeatures).not.toHaveBeenCalled()
  })

  test('turning portal links on alone needs no extra feature and is stored', async () => {
    const row = storedRow({ trackingMode: 'notice' })
    const { ctx, userHasAllFeatures } = setup({ canManage: false, row })
    const result = await handler().execute(
      { ...scope, trackingMode: 'notice', retentionDays: 180, portalLinksEnabled: true },
      ctx,
    )
    expect(result.portalLinksEnabled).toBe(true)
    expect(row.portalLinksEnabled).toBe(true)
    expect(userHasAllFeatures).not.toHaveBeenCalled()
  })

  const undoPayload: QuoteCustomerSettingsUndoPayload = {
    settingsId: SETTINGS_ID,
    before: { trackingMode: 'off', retentionDays: 180, privacyPolicyUrl: null, portalLinksEnabled: false },
    after: { trackingMode: 'notice', retentionDays: 90, privacyPolicyUrl: null, portalLinksEnabled: false },
  }

  test('without a caller transaction it forks the container em and opens its own transaction', async () => {
    const { ctx, em, queries } = setup({ canManage: true, row: storedRow() })
    await handler().execute({ ...scope, trackingMode: 'off', retentionDays: 180 }, ctx)
    expect(em.fork).toHaveBeenCalledTimes(1)
    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(queries[0].sql).toContain('on conflict (tenant_id, organization_id) do nothing')
  })

  test('reuses an active caller transaction unforked for the upsert and the row lock', async () => {
    const { ctx, em: containerEm } = setup({ canManage: true, row: storedRow() })
    const caller = callerEntityManager(true)
    const callerCtx = { ...ctx, transactionalEm: caller.em } as unknown as CommandRuntimeContext
    await handler().execute({ ...scope, trackingMode: 'off', retentionDays: 180 }, callerCtx)
    expect(caller.em.fork).not.toHaveBeenCalled()
    expect(caller.em.transactional).not.toHaveBeenCalled()
    expect(containerEm.fork).not.toHaveBeenCalled()
    expect(caller.queries[0].sql).toContain('on conflict (tenant_id, organization_id) do nothing')
    expect(jest.mocked(findOneWithDecryption)).toHaveBeenLastCalledWith(
      caller.em,
      expect.anything(),
      scope,
      expect.objectContaining({ lockMode: expect.anything() }),
      scope,
    )
    expect(caller.em.flush).toHaveBeenCalled()
  })

  test('opens a transaction on a caller em that is not in one yet, without forking it', async () => {
    const { ctx, em: containerEm } = setup({ canManage: true, row: storedRow({ trackingMode: 'notice', retentionDays: 90 }) })
    const caller = callerEntityManager(false)
    const callerCtx = { ...ctx, transactionalEm: caller.em } as unknown as CommandRuntimeContext
    await handler().undo!({ input: {}, ctx: callerCtx, logEntry: undoLogEntry(undoPayload) })
    expect(caller.em.transactional).toHaveBeenCalledTimes(1)
    expect(caller.em.fork).not.toHaveBeenCalled()
    expect(containerEm.fork).not.toHaveBeenCalled()
  })

  test('undo restores the previous values when the row still holds the logged result', async () => {
    const row = storedRow({ trackingMode: 'notice', retentionDays: 90 })
    const { ctx } = setup({ canManage: true, row })
    await handler().undo!({ input: {}, ctx, logEntry: undoLogEntry(undoPayload) })
    expect(row).toMatchObject({ trackingMode: 'off', retentionDays: 180 })
  })

  test('undo answers 409 when the settings changed since', async () => {
    const row = storedRow({ trackingMode: 'consent', retentionDays: 90 })
    const { ctx } = setup({ canManage: true, row })
    await expect(handler().undo!({ input: {}, ctx, logEntry: undoLogEntry(undoPayload) })).rejects.toMatchObject({
      status: 409,
    })
    expect(row.trackingMode).toBe('consent')
  })

  test('replaying a tracking change requires sales.quote_views.manage', async () => {
    const { ctx } = setup({ canManage: false, row: storedRow() })
    await expect(
      handler().authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry: undoLogEntry(undoPayload) } as never),
    ).rejects.toMatchObject({ status: 403 })

    const allowed = setup({ canManage: true, row: storedRow() })
    await expect(
      handler().authorizeReplay!({ operation: 'undo', input: {}, ctx: allowed.ctx, logEntry: undoLogEntry(undoPayload) } as never),
    ).resolves.toBeUndefined()
  })

  test('replaying a portal-links-only change needs no extra feature', async () => {
    const { ctx, userHasAllFeatures } = setup({ canManage: false, row: storedRow() })
    const portalOnly: QuoteCustomerSettingsUndoPayload = {
      settingsId: SETTINGS_ID,
      before: { ...undoPayload.before, portalLinksEnabled: true },
      after: { ...undoPayload.before, portalLinksEnabled: false },
    }
    await expect(
      handler().authorizeReplay!({ operation: 'redo', input: {}, ctx, logEntry: undoLogEntry(portalOnly) } as never),
    ).resolves.toBeUndefined()
    expect(userHasAllFeatures).not.toHaveBeenCalled()
  })
})
