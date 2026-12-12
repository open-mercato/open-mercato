import { asValue, createContainer, InjectionMode } from 'awilix'
import type { CommandRuntimeContext } from '../types'
import { hasReplayFeatures, requireReplayFeatures } from '../replay-features'

it('checks the original action scope and denies revoked access', async () => {
  let allowed = true
  const userHasAllFeatures = jest.fn(async () => allowed)
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  container.register({ rbacService: asValue({ userHasAllFeatures }) })
  const ctx = {
    container,
    auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'current-org' },
    selectedOrganizationId: 'current-org',
  } as CommandRuntimeContext
  const log = { tenantId: 'tenant-1', organizationId: null }
  await requireReplayFeatures(ctx, log, ['records.manage'])
  expect(userHasAllFeatures).toHaveBeenCalledWith('user-1', ['records.manage'], {
    tenantId: 'tenant-1', organizationId: null,
  })
  allowed = false
  await expect(requireReplayFeatures(ctx, log, ['records.manage'])).rejects.toMatchObject({ status: 403 })
})

it('fails closed when transactional RBAC is unavailable', async () => {
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  container.register({ rbacService: asValue({ userHasAllFeatures: async () => true }) })
  const ctx = {
    container,
    auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: null },
    transactionalEm: {},
  } as CommandRuntimeContext
  expect(await hasReplayFeatures(ctx, { tenantId: 'tenant-1', organizationId: null }, ['records.manage'])).toBe(false)
})
