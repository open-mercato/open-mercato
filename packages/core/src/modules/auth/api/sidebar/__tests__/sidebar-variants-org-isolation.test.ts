/** @jest-environment node */

import {
  createSidebarVariant,
  deleteSidebarVariant,
  listSidebarVariants,
  loadSidebarVariant,
  nextVariantAutoName,
  updateSidebarVariant,
} from '@open-mercato/core/modules/auth/services/sidebarPreferencesService'
import * as encryptionFind from '@open-mercato/shared/lib/encryption/find'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('@open-mercato/shared/lib/commands/flush', () => ({
  withAtomicFlush: async (_em: unknown, steps: Array<() => Promise<unknown>>) => {
    for (const step of steps) await step()
  },
}))

const findOneMock = encryptionFind.findOneWithDecryption as jest.Mock
const findWithMock = encryptionFind.findWithDecryption as jest.Mock

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const ORG_B = '44444444-4444-4444-8444-444444444444'
const VARIANT_ID = '66666666-6666-4666-8666-666666666666'

function makeMockEm() {
  return {
    flush: jest.fn(async () => undefined),
    nativeUpdate: jest.fn(async () => 0),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({
      id: VARIANT_ID,
      ...data,
    })),
  }
}

describe('sidebarPreferencesService — variant organization isolation (issue #14629)', () => {
  beforeEach(() => {
    findOneMock.mockReset()
    findWithMock.mockReset()
    findWithMock.mockResolvedValue([])
  })

  const scopeB = { userId: USER_ID, tenantId: TENANT_ID, organizationId: ORG_B, locale: 'en' }

  it('listSidebarVariants scopes query filter to organizationId', async () => {
    await listSidebarVariants(makeMockEm() as never, scopeB)
    expect(findWithMock).toHaveBeenCalledTimes(1)
    const [, , filter, , decryptScope] = findWithMock.mock.calls[0]
    expect(filter).toEqual({ user: USER_ID, tenantId: TENANT_ID, organizationId: ORG_B, deletedAt: null })
    expect(decryptScope).toEqual({ tenantId: TENANT_ID, organizationId: ORG_B })
  })

  it('loadSidebarVariant scopes query filter to organizationId', async () => {
    findOneMock.mockResolvedValueOnce(null)
    const result = await loadSidebarVariant(makeMockEm() as never, scopeB, VARIANT_ID)
    expect(result).toBeNull()
    const [, , filter] = findOneMock.mock.calls[0]
    expect(filter).toEqual({
      id: VARIANT_ID,
      user: USER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_B,
      deletedAt: null,
    })
  })

  it('updateSidebarVariant scopes lookup and deactivateAllVariants to organizationId', async () => {
    const em = makeMockEm()
    findOneMock.mockResolvedValueOnce({
      id: VARIANT_ID,
      name: 'Old',
      isActive: false,
      settingsJson: {},
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: null,
    })

    await updateSidebarVariant(em as never, scopeB, VARIANT_ID, { name: 'New', isActive: true })

    const [, , filter] = findOneMock.mock.calls[0]
    expect(filter).toEqual({
      id: VARIANT_ID,
      user: USER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_B,
      deletedAt: null,
    })
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      {
        user: USER_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_B,
        isActive: true,
        deletedAt: null,
        id: { $ne: VARIANT_ID },
      },
      { isActive: false },
    )
  })

  it('deleteSidebarVariant scopes lookup to organizationId', async () => {
    findOneMock.mockResolvedValueOnce(null)
    const deleted = await deleteSidebarVariant(makeMockEm() as never, scopeB, VARIANT_ID)
    expect(deleted).toBe(false)
    const [, , filter] = findOneMock.mock.calls[0]
    expect(filter).toEqual({
      id: VARIANT_ID,
      user: USER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_B,
      deletedAt: null,
    })
  })

  it('createSidebarVariant scopes deactivateAllVariants to organizationId', async () => {
    const em = makeMockEm()
    await createSidebarVariant(em as never, scopeB, { name: 'Org B Active', isActive: true })
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      {
        user: USER_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_B,
        isActive: true,
        deletedAt: null,
      },
      { isActive: false },
    )
    expect(em.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: TENANT_ID, organizationId: ORG_B, name: 'Org B Active', isActive: true }),
    )
  })

  it('nextVariantAutoName checks all live user+tenant variants so auto-names never collide across orgs', async () => {
    findWithMock.mockResolvedValueOnce([{ name: 'My preferences' }])
    const name = await nextVariantAutoName(makeMockEm() as never, scopeB)
    expect(name).toBe('My preferences 2')
    const [, , filter, , decryptScope] = findWithMock.mock.calls[0]
    expect(filter).toEqual({ user: USER_ID, tenantId: TENANT_ID, deletedAt: null })
    expect(decryptScope).toEqual({ tenantId: TENANT_ID, organizationId: null })
  })
})
