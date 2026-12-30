/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { Asn, ReceivingLine, Warehouse } from '../../data/entities'
import type { AsnCreateInput } from '../../data/validators'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  emitCrudSideEffects: jest.fn(async () => undefined),
}))

jest.mock('../../events', () => ({
  emitWmsEvent: jest.fn(async () => undefined),
}))

const findOneWithDecryption = jest.fn()
const findWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const ASN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const LINE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const WH_ID = '55555555-5555-4555-8555-555555555555'
const VARIANT_ID = '77777777-7777-4777-8777-777777777777'

function createEm() {
  const em = {
    findOne: jest.fn(),
    create: jest.fn((entity: unknown, data: Record<string, unknown>) => {
      const now = new Date('2026-12-21T12:00:00.000Z')
      if (entity === Asn) {
        return {
          id: ASN_ID,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
          ...data,
        }
      }
      if (entity === ReceivingLine) {
        return {
          id: LINE_ID,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
          ...data,
        }
      }
      return data
    }),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    fork: jest.fn(),
    transactional: jest.fn(),
    getConnection: jest.fn(() => ({
      execute: jest.fn(async () => []),
    })),
  }
  em.fork.mockReturnValue(em)
  em.transactional.mockImplementation(
    async (cb: (trx: typeof em) => Promise<unknown>) => cb(em),
  )
  return em
}

function createUnselectedOrgCtx(
  em: ReturnType<typeof createEm>,
  overrides?: Partial<CommandRuntimeContext>,
): CommandRuntimeContext {
  return {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'dataEngine') return {}
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        throw new Error(`Unexpected resolve: ${name}`)
      },
    } as CommandRuntimeContext['container'],
    auth: {
      sub: '99999999-9999-4999-8999-999999999999',
      tenantId: TENANT,
      orgId: null,
      isSuperAdmin: true,
    },
    organizationScope: {
      tenantId: TENANT,
      selectedId: null,
      filterIds: [ORG_A, ORG_B],
      allowedIds: null,
    },
    selectedOrganizationId: null,
    organizationIds: [ORG_A, ORG_B],
    ...overrides,
  }
}

function createInput(organizationId = ORG_B): AsnCreateInput {
  return {
    tenantId: TENANT,
    organizationId,
    warehouseId: WH_ID,
    expectedAt: new Date('2026-12-22T00:00:00.000Z'),
    referenceNumber: 'ASN-NO-ORG-001',
    lines: [{ catalogVariantId: VARIANT_ID, expectedQty: 4 }],
  }
}

describe('wms.asns.create without selected organization (#13617)', () => {
  beforeAll(async () => {
    await import('../asn')
  })

  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
  })

  function getCreateHandler() {
    const handler = commandRegistry.get<AsnCreateInput, { asnId: string; lineIds: string[] }>('wms.asns.create')
    expect(handler).toBeDefined()
    return handler as CommandHandler<AsnCreateInput, { asnId: string; lineIds: string[] }>
  }

  it('captures the after snapshot and builds undoable audit log when no organization is selected', async () => {
    const em = createEm()
    const ctx = createUnselectedOrgCtx(em)
    const input = createInput(ORG_B)
    const handler = getCreateHandler()
    let savedAsn: Record<string, unknown> | null = null

    em.persist.mockImplementation((entity: Record<string, unknown>) => {
      if (entity.id === ASN_ID) savedAsn = entity
    })

    findOneWithDecryption.mockImplementation(async (_emArg: unknown, entity: unknown) => {
      if (entity === Warehouse) {
        return { id: WH_ID, tenantId: TENANT, organizationId: ORG_B, deletedAt: null }
      }
      if (entity === Asn) {
        return savedAsn
      }
      return null
    })

    const result = await handler.execute(input, ctx)
    expect(result).toEqual({ asnId: ASN_ID, lineIds: [LINE_ID] })

    const after = await handler.captureAfter!(input, result, ctx)
    expect(after).toMatchObject({
      id: ASN_ID,
      tenantId: TENANT,
      organizationId: ORG_B,
      warehouseId: WH_ID,
      status: 'draft',
      referenceNumber: 'ASN-NO-ORG-001',
    })

    const asnLookupCall = findOneWithDecryption.mock.calls.find((call) => call[1] === Asn)
    expect(asnLookupCall?.[4]).toEqual({ tenantId: TENANT, organizationId: ORG_B })

    const log = await handler.buildLog!({
      input,
      result,
      ctx,
      snapshots: { after },
    })
    expect(log).toMatchObject({
      tenantId: TENANT,
      organizationId: ORG_B,
      resourceId: ASN_ID,
      snapshotAfter: after,
      payload: { undo: { after, lineIds: [LINE_ID] } },
    })
  })

  it('undo soft-deletes the created ASN and line using the captured after snapshot without a selected organization', async () => {
    const em = createEm()
    const ctx = createUnselectedOrgCtx(em)
    const handler = getCreateHandler()
    const asnRecord = {
      id: ASN_ID,
      tenantId: TENANT,
      organizationId: ORG_B,
      warehouse: { id: WH_ID },
      vendorId: null,
      status: 'draft' as const,
      expectedAt: new Date('2026-12-22T00:00:00.000Z'),
      referenceNumber: 'ASN-NO-ORG-001',
      notes: null,
      metadata: null,
      createdAt: new Date('2026-12-21T12:00:00.000Z'),
      updatedAt: new Date('2026-12-21T12:00:00.000Z'),
      deletedAt: null as Date | null,
    }
    const lineRecord = {
      id: LINE_ID,
      tenantId: TENANT,
      organizationId: ORG_B,
      asn: ASN_ID,
      catalogVariantId: VARIANT_ID,
      expectedQty: '4',
      receivedQty: '0',
      qcStatus: 'pending' as const,
      deletedAt: null as Date | null,
    }

    findOneWithDecryption.mockResolvedValue(asnRecord)
    findWithDecryption.mockResolvedValue([lineRecord])

    await handler.undo!({
      input: createInput(ORG_B),
      ctx,
      logEntry: {
        commandPayload: {
          undo: {
            after: {
              id: ASN_ID,
              tenantId: TENANT,
              organizationId: ORG_B,
              warehouseId: WH_ID,
              vendorId: null,
              status: 'draft',
              expectedAt: '2026-12-22T00:00:00.000Z',
              referenceNumber: 'ASN-NO-ORG-001',
              notes: null,
              metadata: null,
              createdAt: '2026-12-21T12:00:00.000Z',
              updatedAt: '2026-12-21T12:00:00.000Z',
            },
            lineIds: [LINE_ID],
          },
        },
      },
    })

    expect(asnRecord.deletedAt).toBeInstanceOf(Date)
    expect(lineRecord.deletedAt).toBeInstanceOf(Date)
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('refuses execute for an organization the actor may not access without saving anything', async () => {
    const em = createEm()
    const ctx = createUnselectedOrgCtx(em, {
      auth: {
        sub: '99999999-9999-4999-8999-999999999999',
        tenantId: TENANT,
        orgId: null,
        isSuperAdmin: false,
      },
      organizationScope: {
        tenantId: TENANT,
        selectedId: null,
        filterIds: [ORG_A],
        allowedIds: [ORG_A],
      },
      organizationIds: [ORG_A],
    })
    const handler = getCreateHandler()

    await expect(handler.execute(createInput(ORG_B), ctx)).rejects.toMatchObject({
      status: 403,
    })
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('refuses captureAfter when input targets an organization the actor may not access', async () => {
    const em = createEm()
    const ctx = createUnselectedOrgCtx(em, {
      auth: {
        sub: '99999999-9999-4999-8999-999999999999',
        tenantId: TENANT,
        orgId: null,
        isSuperAdmin: false,
      },
      organizationScope: {
        tenantId: TENANT,
        selectedId: null,
        filterIds: [ORG_A],
        allowedIds: [ORG_A],
      },
      organizationIds: [ORG_A],
    })
    const handler = getCreateHandler()

    await expect(
      handler.captureAfter!(createInput(ORG_B), { asnId: ASN_ID, lineIds: [LINE_ID] }, ctx),
    ).rejects.toBeInstanceOf(CrudHttpError)
    await expect(
      handler.captureAfter!(createInput(ORG_B), { asnId: ASN_ID, lineIds: [LINE_ID] }, ctx),
    ).rejects.toMatchObject({ status: 403 })
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('returns identical 404 envelopes for foreign-tenant and unknown ASN/line on QC-fail receive', async () => {
    const em = createEm()
    const OTHER_TENANT = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const ctx = createUnselectedOrgCtx(em, {
      auth: {
        sub: '99999999-9999-4999-8999-999999999999',
        tenantId: TENANT,
        orgId: ORG_A,
        isSuperAdmin: false,
      },
      organizationScope: {
        tenantId: TENANT,
        selectedId: ORG_A,
        filterIds: [ORG_A],
        allowedIds: [ORG_A],
      },
      selectedOrganizationId: ORG_A,
      organizationIds: [ORG_A],
    })
    const handler = commandRegistry.get('wms.asns.receive-line') as CommandHandler<Record<string, unknown>, unknown>
    expect(handler).toBeDefined()

    const payload = {
      tenantId: TENANT,
      organizationId: ORG_A,
      asnId: ASN_ID,
      lineId: LINE_ID,
      receivedQty: 1,
      targetReceivedQty: 1,
      qcStatus: 'failed' as const,
      performedBy: '99999999-9999-4999-8999-999999999999',
    }

    const capture = async () => {
      try {
        await handler.execute(payload, ctx)
        return null
      } catch (err) {
        return err as CrudHttpError
      }
    }

    // 1. ASN: foreign-tenant vs unknown
    findOneWithDecryption.mockResolvedValueOnce({
      id: ASN_ID,
      tenantId: OTHER_TENANT,
      organizationId: ORG_B,
      status: 'open',
      deletedAt: null,
    })
    const foreignAsnErr = await capture()

    findOneWithDecryption.mockResolvedValueOnce(null)
    const unknownAsnErr = await capture()

    expect(foreignAsnErr).toBeInstanceOf(CrudHttpError)
    expect(unknownAsnErr).toBeInstanceOf(CrudHttpError)
    expect(foreignAsnErr?.status).toBe(404)
    expect(unknownAsnErr?.status).toBe(404)
    expect(foreignAsnErr?.body).toEqual(unknownAsnErr?.body)

    // 2. Receiving line: foreign-tenant vs unknown
    findOneWithDecryption
      .mockResolvedValueOnce({
        id: ASN_ID,
        tenantId: TENANT,
        organizationId: ORG_A,
        status: 'open',
        deletedAt: null,
      })
      .mockResolvedValueOnce({
        id: LINE_ID,
        tenantId: OTHER_TENANT,
        organizationId: ORG_B,
        asn: ASN_ID,
        deletedAt: null,
      })
    const foreignLineErr = await capture()

    findOneWithDecryption
      .mockResolvedValueOnce({
        id: ASN_ID,
        tenantId: TENANT,
        organizationId: ORG_A,
        status: 'open',
        deletedAt: null,
      })
      .mockResolvedValueOnce(null)
    const unknownLineErr = await capture()

    expect(foreignLineErr).toBeInstanceOf(CrudHttpError)
    expect(unknownLineErr).toBeInstanceOf(CrudHttpError)
    expect(foreignLineErr?.status).toBe(404)
    expect(unknownLineErr?.status).toBe(404)
    expect(foreignLineErr?.body).toEqual(unknownLineErr?.body)
  })
})
