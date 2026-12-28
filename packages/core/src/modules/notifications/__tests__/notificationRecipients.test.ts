import {
  getRecipientUserIdsForFeature,
  getRecipientUserIdsForRole,
  getScopedNotificationRecipientUserIds,
  resolveNotificationRecipientScope,
} from '../lib/notificationRecipients'

function createQuery(rows: unknown[] = []) {
  const query: Record<string, jest.Mock> = {}
  query.innerJoin = jest.fn(() => query)
  query.where = jest.fn(() => query)
  query.select = jest.fn(() => query)
  query.execute = jest.fn().mockResolvedValue(rows)
  return query
}

describe('getScopedNotificationRecipientUserIds', () => {
  it('filters recipients by id, live status, tenant, and organization', async () => {
    const execute = jest.fn().mockResolvedValue([{ user_id: 'user-1' }])
    const query: Record<string, jest.Mock> = {}
    query.where = jest.fn(() => query)
    query.select = jest.fn(() => query)
    query.execute = execute
    const db = {
      selectFrom: jest.fn(() => query),
    }

    const result = await getScopedNotificationRecipientUserIds(
      db as never,
      'tenant-1',
      'org-1',
      ['user-1', 'user-2'],
    )

    expect(db.selectFrom).toHaveBeenCalledWith('users')
    expect(query.where).toHaveBeenCalledWith('users.id', 'in', ['user-1', 'user-2'])
    expect(query.where).toHaveBeenCalledWith('users.deleted_at', 'is', null)
    expect(query.where).toHaveBeenCalledWith('users.tenant_id', '=', 'tenant-1')
    expect(query.where).toHaveBeenCalledWith('users.organization_id', '=', 'org-1')
    expect(result).toEqual(['user-1'])
  })

  it('does not add an organization predicate when the caller has no organization scope', async () => {
    const query: Record<string, jest.Mock> = {}
    query.where = jest.fn(() => query)
    query.select = jest.fn(() => query)
    query.execute = jest.fn().mockResolvedValue([])
    const db = {
      selectFrom: jest.fn(() => query),
    }

    await getScopedNotificationRecipientUserIds(db as never, 'tenant-1', null, ['user-1'])

    expect(query.where).not.toHaveBeenCalledWith('users.organization_id', '=', expect.anything())
  })

  it('requires a live tenant role when resolving explicit role recipients', async () => {
    const query = createQuery([{ user_id: 'user-1' }])
    const db = { selectFrom: jest.fn(() => query) }

    await expect(getRecipientUserIdsForRole(db as never, 'tenant-1', 'role-1'))
      .resolves.toEqual(['user-1'])

    expect(query.innerJoin).toHaveBeenCalledWith('roles', 'user_roles.role_id', 'roles.id')
    expect(query.where).toHaveBeenCalledWith('roles.deleted_at', 'is', null)
    expect(query.where).toHaveBeenCalledWith('roles.tenant_id', '=', 'tenant-1')
  })

  it('requires live roles and links when resolving feature recipients', async () => {
    const userAclQuery = createQuery([])
    const roleAclQuery = createQuery([{ user_id: 'user-1', features_json: ['documents.view'], is_super_admin: false }])
    const db = {
      selectFrom: jest.fn((table: string) => table === 'user_acls' ? userAclQuery : roleAclQuery),
    }

    await expect(getRecipientUserIdsForFeature(db as never, 'tenant-1', 'documents.view'))
      .resolves.toEqual(['user-1'])

    expect(roleAclQuery.innerJoin).toHaveBeenCalledWith('roles', 'role_acls.role_id', 'roles.id')
    expect(roleAclQuery.where).toHaveBeenCalledWith('role_acls.deleted_at', 'is', null)
    expect(roleAclQuery.where).toHaveBeenCalledWith('user_roles.deleted_at', 'is', null)
    expect(roleAclQuery.where).toHaveBeenCalledWith('roles.deleted_at', 'is', null)
    expect(roleAclQuery.where).toHaveBeenCalledWith('roles.tenant_id', '=', 'tenant-1')
  })

  it('keeps deactivated users in scope but excludes them from active recipients (#13980)', async () => {
    const query = createQuery([
      { user_id: 'user-active', is_confirmed: true },
      { user_id: 'user-inactive', is_confirmed: false },
    ])
    const db = { selectFrom: jest.fn(() => query) }

    await expect(resolveNotificationRecipientScope(db as never, 'tenant-1', null, ['user-active', 'user-inactive']))
      .resolves.toEqual({ scopedUserIds: ['user-active', 'user-inactive'], activeUserIds: ['user-active'] })
    expect(query.select).toHaveBeenCalledWith(['users.id as user_id', 'users.is_confirmed as is_confirmed'])

    await expect(getScopedNotificationRecipientUserIds(db as never, 'tenant-1', null, ['user-active', 'user-inactive']))
      .resolves.toEqual(['user-active'])
  })

  it('does not query when there are no explicit recipients', async () => {
    const db = { selectFrom: jest.fn() }
    await expect(resolveNotificationRecipientScope(db as never, 'tenant-1', null, []))
      .resolves.toEqual({ scopedUserIds: [], activeUserIds: [] })
    expect(db.selectFrom).not.toHaveBeenCalled()
  })

  it('requires an active account for role and feature fan-out recipients (#13980)', async () => {
    const roleQuery = createQuery([])
    await getRecipientUserIdsForRole({ selectFrom: jest.fn(() => roleQuery) } as never, 'tenant-1', 'role-1')
    expect(roleQuery.where).toHaveBeenCalledWith('users.is_confirmed', '=', true)

    const userAclQuery = createQuery([])
    const roleAclQuery = createQuery([])
    const db = { selectFrom: jest.fn((table: string) => table === 'user_acls' ? userAclQuery : roleAclQuery) }
    await getRecipientUserIdsForFeature(db as never, 'tenant-1', 'documents.view')
    expect(userAclQuery.where).toHaveBeenCalledWith('users.is_confirmed', '=', true)
    expect(roleAclQuery.where).toHaveBeenCalledWith('users.is_confirmed', '=', true)
  })
})
