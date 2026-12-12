import { asValue, createContainer, InjectionMode } from 'awilix'
import type { CommandReplayAuthorizationArgs } from '@open-mercato/shared/lib/commands'
import { authorizePlannerAvailabilityReplay } from '../replay-access'

function args(access: Record<string, unknown>, logEntry: Record<string, unknown>): CommandReplayAuthorizationArgs<unknown> {
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  container.register({ availabilityAccessResolver: asValue({ resolveAvailabilityWriteAccess: async () => access }) })
  return {
    operation: 'undo',
    input: {},
    ctx: {
      container,
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
      selectedOrganizationId: 'org-1',
    } as CommandReplayAuthorizationArgs<unknown>['ctx'],
    logEntry: { tenantId: 'tenant-1', organizationId: 'org-1', ...logEntry },
  }
}

const selfAccess = {
  canManageAll: false,
  canManageSelf: true,
  canManageUnavailability: false,
  memberId: 'member-1',
  tenantId: 'tenant-1',
  organizationId: 'org-1',
}

it('allows a historical availability action for the same member', async () => {
  await expect(authorizePlannerAvailabilityReplay(args(selfAccess, {
    snapshotAfter: { subjectType: 'member', subjectId: 'member-1', kind: 'availability' },
  }))).resolves.toBeUndefined()
})

it('resolves access in the original action organization', async () => {
  const resolveAvailabilityWriteAccess = jest.fn(async () => selfAccess)
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  container.register({ availabilityAccessResolver: asValue({ resolveAvailabilityWriteAccess }) })
  await authorizePlannerAvailabilityReplay({
    operation: 'undo',
    input: {},
    ctx: {
      container,
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'current-org' },
      selectedOrganizationId: 'current-org',
    } as CommandReplayAuthorizationArgs<unknown>['ctx'],
    logEntry: {
      tenantId: 'tenant-1', organizationId: 'original-org',
      snapshotAfter: { subjectType: 'member', subjectId: 'member-1' },
    },
  })
  expect(resolveAvailabilityWriteAccess).toHaveBeenCalledWith(expect.objectContaining({
    selectedOrganizationId: 'original-org',
  }))
})

it('denies replay after access is revoked or for another member', async () => {
  const log = { snapshotAfter: { subjectType: 'member', subjectId: 'member-1' } }
  await expect(authorizePlannerAvailabilityReplay(args({ ...selfAccess, canManageSelf: false }, log)))
    .rejects.toMatchObject({ status: 403 })
  await expect(authorizePlannerAvailabilityReplay(args(selfAccess, {
    snapshotAfter: { subjectType: 'member', subjectId: 'member-2' },
  }))).rejects.toMatchObject({ status: 403 })
})

it('rechecks unavailability permission and fails closed without a subject', async () => {
  await expect(authorizePlannerAvailabilityReplay(args(selfAccess, {
    commandPayload: { __redoInput: { subjectType: 'member', subjectId: 'member-1', isAvailable: false } },
  }))).rejects.toMatchObject({ status: 403 })
  await expect(authorizePlannerAvailabilityReplay(args(selfAccess, {}))).rejects.toMatchObject({ status: 403 })
})
