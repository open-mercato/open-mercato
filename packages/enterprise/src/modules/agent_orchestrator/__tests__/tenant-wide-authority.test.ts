import type { AwilixContainer } from 'awilix'
import { hasTenantWideFeatures } from '../lib/access/tenantWideAuthority'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const USER = '44444444-4444-4444-8444-444444444444'
const FEATURES = ['agent_orchestrator.agents.manage'] as const

type Access = { unrestricted: boolean; grantedOrganizationIds?: string[] }

function makeContainer(options: {
  access?: Access | Error
  organizations?: Array<{ id: string; ancestorIds?: unknown }>
  rbac?: unknown
}) {
  const execute = jest.fn(async () => options.organizations ?? [{ id: ORG_A, ancestorIds: [] }, { id: ORG_B, ancestorIds: [] }])
  const resolveFeatureOrganizationAccess = jest.fn(async () => {
    if (options.access instanceof Error) throw options.access
    const access = options.access ?? { unrestricted: false, grantedOrganizationIds: [] }
    return {
      unrestricted: access.unrestricted,
      filterOrganizationIds: (candidates: ReadonlyArray<{ id: string }>) =>
        candidates.map(({ id }) => id).filter((id) => access.unrestricted || (access.grantedOrganizationIds ?? []).includes(id)),
    }
  })
  const container = {
    resolve: (token: string) => {
      if (token === 'rbacService') return options.rbac === undefined ? { resolveFeatureOrganizationAccess } : options.rbac
      if (token === 'em') return { getConnection: () => ({ execute }) }
      throw new Error(`unexpected token ${token}`)
    },
  } as unknown as AwilixContainer
  return { container, execute, resolveFeatureOrganizationAccess }
}

const auth = { sub: USER, tenantId: TENANT, orgId: ORG_A }

describe('hasTenantWideFeatures', () => {
  it('allows an unrestricted principal without listing organizations', async () => {
    const { container, execute, resolveFeatureOrganizationAccess } = makeContainer({ access: { unrestricted: true } })
    await expect(hasTenantWideFeatures(container, auth, TENANT, FEATURES)).resolves.toBe(true)
    expect(resolveFeatureOrganizationAccess).toHaveBeenCalledWith(USER, FEATURES, { tenantId: TENANT })
    expect(execute).not.toHaveBeenCalled()
  })

  it('allows a principal granted the features in every live organization', async () => {
    const { container, execute } = makeContainer({ access: { unrestricted: false, grantedOrganizationIds: [ORG_A, ORG_B] } })
    await expect(hasTenantWideFeatures(container, auth, TENANT, FEATURES)).resolves.toBe(true)
    expect(execute).toHaveBeenCalledWith(expect.stringContaining('deleted_at is null'), [TENANT])
  })

  it('denies a principal granted the features in only some organizations', async () => {
    const { container } = makeContainer({ access: { unrestricted: false, grantedOrganizationIds: [ORG_A] } })
    await expect(hasTenantWideFeatures(container, auth, TENANT, FEATURES)).resolves.toBe(false)
  })

  it('passes ancestor ids so grants on a parent organization cover its children', async () => {
    const filter = jest.fn((candidates: ReadonlyArray<{ id: string; ancestorIds?: readonly string[] | null }>) =>
      candidates.filter((candidate) => candidate.id === ORG_A || (candidate.ancestorIds ?? []).includes(ORG_A)).map(({ id }) => id),
    )
    const container = {
      resolve: (token: string) => {
        if (token === 'rbacService') {
          return { resolveFeatureOrganizationAccess: async () => ({ unrestricted: false, filterOrganizationIds: filter }) }
        }
        if (token === 'em') {
          return {
            getConnection: () => ({
              execute: async () => [
                { id: ORG_A, ancestorIds: [] },
                { id: ORG_B, ancestorIds: JSON.stringify([ORG_A]) },
              ],
            }),
          }
        }
        throw new Error(`unexpected token ${token}`)
      },
    } as unknown as AwilixContainer
    await expect(hasTenantWideFeatures(container, auth, TENANT, FEATURES)).resolves.toBe(true)
    expect(filter).toHaveBeenCalledWith([
      { id: ORG_A, ancestorIds: [] },
      { id: ORG_B, ancestorIds: [ORG_A] },
    ])
  })

  it('denies a restricted principal when the tenant has no live organization', async () => {
    const { container } = makeContainer({ access: { unrestricted: false, grantedOrganizationIds: [] }, organizations: [] })
    await expect(hasTenantWideFeatures(container, auth, TENANT, FEATURES)).resolves.toBe(false)
  })

  it('fails closed without auth, without a tenant, or for another tenant', async () => {
    const { container, resolveFeatureOrganizationAccess } = makeContainer({ access: { unrestricted: true } })
    await expect(hasTenantWideFeatures(container, null, TENANT, FEATURES)).resolves.toBe(false)
    await expect(hasTenantWideFeatures(container, auth, null, FEATURES)).resolves.toBe(false)
    await expect(
      hasTenantWideFeatures(container, auth, '55555555-5555-4555-8555-555555555555', FEATURES),
    ).resolves.toBe(false)
    expect(resolveFeatureOrganizationAccess).not.toHaveBeenCalled()
  })

  it('fails closed when RBAC throws or cannot resolve organization access', async () => {
    await expect(
      hasTenantWideFeatures(makeContainer({ access: new Error('rbac down') }).container, auth, TENANT, FEATURES),
    ).resolves.toBe(false)
    await expect(
      hasTenantWideFeatures(makeContainer({ rbac: { loadAcl: jest.fn() } }).container, auth, TENANT, FEATURES),
    ).resolves.toBe(false)
  })
})
