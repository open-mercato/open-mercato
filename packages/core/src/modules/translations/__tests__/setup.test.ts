import { asValue, createContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { setup } from '../setup'

const tenantId = '20e06bc3-b239-446a-899d-481d6d28bc32'
const organizationId = '999523ef-b1af-4529-be61-a7dc1b1a3e98'
const em = {} as EntityManager

describe('translation outbox schedule setup', () => {
  it('registers the same tenant-scoped outbox schedule on tenant creation and reseeding', async () => {
    const register = jest.fn(async (_registration: unknown) => undefined)
    const container = createContainer().register('schedulerService', asValue({ register }))
    const context = { em, tenantId, organizationId, container }

    await setup.onTenantCreated?.(context)
    await setup.seedDefaults?.(context)

    expect(register).toHaveBeenCalledTimes(2)
    expect(register).toHaveBeenCalledWith(expect.objectContaining({
      tenantId,
      scopeType: 'tenant',
      targetQueue: 'translations-reindex-outbox',
      targetPayload: { scope: { tenantId } },
    }))
    expect(register.mock.calls[0][0]).toEqual(register.mock.calls[1][0])
  })

  it('skips scheduling when the optional scheduler is disabled', async () => {
    const context = { em, tenantId, organizationId, container: createContainer() }
    await expect(setup.seedDefaults?.(context)).resolves.toBeUndefined()
  })
})
