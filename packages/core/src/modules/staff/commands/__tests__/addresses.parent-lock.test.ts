/** @jest-environment node */
import { FlushMode, LockMode } from '@mikro-orm/core'
import { commandRegistry, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createFallbackTranslator, createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { StaffTeamMember } from '../../data/entities'
import pl from '../../i18n/pl.json'
import '../addresses'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ resolveTranslations: jest.fn() }))

it('rolls back a primary address and returns a Polish 404 if the member disappears before the lock', async () => {
  const tenantId = '11111111-1111-4111-8111-111111111111'
  const organizationId = '22222222-2222-4222-8222-222222222222'
  const entityId = '33333333-3333-4333-8333-333333333333'
  const member = Object.assign(new StaffTeamMember(), { id: entityId, tenantId, organizationId })
  jest.mocked(findOneWithDecryption).mockResolvedValueOnce(member).mockResolvedValueOnce(null)
  jest.mocked(resolveTranslations).mockResolvedValue({
    locale: 'pl', dict: pl, t: createTranslator(pl), translate: createFallbackTranslator(pl),
  })
  const em = {
    fork: jest.fn().mockReturnThis(),
    create: jest.fn((_type: unknown, fields: object) => fields),
    persist: jest.fn(),
    begin: jest.fn(),
    nativeUpdate: jest.fn(),
    flush: jest.fn(),
    commit: jest.fn(),
    rollback: jest.fn(),
  }
  const ctx = {
    auth: { sub: 'operator', tenantId, orgId: organizationId },
    selectedOrganizationId: organizationId,
    organizationIds: [organizationId],
    container: { resolve: (name: string) => name === 'em' ? em : undefined },
  } as unknown as CommandRuntimeContext
  const command = commandRegistry.get('staff.team-member-addresses.create')!
  await expect(command.execute({
    tenantId, organizationId, entityId, addressLine1: 'Test Street 1', isPrimary: true,
  }, ctx)).rejects.toMatchObject({ status: 404, body: { error: pl['staff.teamMembers.form.errors.notFound'] } })
  expect(findOneWithDecryption).toHaveBeenNthCalledWith(2, em, StaffTeamMember,
    { id: entityId, tenantId, organizationId, deletedAt: null },
    { lockMode: LockMode.PESSIMISTIC_WRITE, flushMode: FlushMode.COMMIT },
    { tenantId, organizationId })
  expect(em.begin).toHaveBeenCalledTimes(1)
  expect(em.rollback).toHaveBeenCalledTimes(1)
  expect(em.nativeUpdate).not.toHaveBeenCalled()
  expect(em.flush).not.toHaveBeenCalled()
  expect(em.commit).not.toHaveBeenCalled()
})
