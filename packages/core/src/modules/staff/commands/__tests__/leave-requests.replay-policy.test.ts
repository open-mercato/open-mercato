import { asValue, createContainer, InjectionMode } from 'awilix'
import { commandRegistry } from '@open-mercato/shared/lib/commands'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import '../leave-requests'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

const findMember = jest.mocked(findOneWithDecryption)

function replayArgs(features: string[], memberId = 'member-1') {
  const userHasAllFeatures = jest.fn(async (_userId: string, required: string[]) => features.includes(required[0]))
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  container.register({ rbacService: asValue({ userHasAllFeatures }), em: asValue({}) })
  return {
    args: {
      operation: 'undo',
      input: {},
      ctx: { container, auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' } },
      logEntry: {
        commandId: 'staff.leave-requests.update',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        snapshotBefore: { memberId },
      },
    } as const,
    userHasAllFeatures,
  }
}

it('allows manager replay and denies it after feature revocation', async () => {
  const command = commandRegistry.get('staff.leave-requests.update')!
  const authorized = replayArgs(['staff.leave_requests.manage'])
  await expect(command.authorizeReplay!(authorized.args as never)).resolves.toBeUndefined()
  const revoked = replayArgs([])
  await expect(command.authorizeReplay!(revoked.args as never)).rejects.toMatchObject({ status: 403 })
})

it('lets a sender replay only their own leave request', async () => {
  const command = commandRegistry.get('staff.leave-requests.update')!
  findMember.mockResolvedValue({ id: 'member-1' } as never)
  const authorized = replayArgs(['staff.my_leave_requests.send'])
  await expect(command.authorizeReplay!(authorized.args as never)).resolves.toBeUndefined()
  const otherMember = replayArgs(['staff.my_leave_requests.send'], 'member-2')
  await expect(command.authorizeReplay!(otherMember.args as never)).rejects.toMatchObject({ status: 403 })
  expect(findMember).toHaveBeenCalled()
})
