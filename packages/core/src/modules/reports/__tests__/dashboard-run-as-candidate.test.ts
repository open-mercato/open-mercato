const findOneWithDecryptionMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import { isUserBelowInOrgTree, loadRunAsCandidate } from '../lib/dashboard-run-as'

const PARENT = 'org-parent'
const CHILD = 'org-child'
const OTHER = 'org-other'
const scope = { tenantId: 't1', organizationId: PARENT }

const users: Record<string, { id: string; organizationId: string | null; name: string; email: string }> = {
  admin: { id: 'admin', organizationId: PARENT, name: 'Admin', email: 'admin@x' },
  sub: { id: 'sub', organizationId: CHILD, name: 'Sub', email: 'sub@x' },
  stranger: { id: 'stranger', organizationId: OTHER, name: 'Stranger', email: 'stranger@x' },
}

const em = {
  findOne: jest.fn(async (_entity: unknown, where: { id: string }) => (where.id === PARENT ? { id: PARENT, descendantIds: [CHILD] } : { id: where.id, descendantIds: [] })),
} as unknown as EntityManager

beforeEach(() => {
  findOneWithDecryptionMock.mockReset().mockImplementation(async (_em: unknown, _entity: unknown, where: { id: string }) => users[where.id] ?? null)
})

describe('view-as a user below in the org tree (DASH-02)', () => {
  it('passes the org-tree check for a user of a child organization', async () => {
    expect(await isUserBelowInOrgTree(em, 'admin', 'sub', scope)).toBe(true)
    expect(await isUserBelowInOrgTree(em, 'admin', 'stranger', scope)).toBe(false)
  })

  it('accepts a child-organization user as a view-as candidate only', async () => {
    expect(await loadRunAsCandidate(em, 'sub', scope)).toBeNull()
    expect(await loadRunAsCandidate(em, 'sub', scope, { includeDescendantOrganizations: true })).toMatchObject({ id: 'sub', organizationId: CHILD })
  })

  it('never accepts a user outside the scope organization subtree', async () => {
    expect(await loadRunAsCandidate(em, 'stranger', scope, { includeDescendantOrganizations: true })).toBeNull()
    expect(await loadRunAsCandidate(em, 'missing', scope, { includeDescendantOrganizations: true })).toBeNull()
  })
})
