import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { User } from '../../../auth/data/entities'
import { assertTenantRecipientUsers, filterTenantRecipientUserIds } from '../recipientValidation'

describe('recipientValidation (#14638, #14968)', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111'
  const foreignTenantId = '22222222-2222-4222-8222-222222222222'
  const activeUserId = '33333333-3333-4333-8333-333333333333'
  const deletedUserId = '44444444-4444-4444-8444-444444444444'
  const foreignUserId = '55555555-5555-4555-8555-555555555555'
  const nullTenantUserId = '66666666-6666-4666-8666-666666666666'
  const unknownUserId = '77777777-7777-4777-8777-777777777777'
  const deactivatedUserId = '88888888-8888-4888-8888-888888888888'

  const directory = [
    { id: activeUserId, tenantId, deletedAt: null, isConfirmed: true },
    { id: deactivatedUserId, tenantId, deletedAt: null, isConfirmed: false },
    { id: deletedUserId, tenantId, deletedAt: new Date('2026-01-01T00:00:00Z'), isConfirmed: true },
    { id: foreignUserId, tenantId: foreignTenantId, deletedAt: null, isConfirmed: true },
    { id: nullTenantUserId, tenantId: null, deletedAt: null, isConfirmed: true },
  ]

  function createEm() {
    return {
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity !== User) return []
        const ids = (where.id as { $in?: string[] } | undefined)?.$in ?? []
        return directory.filter((user) => {
          if (!ids.includes(user.id)) return false
          if (where.tenantId !== undefined && user.tenantId !== where.tenantId) return false
          if ('deletedAt' in where && where.deletedAt === null && user.deletedAt !== null) return false
          if ('isConfirmed' in where && where.isConfirmed === true && user.isConfirmed !== true) return false
          return true
        })
      }),
    }
  }

  async function captureError(fn: () => Promise<unknown>): Promise<CrudHttpError> {
    try {
      await fn()
    } catch (error) {
      expect(error).toBeInstanceOf(CrudHttpError)
      return error as CrudHttpError
    }
    throw new Error('Expected CrudHttpError to be thrown')
  }

  it('skips DB queries when recipient list is empty', async () => {
    const em = createEm()
    await expect(assertTenantRecipientUsers(em as never, tenantId, [])).resolves.toBeUndefined()
    expect(em.find).not.toHaveBeenCalled()
  })

  it('accepts active users belonging to the caller tenant and deduplicates IDs', async () => {
    const em = createEm()
    await expect(
      assertTenantRecipientUsers(em as never, tenantId, [activeUserId, activeUserId]),
    ).resolves.toBeUndefined()
    expect(em.find).toHaveBeenCalledWith(
      User,
      { id: { $in: [activeUserId] }, tenantId, deletedAt: null, isConfirmed: true },
      { fields: ['id', 'tenantId', 'deletedAt', 'isConfirmed'] },
    )
  })

  it('rejects foreign-tenant, unknown, null-tenant, soft-deleted, and deactivated user IDs with identical 400 status and body', async () => {
    const em = createEm()

    const foreignErr = await captureError(() => assertTenantRecipientUsers(em as never, tenantId, [foreignUserId]))
    const unknownErr = await captureError(() => assertTenantRecipientUsers(em as never, tenantId, [unknownUserId]))
    const nullTenantErr = await captureError(() => assertTenantRecipientUsers(em as never, tenantId, [nullTenantUserId]))
    const deletedErr = await captureError(() => assertTenantRecipientUsers(em as never, tenantId, [deletedUserId]))
    const deactivatedErr = await captureError(() => assertTenantRecipientUsers(em as never, tenantId, [deactivatedUserId]))
    const mixedErr = await captureError(() => assertTenantRecipientUsers(em as never, tenantId, [activeUserId, deactivatedUserId]))

    expect(foreignErr.status).toBe(400)
    expect(foreignErr.body).toEqual({
      error: 'One or more recipients are invalid.',
      fieldErrors: { recipients: 'One or more recipients are invalid.' },
    })
    expect(unknownErr.status).toBe(foreignErr.status)
    expect(unknownErr.body).toEqual(foreignErr.body)
    expect(nullTenantErr.status).toBe(foreignErr.status)
    expect(nullTenantErr.body).toEqual(foreignErr.body)
    expect(deletedErr.status).toBe(foreignErr.status)
    expect(deletedErr.body).toEqual(foreignErr.body)
    expect(deactivatedErr.status).toBe(foreignErr.status)
    expect(deactivatedErr.body).toEqual(foreignErr.body)
    expect(mixedErr.status).toBe(foreignErr.status)
    expect(mixedErr.body).toEqual(foreignErr.body)
  })

  it('allows soft-deleted same-tenant users when allowDeleted is true while still rejecting deactivated and foreign-tenant users', async () => {
    const em = createEm()

    await expect(
      assertTenantRecipientUsers(em as never, tenantId, [deletedUserId], { allowDeleted: true }),
    ).resolves.toBeUndefined()
    expect(em.find).toHaveBeenCalledWith(
      User,
      { id: { $in: [deletedUserId] }, tenantId, isConfirmed: true },
      { fields: ['id', 'tenantId', 'deletedAt', 'isConfirmed'] },
    )

    const deactivatedErr = await captureError(() =>
      assertTenantRecipientUsers(em as never, tenantId, [deactivatedUserId], { allowDeleted: true }),
    )
    expect(deactivatedErr.status).toBe(400)

    const foreignErr = await captureError(() =>
      assertTenantRecipientUsers(em as never, tenantId, [foreignUserId], { allowDeleted: true }),
    )
    expect(foreignErr.status).toBe(400)
  })

  it('allows deactivated same-tenant users when allowInactive is true while still rejecting foreign-tenant users', async () => {
    const em = createEm()

    await expect(
      assertTenantRecipientUsers(em as never, tenantId, [deactivatedUserId], { allowInactive: true }),
    ).resolves.toBeUndefined()
    expect(em.find).toHaveBeenCalledWith(
      User,
      { id: { $in: [deactivatedUserId] }, tenantId, deletedAt: null },
      { fields: ['id', 'tenantId', 'deletedAt', 'isConfirmed'] },
    )

    const foreignErr = await captureError(() =>
      assertTenantRecipientUsers(em as never, tenantId, [foreignUserId], { allowInactive: true }),
    )
    expect(foreignErr.status).toBe(400)
  })

  it('defensively rejects rows whose tenantId, deletedAt, or isConfirmed fails even if the query mock ignores filters', async () => {
    const foreignEm = {
      find: jest.fn(async () => [{ id: foreignUserId, tenantId: foreignTenantId, deletedAt: null, isConfirmed: true }]),
    }
    expect((await captureError(() => assertTenantRecipientUsers(foreignEm as never, tenantId, [foreignUserId]))).status).toBe(400)

    const deactivatedEm = {
      find: jest.fn(async () => [{ id: deactivatedUserId, tenantId, deletedAt: null, isConfirmed: false }]),
    }
    expect((await captureError(() => assertTenantRecipientUsers(deactivatedEm as never, tenantId, [deactivatedUserId]))).status).toBe(400)
  })

  it('fails closed with 400 when tenantId is empty', async () => {
    const em = createEm()
    const err = await captureError(() => assertTenantRecipientUsers(em as never, '', [activeUserId]))
    expect(err.status).toBe(400)
    expect(em.find).not.toHaveBeenCalled()
  })

  it('filterTenantRecipientUserIds keeps only active, non-deleted users belonging to tenantId (reply all)', async () => {
    const em = createEm()
    const filtered = await filterTenantRecipientUserIds(em as never, tenantId, [
      activeUserId,
      deactivatedUserId,
      foreignUserId,
      deletedUserId,
      nullTenantUserId,
      unknownUserId,
    ])
    expect(filtered).toEqual([activeUserId])
    expect(em.find).toHaveBeenCalledWith(
      User,
      {
        id: { $in: [activeUserId, deactivatedUserId, foreignUserId, deletedUserId, nullTenantUserId, unknownUserId] },
        tenantId,
        deletedAt: null,
        isConfirmed: true,
      },
      { fields: ['id', 'tenantId', 'deletedAt', 'isConfirmed'] },
    )
  })
})
