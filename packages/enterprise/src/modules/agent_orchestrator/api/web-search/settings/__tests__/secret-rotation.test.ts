/** @jest-environment node */
import { asValue, createContainer } from 'awilix'
import { z } from 'zod'
import type { ModuleConfig } from '@open-mercato/core/modules/configs/data/entities'
import { createModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer, type AppContainer } from '@open-mercato/shared/lib/di/container'
import { decryptWithAesGcm, generateDek, isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import {
  CONTRACT_VERSION,
  READY,
  SECRET_PLACEHOLDER,
  createUnavailableAdapter,
  defineAdapterModule,
} from '@open-mercato/web-research'
import { GET, PUT } from '../route'
import { GET as getHealth } from '../../health/route'
import { resolveWebSearchSettings, WEB_SEARCH_CONFIG_MODULE, WEB_SEARCH_CONFIG_NAME } from '../../../../lib/webSearch/policy'
import { withRequireWriteDek } from '@open-mercato/shared/lib/testing/encryptionServiceDouble'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222'
const URL = 'http://localhost/api/agent_orchestrator/web-search/settings'
const HEALTH_URL = 'http://localhost/api/agent_orchestrator/web-search/health?probe=auto'
const SECRET = 'fixture-adapter-key'
const UNREADABLE_SECRET = 'agent_orchestrator.settings.webSearch.unreadableStoredSecret'
const createAdapter = jest.fn((_options: { apiKey?: string }) => ({
  ...createUnavailableAdapter('fixture', 'fixture'),
  readiness: () => READY,
}))
const ADAPTER = defineAdapterModule({
  id: 'fixture',
  kind: 'api',
  contractVersion: CONTRACT_VERSION,
  optionsSchema: z.object({ apiKey: z.string().min(1).optional() }),
  createAdapter,
})

function makeFixture() {
  const rows: ModuleConfig[] = []
  const deks = new Map([[TENANT, generateDek()], [OTHER_TENANT, generateDek()]])
  const retiredReadKeys = new Map<string, string[]>()
  const getReadDeks = jest.fn(async (tenantId: string) =>
    [deks.get(tenantId)!, ...(retiredReadKeys.get(tenantId) ?? [])].map((key) => ({ key })),
  )
  const flush = jest.fn(async () => {})
  const container = createContainer() as AppContainer
  container.register({
    em: asValue({
      getRepository: () => ({
        findOne: async (query: Pick<ModuleConfig, 'moduleId' | 'name' | 'tenantId'>) =>
          rows.find((row) => row.moduleId === query.moduleId && row.name === query.name && row.tenantId === query.tenantId) ?? null,
        create: (fields: Omit<ModuleConfig, 'id'>) => ({ id: 'config-fixture', ...fields }),
      }),
      persist: (row: ModuleConfig) => {
        rows.push(row)
      },
      flush,
    }),
    tenantEncryptionService: asValue(withRequireWriteDek({
      isEnabled: () => true,
      getWriteDek: async (tenantId: string) => ({ key: deks.get(tenantId) }),
      createDek: async () => null,
      getReadDeks,
    })),
    webResearchAdapterEntries: asValue([{ packageName: 'fixture', module: ADAPTER }]),
  })
  const moduleConfigService = createModuleConfigService(container)
  container.register({ moduleConfigService: asValue(moduleConfigService) })
  jest.mocked(createRequestContainer).mockResolvedValue(container)
  jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: 'fixture-user', tenantId: TENANT } as never)

  const storedKey = () => {
    const row = rows.find(({ tenantId }) => tenantId === TENANT)
    return z
      .object({ adapterOptions: z.object({ fixture: z.object({ apiKey: z.string() }) }) })
      .parse(row?.valueJson).adapterOptions.fixture.apiKey
  }
  const rotate = (keepOldForReads: boolean) => {
    const previous = deks.get(TENANT)!
    deks.set(TENANT, generateDek())
    retiredReadKeys.set(TENANT, keepOldForReads ? [previous] : [])
  }
  return { container, deks, flush, getReadDeks, moduleConfigService, storedKey, rotate }
}

function saveSettings(value: unknown) {
  return PUT(
    new Request(URL, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(value),
    }),
  )
}

describe('web-search settings keep adapter credentials across a tenant key rotation (#10655)', () => {
  it('seals the tenant row, masks the key on readback, and keeps the key through a placeholder save', async () => {
    const { container, deks, storedKey } = makeFixture()
    const write = await saveSettings({ adapterOptions: { fixture: { apiKey: SECRET } } })
    expect(write.status).toBe(200)
    const sealed = storedKey()
    expect(isEncryptedPayloadShape(sealed)).toBe(true)
    expect(decryptWithAesGcm(sealed, deks.get(TENANT)!)).toBe(SECRET)
    expect(decryptWithAesGcm(sealed, deks.get(OTHER_TENANT)!)).toBeNull()

    const readBody: unknown = await (await GET(new Request(URL))).json()
    expect(createAdapter).toHaveBeenLastCalledWith({ apiKey: SECRET })
    expect(readBody).toMatchObject({ installed: [{ id: 'fixture', options: { apiKey: SECRET_PLACEHOLDER } }] })
    expect(JSON.stringify(readBody)).not.toContain(SECRET)
    expect(JSON.stringify(readBody)).not.toContain(sealed)
    expect((await resolveWebSearchSettings(container, OTHER_TENANT)).adapterOptions).toEqual({})

    expect((await saveSettings({ adapterOptions: { fixture: { apiKey: SECRET_PLACEHOLDER } } })).status).toBe(200)
    expect(decryptWithAesGcm(storedKey(), deks.get(TENANT)!)).toBe(SECRET)
  })

  it('re-seals a credential under the new key while the old key is still readable', async () => {
    const { container, deks, storedKey, rotate } = makeFixture()
    expect((await saveSettings({ adapterOptions: { fixture: { apiKey: SECRET } } })).status).toBe(200)
    rotate(true)

    expect((await resolveWebSearchSettings(container, TENANT)).adapterOptions).toEqual({ fixture: { apiKey: SECRET } })
    expect((await saveSettings({ guardrails: { denyDomains: ['example.test'] } })).status).toBe(200)
    expect(decryptWithAesGcm(storedKey(), deks.get(TENANT)!)).toBe(SECRET)
  })

  it.each(['retired key', 'no read keys', 'temporarily unavailable'] as const)(
    'reports an unreadable stored credential with %s and skips adapter construction',
    async (keyState) => {
      const { getReadDeks, storedKey, rotate } = makeFixture()
      expect((await saveSettings({
        adapters: [{ id: 'fixture', enabled: true }],
        adapterOptions: { fixture: { apiKey: SECRET } },
      })).status).toBe(200)
      const sealed = storedKey()
      rotate(false)
      if (keyState === 'no read keys') getReadDeks.mockResolvedValue([])
      if (keyState === 'temporarily unavailable') getReadDeks.mockRejectedValue(new EncryptionUnavailableError())
      createAdapter.mockClear()

      const settings = await (await GET(new Request(URL))).json()
      expect(settings).toMatchObject({
        installed: [{
          id: 'fixture',
          options: { apiKey: SECRET_PLACEHOLDER },
          configured: false,
          configurationHint: UNREADABLE_SECRET,
        }],
      })
      const health = await (await getHealth(new Request(HEALTH_URL))).json()
      expect(health).toMatchObject({
        status: 'degraded',
        adapters: [{ id: 'fixture', enabled: true, ready: false, ok: false, probed: false, detail: UNREADABLE_SECRET }],
        problems: [{ id: 'fixture', packageName: 'fixture', reason: UNREADABLE_SECRET }],
      })
      expect(createAdapter).not.toHaveBeenCalled()
      expect(JSON.stringify({ settings, health })).not.toContain(sealed)
      expect(storedKey()).toBe(sealed)
    },
  )

  it('still constructs the adapter with a legacy plaintext credential when no read keys are available', async () => {
    const { getReadDeks, moduleConfigService } = makeFixture()
    await moduleConfigService.setValue(
      WEB_SEARCH_CONFIG_MODULE,
      WEB_SEARCH_CONFIG_NAME,
      { adapterOptions: { fixture: { apiKey: SECRET } } },
      { tenantId: TENANT },
    )
    getReadDeks.mockResolvedValue([])
    createAdapter.mockClear()

    const settings = await (await GET(new Request(URL))).json()
    expect(settings).toMatchObject({
      installed: [{ id: 'fixture', options: { apiKey: SECRET_PLACEHOLDER }, configured: true }],
    })
    expect(createAdapter).toHaveBeenLastCalledWith({ apiKey: SECRET })
  })

  it('refuses an unrelated save that would rewrite an unreadable credential and accepts an explicit replacement', async () => {
    const { deks, flush, storedKey, rotate } = makeFixture()
    expect((await saveSettings({ adapterOptions: { fixture: { apiKey: SECRET } } })).status).toBe(200)
    const sealed = storedKey()
    rotate(false)
    flush.mockClear()

    const echoed = await saveSettings({ adapterOptions: { fixture: { apiKey: SECRET_PLACEHOLDER } } })
    expect(echoed.status).toBe(503)
    expect(await echoed.json()).toEqual({ error: 'agent_orchestrator.settings.webSearch.unreadableStoredSecret' })
    expect((await saveSettings({ guardrails: { denyDomains: ['example.test'] } })).status).toBe(503)
    expect(flush).not.toHaveBeenCalled()
    expect(storedKey()).toBe(sealed)

    const replacement = 'replacement-fixture-key'
    expect((await saveSettings({ adapterOptions: { fixture: { apiKey: replacement } } })).status).toBe(200)
    expect(decryptWithAesGcm(storedKey(), deks.get(TENANT)!)).toBe(replacement)
  })
})

describe('web-search settings without a tenant key (D8, D16)', () => {
  const originalVaultAddr = process.env.VAULT_ADDR
  const originalVaultToken = process.env.VAULT_TOKEN

  beforeEach(() => {
    process.env.VAULT_ADDR = 'http://127.0.0.1:8200'
    process.env.VAULT_TOKEN = 'test-token'
  })

  afterEach(() => {
    if (originalVaultAddr === undefined) delete process.env.VAULT_ADDR
    else process.env.VAULT_ADDR = originalVaultAddr
    if (originalVaultToken === undefined) delete process.env.VAULT_TOKEN
    else process.env.VAULT_TOKEN = originalVaultToken
  })

  it('answers 503 with a translated message, the code and Retry-After, and stores nothing', async () => {
    const { deks, flush } = makeFixture()
    deks.delete(TENANT)
    const response = await saveSettings({ adapterOptions: { fixture: { apiKey: SECRET } } })
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toMatch(/^\d+$/)
    await expect(response.json()).resolves.toEqual({
      error: 'api.errors.serviceUnavailable',
      code: 'ENCRYPTION_UNAVAILABLE',
    })
    expect(flush).not.toHaveBeenCalled()
  })

  it('saves settings that carry no secret value without a key', async () => {
    const { deks } = makeFixture()
    deks.delete(TENANT)
    const response = await saveSettings({ adapterOptions: {} })
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual(
      expect.objectContaining({ secretsEncrypted: false, secretsWithoutKey: 'refused' }),
    )
  })

  it('reports secretsEncrypted on a save that carries no secret value when a key exists', async () => {
    makeFixture()
    const response = await saveSettings({ adapterOptions: {} })
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual(expect.objectContaining({ secretsEncrypted: true }))
  })
})
