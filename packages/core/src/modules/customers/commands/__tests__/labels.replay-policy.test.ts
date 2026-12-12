import { asValue, createContainer, InjectionMode } from 'awilix'
import { commandRegistry } from '@open-mercato/shared/lib/commands'
import '../labels'

it('rechecks the original label target feature for historical replay', async () => {
  let allowed = true
  const userHasAllFeatures = jest.fn(async (_userId: string, features: string[]) =>
    allowed && features[0] === 'customers.companies.manage')
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  container.register({ rbacService: asValue({ userHasAllFeatures }) })
  const command = commandRegistry.get('customers.labels.assign')
  expect(command?.authorizeReplay).toBeDefined()
  const args = {
    operation: 'undo',
    input: {},
    ctx: { container, auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' } },
    logEntry: {
      commandId: 'customers.labels.assign',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      snapshotAfter: { entityKind: 'company' },
    },
  } as const
  await expect(command!.authorizeReplay!(args as never)).resolves.toBeUndefined()
  expect(userHasAllFeatures).toHaveBeenCalledWith('user-1', ['customers.companies.manage'], {
    tenantId: 'tenant-1', organizationId: 'org-1',
  })

  allowed = false
  await expect(command!.authorizeReplay!(args as never)).rejects.toMatchObject({ status: 403 })
})

it('fails closed when the historical label target cannot be established', async () => {
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  const command = commandRegistry.get('customers.labels.unassign')
  await expect(command!.authorizeReplay!({
    operation: 'undo',
    input: {},
    ctx: { container, auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' } },
    logEntry: { tenantId: 'tenant-1', organizationId: 'org-1' },
  } as never)).rejects.toMatchObject({ status: 403 })
})
