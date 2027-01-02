import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveUserDataSubject } from '@open-mercato/core/modules/auth/lib/userDataSubject'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { GET as getShares } from '../shares/route'
import { GET as getShared } from '../shared/route'
import { GET as getAttention } from '../../attention/route'
import { POST as postAttentionState } from '../../attention/state/route'

const keyActor = 'api_key:44444444-4444-4444-8444-444444444444'
const boundUser = '33333333-3333-4333-8333-333333333333'
const auth = { sub: keyActor, userId: boundUser, isApiKey: true, tenantId: 'tenant-1', orgId: 'org-1' }
const rbacService = {
  userHasAllFeatures: jest.fn(async () => true),
  getGrantedFeatures: jest.fn(async () => []),
  getEffectiveFeatures: jest.fn(async () => []),
}
const em = { fork: () => em, transactional: async (operation: (transaction: EntityManager) => Promise<unknown>) => operation(em as unknown as EntityManager), execute: jest.fn(), persist: jest.fn(), remove: jest.fn(), create: jest.fn((_entity: unknown, data: unknown) => data), flush: jest.fn() }
const services: Record<string, unknown> = {
  em,
  rbacService,
  cache: { get: jest.fn(), set: jest.fn() },
  analyticsRegistry: { getRequiredFeatures: () => [] },
}
const container = { resolve: (name: string) => services[name] }

jest.mock('@open-mercato/core/modules/auth/lib/userDataSubject', () => ({ resolveUserDataSubject: jest.fn() }))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: async () => auth }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: async () => container }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ locale: 'en', translate: (key: string, fallback?: string) => fallback ?? key }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async () => []),
  findOneWithDecryption: jest.fn(async () => null),
}))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn(async () => ({ ok: true, runAfterSuccess: async () => undefined })),
}))
jest.mock('@open-mercato/shared/modules/analytics', () => ({
  ...jest.requireActual('@open-mercato/shared/modules/analytics'),
  getAllAnalyticsAttentionRules: () => [{ id: 'sales.orders.unpaid' }],
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({
    selectedId: auth.orgId,
    filterIds: [auth.orgId],
    allowedIds: [auth.orgId],
    tenantId: auth.tenantId,
  }),
  resolveAuthorizedOrganizationIdForRequest: jest.fn(async () => auth.orgId),
}))

const resolveSubject = jest.mocked(resolveUserDataSubject)
const findMany = jest.mocked(findWithDecryption)
const findOne = jest.mocked(findOneWithDecryption)

const calls = {
  'GET /views/shares': () => getShares(new Request('http://localhost/api/dashboards/views/shares?all=1')),
  'GET /views/shared': () => getShared(new Request('http://localhost/api/dashboards/views/shared')),
  'GET /attention': () => getAttention(new Request('http://localhost/api/dashboards/attention')),
  'POST /attention/state': () => postAttentionState(new Request('http://localhost/api/dashboards/attention/state', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ruleId: 'sales.orders.unpaid', action: 'restore' }),
  })),
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe.each(Object.entries(calls))('%s with an API key', (_name, call) => {
  it('reads and writes the data of the user the key is bound to', async () => {
    resolveSubject.mockResolvedValue(boundUser)

    const response = await call()

    expect(response.status).toBe(200)
    const subjects = [...findMany.mock.calls, ...findOne.mock.calls].map(([, , where]) => {
      const filter = where as Record<string, unknown>
      return filter.ownerUserId ?? filter.userId ?? filter.user
    })
    expect(subjects.length).toBeGreaterThan(0)
    expect(subjects[0]).toBe(boundUser)
    expect(subjects).not.toContain(keyActor)
  })

  it('refuses a key with no bound user before touching any data', async () => {
    resolveSubject.mockResolvedValue(null)

    const response = await call()

    expect(response.status).toBe(403)
    expect(findMany).not.toHaveBeenCalled()
    expect(findOne).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })
})

test('a stale selected organization cannot update attention state in the home organization', async () => {
  resolveSubject.mockResolvedValue(boundUser)
  jest.mocked(resolveAuthorizedOrganizationIdForRequest).mockRejectedValueOnce(
    new CrudHttpError(422, { code: 'organization_selection_invalid' }),
  )

  const response = await calls['POST /attention/state']()

  expect(response.status).toBe(422)
  expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
  expect(findOne).not.toHaveBeenCalled()
  expect(em.flush).not.toHaveBeenCalled()
})
