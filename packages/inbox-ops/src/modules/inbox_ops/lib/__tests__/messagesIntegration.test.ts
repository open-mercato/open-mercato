/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import { getRecipientUserIdsForFeature } from '@open-mercato/core/modules/notifications/lib/notificationRecipients'
import { resolveMessageSenderUserId, createMessageRecordForEmail, createMessageRecordForReply } from '../messagesIntegration'

jest.mock('@open-mercato/core/modules/notifications/lib/notificationRecipients', () => ({
  getRecipientUserIdsForFeature: jest.fn(),
}))

const scope = { tenantId: 'tenant-1', organizationId: 'org-1', userId: 'admin-1' }
const email = { id: 'mail', subject: 'Hello', forwardedByAddress: 'admin@example.com', status: 'pending' }
const systemId = '00000000-0000-0000-0000-000000000000'

function context(recipients: string[]) {
  const execute = jest.fn().mockResolvedValue({ result: { id: 'message' } })
  const filterUsersByOrganizationFeatures = jest.fn().mockResolvedValue(recipients)
  const services: Record<string, unknown> = {
    em: { getKysely: () => ({}) }, commandBus: { execute }, rbacService: { filterUsersByOrganizationFeatures },
  }
  jest.mocked(getRecipientUserIdsForFeature).mockResolvedValue(['a', 'b'])
  const container = { resolve: <T>(name: string) => services[name] as T }
  return { ctx: { container, scope }, execute, filterUsersByOrganizationFeatures }
}

describe('inbox message delivery', () => {
  it.each([['admin@example.com', ['admin-1']], ['unknown@example.com', ['admin-2']], ['', []]] as const)(
    'never attributes external From %s to a staff member', async (address, users) => {
      const em = { getKysely: jest.fn() }
      expect(await resolveMessageSenderUserId(em as unknown as EntityManager, address, [...users], scope)).toBe(systemId)
      expect(em.getKysely).not.toHaveBeenCalled()
    },
  )

  it('only delivers to scoped recipients, under a stable key', async () => {
    const { ctx, execute, filterUsersByOrganizationFeatures } = context(['a'])
    expect(await createMessageRecordForEmail(email, ctx)).toBe('message')
    expect(filterUsersByOrganizationFeatures).toHaveBeenCalledWith(['a', 'b'], scope, ['inbox_ops.proposals.view'])
    expect(execute.mock.calls[0][1].input).toMatchObject({
      visibility: 'internal', userId: systemId, recipients: [{ userId: 'a', type: 'to' }],
      idempotencyKey: 'inbox_ops:email:mail', externalEmail: email.forwardedByAddress,
    })
  })

  it('does not publish unaddressed messages or replies', async () => {
    const { ctx, execute } = context([])
    expect(await createMessageRecordForEmail(email, ctx)).toBeNull()
    expect(await createMessageRecordForReply({ to: 'x@example.org', body: 'Hello', subject: 'Re' }, 'mail', ctx)).toBeNull()
    expect(execute).not.toHaveBeenCalled()
  })
})
