import { setup } from '../setup'

describe('communication_channels setup schedules', () => {
  it.each(['seedDefaults', 'onOrganizationCreated'] as const)('registers all organization schedules through %s', async hook => {
    const register = jest.fn(async () => undefined)
    const container = {
      hasRegistration: (name: string) => name === 'schedulerService',
      resolve: (name: string) => {
        if (name === 'schedulerService') return { register }
        throw new Error(`[internal] unexpected registration: ${name}`)
      },
    }

    await setup[hook]?.({
      container,
      tenantId: 'tenant-1',
      organizationId: 'organization-2',
    } as never)

    expect(register).toHaveBeenCalledTimes(3)
    expect(register.mock.calls.map(([registration]) => registration)).toEqual(expect.arrayContaining([
      expect.objectContaining({ organizationId: 'organization-2', targetQueue: 'communication-channels-poll-tick' }),
      expect.objectContaining({ organizationId: 'organization-2', targetQueue: 'communication-channels-gmail-renew-watch' }),
      expect.objectContaining({ organizationId: 'organization-2', targetQueue: 'communication-channels-push-renew-watch' }),
    ]))
  })
})
