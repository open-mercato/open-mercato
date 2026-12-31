import { asValue, createContainer } from 'awilix'
import { asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { ModuleConfig } from '../../../configs/data/entities'
import { createModuleConfigService } from '../../../configs/lib/module-config-service'
import { type NotificationDeliveryConfig, NOTIFICATIONS_DELIVERY_CONFIG_KEY, resolveNotificationDeliveryConfig, saveNotificationDeliveryConfig } from '../../lib/deliveryConfig'

const tenantA = '11111111-1111-4111-8111-111111111111'
const tenantB = '22222222-2222-4222-8222-222222222222'
const instanceConfig = {
  appUrl: 'https://operator.example',
  panelPath: '/backend/notifications',
  strategies: { email: { enabled: true, from: 'operator@example.com', replyTo: 'support@example.com' } },
}
let auth: { sub: string; tenantId: string | null; orgId: string | null; actorTenantId?: string; isSuperAdmin?: boolean } | null
let configServiceEnabled = true
const guardEnforce = jest.fn(async (_input: unknown): Promise<void> => undefined)
const rows = new Map<string | null, ModuleConfig>()
const cache = new Map<string, unknown>()
const repository = {
  findOne: jest.fn(async ({ tenantId }: { tenantId: string | null }) => rows.get(tenantId) ?? null),
  create: (value: ModuleConfig) => value,
}
const em = {
  getRepository: () => repository,
  find: async () => [],
  persist: (record: ModuleConfig) => rows.set(record.tenantId ?? null, record),
  flush: async () => undefined,
}
const configScopes: Array<{ em: unknown; cache: unknown }> = []
const configDisposed = jest.fn()
const configInstances: Array<ReturnType<typeof createModuleConfigService>> = []
const transactionEm = { ...em }
const createConfigRegistration = () => asScopedService((scope) => {
  configScopes.push({ em: scope.resolve('em'), cache: scope.resolve('cache') })
  if (!configServiceEnabled) return undefined
  const service = createModuleConfigService(scope)
  configInstances.push(service)
  return service
}).disposer((service) => { configDisposed(service) })
const container = createContainer().register({
  commandOptimisticLockGuardService: asValue({ enforce: guardEnforce }),
  rbacService: asValue({
    loadAcl: async () => ({
      isSuperAdmin: Boolean(auth?.isSuperAdmin),
      features: ['notifications.manage'],
      organizations: null,
    }),
    resolveFeatureOrganizationAccess: async () => ({ unrestricted: true, filterOrganizationIds: () => [] }),
  }),
  moduleConfigService: createConfigRegistration(),
  em: asValue(em),
  cache: asValue({
    get: async (key: string) => cache.get(key),
    delete: async (key: string) => { cache.delete(key) },
    set: async (key: string, value: unknown) => { cache.set(key, value) },
    deleteByTags: async () => { cache.clear() },
  }),
})

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: async () => auth }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: async () => container }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: (_key: string, fallback?: string) => fallback ?? _key }),
}))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: async () => ({ ok: true, runAfterSuccess: async () => undefined }),
}))

jest.mock('@open-mercato/shared/lib/db/advisoryLock', () => ({
  withAdvisoryXactLock: async (_em: unknown, _key: string, operation: (transactionEm: unknown) => Promise<unknown>) => operation(transactionEm),
}))

import { GET, POST } from '../settings/route'

const request = (body?: unknown, updatedAt?: string) => new Request('https://untrusted-host.example/api/notifications/settings', {
  method: body === undefined ? 'GET' : 'POST',
  headers: { 'content-type': 'application/json', ...(updatedAt ? { 'x-om-ext-optimistic-lock-expected-updated-at': updatedAt } : {}) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})
const readSettings = async () => {
  const response = await GET(request())
  expect(response.status).toBe(200)
  return ((await response.json()) as { settings: NotificationDeliveryConfig }).settings
}

describe('notification settings route with the real scoped module config service and cache', () => {
  beforeEach(() => {
    configServiceEnabled = true
    configScopes.length = 0
    configInstances.length = 0
    configDisposed.mockClear()
    container.register({ moduleConfigService: createConfigRegistration() })
    guardEnforce.mockReset().mockResolvedValue(undefined)
    rows.clear()
    cache.clear()
    repository.findOne.mockClear()
    rows.set(null, {
      moduleId: 'notifications', name: NOTIFICATIONS_DELIVERY_CONFIG_KEY, valueJson: instanceConfig,
      tenantId: null, organizationId: null, createdAt: new Date(), updatedAt: new Date(),
    } as ModuleConfig)
    auth = { sub: 'admin-a', tenantId: tenantA, orgId: null }
  })

  it('resolves uncached transaction settings through the configured service and disposes its child scope', async () => {
    const response = await POST(request({ strategies: { email: { replyTo: 'scoped@example.com' } } }))

    expect(response.status).toBe(200)
    expect(configScopes).toHaveLength(2)
    expect(configScopes[0].em).toBe(em)
    expect(configScopes[1]).toEqual({ em: transactionEm, cache: null })
    expect(configDisposed.mock.calls.filter(([service]) => service === configInstances[1])).toHaveLength(1)
    expect(container.resolve('em')).toBe(em)
    expect(container.resolve('cache')).not.toBeNull()
    expect(rows.get(tenantA)?.valueJson).toEqual(expect.objectContaining({
      strategies: expect.objectContaining({ email: expect.objectContaining({ replyTo: 'scoped@example.com' }) }),
    }))
  })

  it('disposes the transactional service without persisting when a lock guard refuses the write', async () => {
    guardEnforce.mockRejectedValueOnce(new CrudHttpError(409, { error: 'Conflict', code: 'record_lock_conflict' }))

    expect((await POST(request({ panelPath: '/backend/alerts' }))).status).toBe(409)
    expect(configScopes).toHaveLength(2)
    expect(configScopes[1]).toEqual({ em: transactionEm, cache: null })
    expect(configDisposed.mock.calls.filter(([service]) => service === configInstances[1])).toHaveLength(1)
    expect(rows.has(tenantA)).toBe(false)
  })

  it('does not persist settings when the config service is disabled after installation', async () => {
    configServiceEnabled = false

    const response = await POST(request({ strategies: { email: { enabled: false } } }))

    expect(response.status).toBe(500)
    expect(rows.has(tenantA)).toBe(false)
    expect(rows.get(null)?.valueJson).toEqual(instanceConfig)
  })

  it('awaits the optional command lock guard before persisting settings', async () => {
    guardEnforce.mockRejectedValueOnce(new CrudHttpError(409, { error: 'Conflict', code: 'record_lock_conflict' }))

    const response = await POST(request({ strategies: { email: { enabled: false } } }))

    expect(response.status).toBe(409)
    expect(guardEnforce).toHaveBeenCalledWith(expect.objectContaining({
      resourceKind: 'notifications.settings',
      resourceId: tenantA,
    }))
    expect(rows.has(tenantA)).toBe(false)
    expect(rows.get(null)?.valueJson).toEqual(instanceConfig)
  })

  it('isolates tenant settings, cached defaults, senders and switches without mutating the instance fallback', async () => {
    const original = JSON.stringify(rows.get(null)?.valueJson)
    auth!.tenantId = tenantB
    const beforeB = await readSettings()
    auth!.tenantId = tenantA
    expect((await readSettings()).strategies.email.replyTo).toBe('support@example.com')
    const response = await POST(request({
      tenantId: tenantB,
      appUrl: 'https://operator.example/tenant-a',
      strategies: { email: { enabled: false, from: 'tenant-a@example.com', replyTo: 'reply-a@example.com', subjectPrefix: '[A]' } },
    }))
    expect(response.status).toBe(200)
    expect(rows.has(tenantA)).toBe(true)
    expect(rows.has(tenantB)).toBe(false)
    expect((await readSettings()).strategies.email).toEqual(expect.objectContaining({ enabled: false, replyTo: 'reply-a@example.com' }))
    auth!.tenantId = tenantB
    expect(await readSettings()).toEqual(beforeB)
    expect(JSON.stringify(rows.get(null)?.valueJson)).toBe(original)
    const deliveryA = await resolveNotificationDeliveryConfig(container, { tenantId: tenantA })
    const deliveryB = await resolveNotificationDeliveryConfig(container, { tenantId: tenantB })
    expect(deliveryA.strategies.email.from).toBe('tenant-a@example.com')
    expect(deliveryB.strategies.email.from).toBe('operator@example.com')
  })

  it.each([
    'https://attacker.example', 'https://operator.example.attacker.example',
    'https://operator.example@attacker.example', 'https://user@operator.example',
    'http://operator.example', 'https://operator.example:444', 'javascript:alert(1)',
    'https://untrusted-host.example',
  ])('rejects a tenant appUrl outside the trusted origin: %s', async (appUrl) => {
    expect((await POST(request({ appUrl }))).status).toBe(400)
    expect(rows.has(tenantA)).toBe(false)
  })

  it('also rejects unsafe origins in scoped server writes and sanitizes existing tenant rows at delivery', async () => {
    await expect(saveNotificationDeliveryConfig(container, { appUrl: 'https://attacker.example' }, { tenantId: tenantA })).rejects.toThrow('instance origin')
    rows.set(tenantA, { ...rows.get(null)!, tenantId: tenantA, valueJson: { ...instanceConfig, appUrl: 'https://attacker.example' } })
    const config = await resolveNotificationDeliveryConfig(container, { tenantId: tenantA })
    expect(config.appUrl).toBe(instanceConfig.appUrl)
  })

  it('keeps legacy server calls compatible and tenant fallback read-only', async () => {
    expect((await resolveNotificationDeliveryConfig(container)).appUrl).toBe(instanceConfig.appUrl)
    await saveNotificationDeliveryConfig(container, { ...instanceConfig, panelPath: '/backend/alerts' })
    expect(rows.get(null)?.valueJson).toEqual(expect.objectContaining({ panelPath: '/backend/alerts' }))
  })

  it('uses the selected authenticated tenant ahead of the actor tenant', async () => {
    auth!.tenantId = tenantB
    auth!.actorTenantId = tenantA
    auth!.isSuperAdmin = true
    const response = await POST(request({ strategies: { email: { enabled: false } } }))
    expect(response.status).toBe(200)
    expect(rows.has(tenantB)).toBe(true)
    expect(rows.has(tenantA)).toBe(false)
  })

  it('fails closed for tenantless reads and writes, including superadmins', async () => {
    auth!.tenantId = null
    auth!.isSuperAdmin = true
    expect((await GET(request())).status).toBe(403)
    expect((await POST(request({ strategies: { email: { enabled: false } } }))).status).toBe(403)
    expect(repository.findOne).not.toHaveBeenCalled()
  })

  it('keeps an actor tenant fallback scoped and rejects unauthenticated access', async () => {
    auth!.tenantId = null
    auth!.actorTenantId = tenantA
    const response = await POST(request({ panelPath: '/backend/alerts' }))
    const body = await response.json()
    expect({ status: response.status, error: body.error }).toEqual({ status: 200, error: undefined })
    expect(rows.has(tenantA)).toBe(true)
    expect((await readSettings()).appUrl).toBe(instanceConfig.appUrl)
    auth = null
    expect((await GET(request())).status).toBe(401)
    expect((await POST(request({}))).status).toBe(401)
  })


  it('rejects a stale inherited version after the first tenant override and accepts a refreshed save', async () => {
    rows.get(null)!.updatedAt = new Date('2026-11-01T00:00:00.000Z')
    const initial = await (await GET(request())).json()
    expect(initial.updatedAt).toBe('2026-11-01T00:00:00.000Z')
    const first = await POST(request({ strategies: { email: { replyTo: 'first@example.com' } } }, initial.updatedAt))
    expect(first.status).toBe(200)
    const saved = await first.json()
    expect(saved.updatedAt).not.toBe(initial.updatedAt)
    const stale = await POST(request({ strategies: { email: { replyTo: 'lost@example.com' } } }, initial.updatedAt))
    expect(stale.status).toBe(409)
    expect(await stale.json()).toMatchObject({ code: 'optimistic_lock_conflict', currentUpdatedAt: saved.updatedAt, expectedUpdatedAt: initial.updatedAt })
    expect((await readSettings()).strategies.email.replyTo).toBe('first@example.com')
    const refreshed = await POST(request({ strategies: { email: { replyTo: 'second@example.com' } } }, saved.updatedAt))
    expect(refreshed.status).toBe(200)
    expect((await readSettings()).strategies.email.replyTo).toBe('second@example.com')
  })

  it('returns a stable initial version without a config row and protects its first override', async () => {
    rows.clear()
    const initial = await (await GET(request())).json()
    expect(initial.updatedAt).toBe('1970-01-01T00:00:00.000Z')
    expect((await POST(request({ strategies: { email: { replyTo: 'first@example.com' } } }, initial.updatedAt))).status).toBe(200)
    expect((await POST(request({ strategies: { email: { replyTo: 'stale@example.com' } } }, initial.updatedAt))).status).toBe(409)
    expect((await readSettings()).strategies.email.replyTo).toBe('first@example.com')
  })

  it('explicitly refuses disabling the always-on in-app strategy without changing state', async () => {
    const before = await readSettings()
    expect((await POST(request({ strategies: { database: { enabled: false } } }))).status).toBe(400)
    expect(await readSettings()).toEqual(before)
    expect((await readSettings()).strategies.database.enabled).toBe(true)
  })

  it.each(['replyTo', 'from'])('rejects invalid %s mailboxes and header injection without changing settings', async (field) => {
    const initial = await readSettings()
    for (const value of ['invalid-email', 'valid@example.com\r\nBcc: attacker@example.com', 'valid@example.com\n']) {
      expect((await POST(request({ strategies: { email: { [field]: value } } }))).status).toBe(400)
      expect(await readSettings()).toEqual(initial)
    }
    expect((await POST(request({ strategies: { email: { [field]: 'Support <support@example.com>' } } }))).status).toBe(200)
  })

  it('rejects a tenant appUrl when no operator origin is configured', async () => {
    rows.get(null)!.valueJson = { ...instanceConfig, appUrl: undefined }
    const envKeys = ['APPLICATION_URL', 'NEXT_PUBLIC_APP_URL', 'APP_URL'] as const
    const previous = envKeys.map((key) => process.env[key])
    for (const key of envKeys) delete process.env[key]
    try {
      expect((await POST(request({ appUrl: 'https://attacker.example' }))).status).toBe(400)
    } finally {
      envKeys.forEach((key, index) => {
        if (previous[index] === undefined) delete process.env[key]
        else process.env[key] = previous[index]
      })
    }
  })
})
