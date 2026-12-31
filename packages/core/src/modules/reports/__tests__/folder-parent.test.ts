const loadAclContextMock = jest.fn()
jest.mock('../commands/shared', () => ({
  loadAclContext: (...args: unknown[]) => loadAclContextMock(...args),
  loadCommandAccess: jest.fn(),
  loadFolderRecord: jest.fn(),
  requireTenant: jest.fn(),
}))
jest.mock('@open-mercato/core/modules/auth/data/entities', () => ({ Role: class Role {}, User: class User {} }))

import { assertParentFolderAllowed } from '../commands/folder'

const scope = { tenantId: 't1', organizationId: 'o1' }
const ctx = {} as never

function aclFor(features: string[], userId = 'u1') {
  return { userId, roleIds: new Set<string>(), userFeatures: new Set(features), shares: [] }
}

function emWithParents(parents: Record<string, string | null>) {
  return {
    findOne: jest.fn(async (_entity: unknown, where: { id: string }) =>
      where.id in parents ? { id: where.id, parentFolderId: parents[where.id] } : null,
    ),
  } as never
}

function statusOf(promise: Promise<unknown>): Promise<number | null> {
  return promise.then(() => null, (err: { status?: number }) => err.status ?? -1)
}

describe('SEC-04: folder parent must exist, be editable and not create a cycle', () => {
  beforeEach(() => loadAclContextMock.mockReset())

  test("another user's private folder is refused (403)", async () => {
    loadAclContextMock.mockResolvedValue({ folder: { id: 'p', kind: 'private', ownerUserId: 'admin' }, acl: aclFor(['reports.view']) })
    expect(await statusOf(assertParentFolderAllowed(ctx, emWithParents({}), { parentFolderId: 'p', kind: 'private' }, scope))).toBe(403)
  })

  test('the Public root is refused for a non-admin (403)', async () => {
    loadAclContextMock.mockResolvedValue({ folder: { id: 'pub', kind: 'public', ownerUserId: null }, acl: aclFor(['reports.author']) })
    expect(await statusOf(assertParentFolderAllowed(ctx, emWithParents({}), { parentFolderId: 'pub', kind: 'private', folderId: 'f' }, scope))).toBe(403)
  })

  test('a missing or foreign-scope parent is 404 (loadAclContext scopes by tenant and organization)', async () => {
    loadAclContextMock.mockRejectedValue(Object.assign(new Error('Folder not found'), { status: 404 }))
    expect(await statusOf(assertParentFolderAllowed(ctx, emWithParents({}), { parentFolderId: 'missing', kind: 'private' }, scope))).toBe(404)
    expect(loadAclContextMock).toHaveBeenCalledWith(ctx, expect.anything(), 'missing', 't1', 'o1')
  })

  test('kind must match the parent (400)', async () => {
    loadAclContextMock.mockResolvedValue({ folder: { id: 'pub', kind: 'public', ownerUserId: null }, acl: aclFor(['reports.admin']) })
    expect(await statusOf(assertParentFolderAllowed(ctx, emWithParents({}), { parentFolderId: 'pub', kind: 'private' }, scope))).toBe(400)
  })

  test('moving a folder under its own descendant is a cycle (409); a sibling move is fine', async () => {
    loadAclContextMock.mockImplementation(async (_c: unknown, _em: unknown, id: string) => ({ folder: { id, kind: 'private', ownerUserId: 'u1' }, acl: aclFor([]) }))
    const em = emWithParents({ b: 'a', a: null, c: null })
    expect(await statusOf(assertParentFolderAllowed(ctx, em, { parentFolderId: 'b', kind: 'private', folderId: 'a' }, scope))).toBe(409)
    expect(await statusOf(assertParentFolderAllowed(ctx, em, { parentFolderId: 'a', kind: 'private', folderId: 'a' }, scope))).toBe(409)
    expect(await statusOf(assertParentFolderAllowed(ctx, em, { parentFolderId: 'c', kind: 'private', folderId: 'a' }, scope))).toBeNull()
  })
})
