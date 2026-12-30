import { LockMode } from '@mikro-orm/core'
import type { CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  createPricingOverrideCommand,
  retirePricingOverrideCommand,
} from '../commands/pricing'
import * as agentInvokeAccess from '../lib/access/agentInvokeAccess'
import { fakeOrganizationsConnection, fakeResolveFeatureOrganizationAccess } from './support/tenantWideRbac'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '66666666-6666-4666-8666-666666666666'
const USER = '44444444-4444-4444-8444-444444444444'
const OVERRIDE_ID = '33333333-3333-4333-8333-333333333333'
const MANAGE = ['agent_orchestrator.pricing.manage']
const VERSION = new Date('2026-12-01T10:00:00.000Z')

type Row = { id: string; tenantId: string; source: string; deletedAt: Date | null; updatedAt: Date }

function makeContainer(options: { grantedOrganizationIds?: string[] | null; isSuperAdmin?: boolean; features?: string[] } = {}) {
  const row: Row = { id: OVERRIDE_ID, tenantId: TENANT, source: 'override', deletedAt: null, updatedAt: VERSION }
  const lockModes: unknown[] = []
  const flushes: string[] = []
  const persisted: unknown[] = []
  const em = {
    fork: () => em,
    getConnection: () => fakeOrganizationsConnection([ORG_A, ORG_B]),
    findOne: async (_entity: unknown, where: Partial<Row>, findOptions?: { lockMode?: unknown }) => {
      lockModes.push(findOptions?.lockMode)
      return where.id === row.id && where.tenantId === row.tenantId ? row : null
    },
    transactional: async <T,>(work: (tx: typeof em) => Promise<T>) => {
      const result = await work(em)
      flushes.push('commit')
      return result
    },
    create: (_entity: unknown, data: Record<string, unknown>) => ({ id: '55555555-5555-4555-8555-555555555555', ...data }),
    persist: (entity: unknown) => persisted.push(entity),
    flush: async () => {
      flushes.push('flush')
    },
  }
  const resolveFeatureOrganizationAccess = fakeResolveFeatureOrganizationAccess({
    features: options.features ?? MANAGE,
    isSuperAdmin: options.isSuperAdmin,
    organizationIds: options.grantedOrganizationIds === undefined ? null : options.grantedOrganizationIds,
  })
  const container = {
    resolve: (token: string) => {
      if (token === 'em') return em
      if (token === 'rbacService') return { resolveFeatureOrganizationAccess }
      throw new Error(`unexpected token ${token}`)
    },
  }
  return { container, row, lockModes, flushes, persisted }
}

function ctxOf(container: unknown, request?: Request): CommandRuntimeContext {
  return {
    container: container as never,
    auth: { sub: USER, tenantId: TENANT, orgId: ORG_A } as CommandRuntimeContext['auth'],
    organizationScope: null,
    selectedOrganizationId: ORG_A,
    organizationIds: [ORG_A],
    request,
  }
}

function retireRequest(expected?: string) {
  return new Request(`http://localhost/api/agent_orchestrator/pricing/overrides?id=${OVERRIDE_ID}`, {
    method: 'DELETE',
    headers: expected ? { [OPTIMISTIC_LOCK_HEADER_NAME]: expected } : {},
  })
}

const createInput = {
  tenantId: TENANT,
  provider: 'openai',
  model: 'gpt-test',
  rules: [
    { meter: 'input' as const, usdPerMillion: '1.00' },
    { meter: 'output' as const, usdPerMillion: '2.00' },
  ],
}

function undoLogEntry(id: string): CommandUndoLogEntry {
  return {
    tenantId: TENANT,
    organizationId: ORG_A,
    commandPayload: { undo: { id, tenantId: TENANT, organizationId: ORG_A } },
  } as unknown as CommandUndoLogEntry
}

describe('price override commands: tenant-wide authority', () => {
  it('refuses create and retire for an admin holding pricing.manage in only some organizations', async () => {
    const { container, row, persisted } = makeContainer({ grantedOrganizationIds: [ORG_A] })

    await expect(createPricingOverrideCommand.execute(createInput, ctxOf(container))).rejects.toMatchObject({ status: 403 })
    await expect(
      retirePricingOverrideCommand.execute({ id: OVERRIDE_ID, tenantId: TENANT }, ctxOf(container, retireRequest())),
    ).rejects.toMatchObject({ status: 403 })
    expect(persisted).toHaveLength(0)
    expect(row.deletedAt).toBeNull()
  })

  it('allows an admin holding pricing.manage in every organization, and a super admin', async () => {
    for (const grant of [{ grantedOrganizationIds: [ORG_A, ORG_B] }, { features: [], isSuperAdmin: true }]) {
      const { container, persisted } = makeContainer(grant)
      await expect(createPricingOverrideCommand.execute(createInput, ctxOf(container))).resolves.toMatchObject({ id: expect.any(String) })
      expect(persisted).toHaveLength(1)
    }
  })

  it('refuses an undo replay without tenant-wide authority', async () => {
    const limited = makeContainer({ grantedOrganizationIds: [ORG_A] })
    const full = makeContainer()
    for (const command of [createPricingOverrideCommand, retirePricingOverrideCommand]) {
      await expect(
        command.authorizeReplay!({ operation: 'undo', input: undefined as never, ctx: ctxOf(limited.container), logEntry: undoLogEntry(OVERRIDE_ID) }),
      ).rejects.toMatchObject({ status: 403 })
      await expect(
        command.authorizeReplay!({ operation: 'undo', input: undefined as never, ctx: ctxOf(full.container), logEntry: undoLogEntry(OVERRIDE_ID) }),
      ).resolves.toBeUndefined()
    }
  })

  it('fails closed and reports telemetry error when legacy tenant super-admin check throws', async () => {
    const { container } = makeContainer()
    const reportedError = new Error('acl store unavailable')
    const reporter = jest.fn()
    const unregister = registerTelemetryErrorReporter(reporter)
    const loadAclSpy = jest.spyOn(agentInvokeAccess, 'loadInvokerAcl').mockRejectedValueOnce(reportedError)
    const legacyLogEntry = {
      tenantId: TENANT,
      organizationId: null,
      commandPayload: { undo: { id: OVERRIDE_ID, tenantId: TENANT, organizationId: null } },
    } as unknown as CommandUndoLogEntry

    try {
      await expect(
        retirePricingOverrideCommand.authorizeReplay!({
          operation: 'undo',
          input: undefined as never,
          ctx: ctxOf(container),
          logEntry: legacyLogEntry,
        }),
      ).rejects.toMatchObject({ status: 403 })
      expect(reporter).toHaveBeenCalledWith(
        reportedError,
        expect.objectContaining({
          module: 'agent_orchestrator',
          code: 'agent_orchestrator.pricing.legacy_superadmin_check_failed',
        }),
      )
    } finally {
      loadAclSpy.mockRestore()
      unregister()
    }
  })
})

describe('retire price override: optimistic lock', () => {
  it('rejects a stale version with 409 and leaves the row live', async () => {
    const { container, row } = makeContainer()

    await expect(
      retirePricingOverrideCommand.execute(
        { id: OVERRIDE_ID, tenantId: TENANT },
        ctxOf(container, retireRequest('2026-11-01T00:00:00.000Z')),
      ),
    ).rejects.toMatchObject({ status: 409 })
    expect(row.deletedAt).toBeNull()
  })

  it('retires with the current version, checking it on the row locked for update', async () => {
    const { container, row, lockModes, flushes } = makeContainer()

    await expect(
      retirePricingOverrideCommand.execute(
        { id: OVERRIDE_ID, tenantId: TENANT },
        ctxOf(container, retireRequest(VERSION.toISOString())),
      ),
    ).resolves.toMatchObject({ id: OVERRIDE_ID })
    expect(row.deletedAt).toBeInstanceOf(Date)
    expect(lockModes).toContain(LockMode.PESSIMISTIC_WRITE)
    expect(flushes).toEqual(['flush', 'commit'])
  })

  it('answers 404 for an already retired version when no lock header is sent', async () => {
    const { container, row } = makeContainer()
    row.deletedAt = new Date('2026-12-02T00:00:00.000Z')

    await expect(
      retirePricingOverrideCommand.execute({ id: OVERRIDE_ID, tenantId: TENANT }, ctxOf(container, retireRequest())),
    ).rejects.toMatchObject({ status: 404 })
  })

  it('answers 409 for an already retired version when the caller sends an optimistic-lock header (second tab retire)', async () => {
    const { container, row } = makeContainer()
    row.deletedAt = new Date('2026-12-02T00:00:00.000Z')

    await expect(
      retirePricingOverrideCommand.execute(
        { id: OVERRIDE_ID, tenantId: TENANT },
        ctxOf(container, retireRequest(VERSION.toISOString())),
      ),
    ).rejects.toMatchObject({ status: 409 })
  })

  it('keeps 404 for a missing or foreign-tenant override even when a lock header is sent', async () => {
    const { container } = makeContainer()

    await expect(
      retirePricingOverrideCommand.execute(
        { id: '99999999-9999-4999-8999-999999999999', tenantId: TENANT },
        ctxOf(container, retireRequest(VERSION.toISOString())),
      ),
    ).rejects.toMatchObject({ status: 404 })
  })
})
