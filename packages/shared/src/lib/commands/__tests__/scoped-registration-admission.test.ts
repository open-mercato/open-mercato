import { asFunction, asValue, createContainer } from 'awilix'
import { CommandBus } from '../command-bus'
import { commandRegistry, registerCommand } from '../registry'
import type { CommandRuntimeContext } from '../types'
import { SafeCommandPreconditionError } from '../safe-recovery-contract'
import { buildScopedContainerFromResolve } from '../../di/scopedContainer'

const tenantId = '11111111-1111-4111-8111-111111111111'
const commandId = 'test.scoped-registration-admission'

function fixture() {
  const parent = createContainer()
  const prepare = jest.fn(async () => undefined)
  const execute = jest.fn(async () => ({ value: 'legacy' }))
  registerCommand({ id: commandId, prepare, execute })
  const scoped = buildScopedContainerFromResolve(parent.resolve.bind(parent), parent.hasRegistration.bind(parent))
  const ctx: CommandRuntimeContext = {
    container: scoped as unknown as CommandRuntimeContext['container'],
    auth: { sub: 'service', tenantId, orgId: null },
    organizationScope: null, selectedOrganizationId: null, organizationIds: null,
  }
  return { parent, scoped, ctx, prepare, execute, bus: new CommandBus() }
}

afterEach(() => commandRegistry.clear())

it('allows proven absent recovery registration through the actual scoped adapter and command bus', async () => {
  const { bus, ctx, prepare, execute } = fixture()
  await expect(bus.execute(commandId, { input: {}, ctx })).resolves.toMatchObject({ result: { value: 'legacy' } })
  expect(prepare).toHaveBeenCalledTimes(1)
  expect(execute).toHaveBeenCalledTimes(1)
})

it('invokes registered recovery protection with exact scope before preparation through the actual adapter', async () => {
  const { parent, bus, ctx, prepare, execute } = fixture()
  const admission = jest.fn(async () => { throw new SafeCommandPreconditionError('migration_required') })
  parent.register({ commandOperationLedger: asValue({ protocol: 'command-recovery/v1', assertLegacyWriteAllowed: admission }) })
  await expect(bus.execute(commandId, { input: {}, ctx })).rejects.toMatchObject({ reason: 'migration_required', mutationStarted: false })
  expect(admission).toHaveBeenCalledWith({ tenantId, organizationId: null }, commandId, 'execute')
  expect(prepare).not.toHaveBeenCalled()
  expect(execute).not.toHaveBeenCalled()
})

it('keeps registered ledger construction failures fail-closed under the command bus error contract', async () => {
  const { parent, bus, ctx, prepare, execute } = fixture()
  const failure = new Error('[internal] Registered recovery ledger cannot be constructed')
  const construct = jest.fn(() => { throw failure })
  parent.register({ commandOperationLedger: asFunction(construct) })
  await expect(bus.execute(commandId, { input: {}, ctx })).rejects.toMatchObject({ reason: 'ledger_unavailable', mutationStarted: false })
  expect(construct).toHaveBeenCalledTimes(1)
  expect(prepare).not.toHaveBeenCalled()
  expect(execute).not.toHaveBeenCalled()
})

it('does not classify a registered undefined ledger as absent', async () => {
  const { parent, bus, ctx, prepare, execute } = fixture()
  parent.register({ commandOperationLedger: asValue(undefined) })
  await expect(bus.execute(commandId, { input: {}, ctx })).rejects.toThrow()
  expect(prepare).not.toHaveBeenCalled()
  expect(execute).not.toHaveBeenCalled()
})

it.each(['unknown', 'invalid'] as const)('refuses %s authority before preparation without resolving a ledger', async (kind) => {
  const { bus, ctx, prepare, execute } = fixture()
  const resolve = jest.fn(() => undefined) as <T = unknown>(name: string) => T
  const capability = kind === 'unknown' ? undefined : (() => undefined) as unknown as (name: string) => boolean
  const scoped = buildScopedContainerFromResolve(resolve, capability)
  await expect(bus.execute(commandId, { input: {}, ctx: { ...ctx, container: scoped as unknown as CommandRuntimeContext['container'] } })).rejects.toThrow('registration membership')
  expect(resolve).not.toHaveBeenCalled()
  expect(prepare).not.toHaveBeenCalled()
  expect(execute).not.toHaveBeenCalled()
})
