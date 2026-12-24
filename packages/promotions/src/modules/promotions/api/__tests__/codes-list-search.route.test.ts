/** @jest-environment node */

import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { Code, GeneratedCode } from '../../data/entities'
import {
  attachMatchedGeneratedCodesToListPayload,
  buildCodeListFilters,
  type CodeListQuery,
} from '../codes/route'

const TENANT_ID = '123e4567-e89b-12d3-a456-426614174000'
const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const PARENT_CODE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const GENERATED_CODE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

function createMockCtx(overrides: Partial<CrudCtx> = {}) {
  const mockEm = {
    findOne: jest.fn(),
    find: jest.fn(),
    fork: jest.fn(),
  }
  mockEm.fork.mockReturnValue(mockEm)
  const container = {
    resolve: jest.fn((token: string) => {
      if (token === 'em') return mockEm
      throw new Error(`Unexpected token: ${token}`)
    }),
  }
  const ctx = {
    container: container as unknown as CrudCtx['container'],
    auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_A },
    organizationScope: null,
    selectedOrganizationId: ORG_A,
    organizationIds: [ORG_A],
    ...overrides,
  } as CrudCtx
  return { ctx, mockEm }
}

const baseQuery = (overrides: Partial<CodeListQuery> = {}): CodeListQuery => ({
  page: 1,
  pageSize: 50,
  ...overrides,
})

describe('GET /api/promotions/codes generated-code search', () => {
  it('resolves a normalized generated code in single-org scope and attaches matchedGeneratedCode', async () => {
    const { ctx, mockEm } = createMockCtx()
    mockEm.findOne
      .mockResolvedValueOnce(null) // static Code lookup
      .mockResolvedValueOnce({
        id: GENERATED_CODE_ID,
        codeId: PARENT_CODE_ID,
        code: 'H-5SMED8JA',
        active: false,
        tenantId: TENANT_ID,
        organizationId: ORG_A,
      })
      .mockResolvedValueOnce({
        id: PARENT_CODE_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_A,
        deletedAt: null,
      })

    const filters = await buildCodeListFilters(baseQuery({ search: '  h-5smed8ja  ', type: 'dynamic' }), ctx)

    expect(mockEm.findOne).toHaveBeenNthCalledWith(1, Code, {
      code: 'H-5SMED8JA',
      tenantId: TENANT_ID,
      organizationId: ORG_A,
      deletedAt: null,
    })
    expect(mockEm.findOne).toHaveBeenNthCalledWith(2, GeneratedCode, {
      code: 'H-5SMED8JA',
      tenantId: TENANT_ID,
      organizationId: ORG_A,
    })
    expect(filters).toEqual({
      $or: [
        { name: { $ilike: '%h-5smed8ja%' } },
        { code: { $ilike: '%h-5smed8ja%' } },
        { id: { $in: [PARENT_CODE_ID] } },
      ],
      type: { $eq: 'dynamic' },
    })

    const payload = {
      items: [
        { id: PARENT_CODE_ID, name: 'VIP Pool', type: 'dynamic' },
        { id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', name: 'Other Pool', type: 'dynamic' },
      ],
    }
    attachMatchedGeneratedCodesToListPayload(payload, ctx)
    expect(payload.items[0]).toEqual({
      id: PARENT_CODE_ID,
      name: 'VIP Pool',
      type: 'dynamic',
      matchedGeneratedCode: {
        id: GENERATED_CODE_ID,
        code: 'H-5SMED8JA',
        active: false,
      },
    })
    expect(payload.items[1]).not.toHaveProperty('matchedGeneratedCode')

    // Exports must not be mutated with UI-only match metadata.
    const exportPayload = { items: [{ id: PARENT_CODE_ID, name: 'VIP Pool' }] }
    attachMatchedGeneratedCodesToListPayload(exportPayload, { ...ctx, exportFormat: 'csv' })
    expect(exportPayload.items[0]).not.toHaveProperty('matchedGeneratedCode')
  })

  it('fails closed when organizationIds is explicitly empty', async () => {
    const { ctx, mockEm } = createMockCtx({
      selectedOrganizationId: null,
      organizationIds: [],
    })

    const filters = await buildCodeListFilters(baseQuery({ search: 'H-5SMED8JA' }), ctx)

    expect(mockEm.findOne).not.toHaveBeenCalled()
    expect(mockEm.find).not.toHaveBeenCalled()
    expect(filters).toEqual({
      $or: [{ name: { $ilike: '%H-5SMED8JA%' } }, { code: { $ilike: '%H-5SMED8JA%' } }],
    })
  })

  it('restricts All-organizations searches to caller tenant and allowed organizationIds', async () => {
    const { ctx, mockEm } = createMockCtx({
      selectedOrganizationId: null,
      organizationIds: [ORG_A, ORG_B],
    })
    mockEm.find
      .mockResolvedValueOnce([
        {
          id: GENERATED_CODE_ID,
          codeId: PARENT_CODE_ID,
          code: 'H-5SMED8JA',
          active: true,
          tenantId: TENANT_ID,
          organizationId: ORG_B,
        },
      ])
      .mockResolvedValueOnce([
        {
          id: PARENT_CODE_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_B,
          deletedAt: null,
        },
      ])

    const filters = await buildCodeListFilters(baseQuery({ search: 'h-5smed8ja' }), ctx)

    expect(mockEm.find).toHaveBeenNthCalledWith(1, GeneratedCode, {
      code: 'H-5SMED8JA',
      tenantId: TENANT_ID,
      organizationId: { $in: [ORG_A, ORG_B] },
    })
    expect(mockEm.find).toHaveBeenNthCalledWith(2, Code, {
      id: { $in: [PARENT_CODE_ID] },
      tenantId: TENANT_ID,
      organizationId: { $in: [ORG_A, ORG_B] },
      deletedAt: null,
    })
    expect(filters.$or).toEqual([
      { name: { $ilike: '%h-5smed8ja%' } },
      { code: { $ilike: '%h-5smed8ja%' } },
      { id: { $in: [PARENT_CODE_ID] } },
    ])
  })

  it('scopes superadmin All-organizations search (organizationIds: null) to the caller tenant', async () => {
    const { ctx, mockEm } = createMockCtx({
      selectedOrganizationId: null,
      organizationIds: null,
    })
    mockEm.find.mockResolvedValueOnce([])

    await buildCodeListFilters(baseQuery({ search: 'H-5SMED8JA' }), ctx)

    expect(mockEm.find).toHaveBeenCalledWith(GeneratedCode, {
      code: 'H-5SMED8JA',
      tenantId: TENANT_ID,
    })
  })
})
