import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { requireTenantWideWriteAccess } from '../tenantWideWriteAccess'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

const FEATURES = ['catalog.settings.manage'] as const

function containerWith(access: { unrestricted: boolean } | 'missing') {
  return {
    resolve: (name: string) => {
      if (name !== 'rbacService') throw new Error(`[internal] unexpected DI token ${name}`)
      if (access === 'missing') throw new Error('[internal] rbacService missing')
      return {
        resolveFeatureOrganizationAccess: jest.fn(async () => ({
          unrestricted: access.unrestricted,
          filterOrganizationIds: () => [],
        })),
      }
    },
  }
}

describe('requireTenantWideWriteAccess', () => {
  it('allows a caller who holds the feature for every organization', async () => {
    await expect(
      requireTenantWideWriteAccess({
        container: containerWith({ unrestricted: true }),
        userId: 'user-1',
        tenantId: 'tenant-1',
        features: FEATURES,
      }),
    ).resolves.toBeUndefined()
  })

  it('rejects a caller limited to some organizations', async () => {
    await expect(
      requireTenantWideWriteAccess({
        container: containerWith({ unrestricted: false }),
        userId: 'user-1',
        tenantId: 'tenant-1',
        features: FEATURES,
      }),
    ).rejects.toMatchObject({ status: 403 } satisfies Partial<CrudHttpError>)
  })

  it('fails closed when rbacService is unavailable', async () => {
    await expect(
      requireTenantWideWriteAccess({
        container: containerWith('missing'),
        userId: 'user-1',
        tenantId: 'tenant-1',
        features: FEATURES,
      }),
    ).rejects.toMatchObject({ status: 403 } satisfies Partial<CrudHttpError>)
  })

  it('skips the check for a system actor', async () => {
    await expect(
      requireTenantWideWriteAccess({
        container: containerWith('missing'),
        userId: null,
        tenantId: null,
        features: FEATURES,
        systemActor: true,
      }),
    ).resolves.toBeUndefined()
  })
})
