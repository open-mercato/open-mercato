/** @jest-environment node */
import { asValue, createContainer } from 'awilix'
import type { ModuleConfig } from '@open-mercato/core/modules/configs/data/entities'
import { createModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer, type AppContainer } from '@open-mercato/shared/lib/di/container'
import { WEB_SEARCH_CONFIG_MODULE, WEB_SEARCH_CONFIG_NAME } from '../../../../lib/webSearch/policy'
import { GET, PUT } from '../route'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const URL = 'http://localhost/api/agent_orchestrator/web-search/settings'
const LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'
const NOT_YET_SAVED_VERSION = new Date(0).toISOString()

function makeFixture() {
  const rows: ModuleConfig[] = []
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
  })
  container.register({ moduleConfigService: asValue(createModuleConfigService(container)) })
  jest.mocked(createRequestContainer).mockResolvedValue(container)
  jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: 'fixture-user', tenantId: TENANT } as never)
  const storedValue = () => rows.find((row) => row.tenantId === TENANT)?.valueJson as Record<string, unknown> | undefined
  return { rows, flush, storedValue }
}

async function read(): Promise<{ updatedAt: string | null }> {
  return (await GET(new Request(URL))).json()
}

async function save(value: unknown, version?: string) {
  await new Promise((resolve) => setTimeout(resolve, 5))
  return PUT(
    new Request(URL, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...(version ? { [LOCK_HEADER]: version } : {}) },
      body: JSON.stringify(value),
    }),
  )
}

describe('web-search settings optimistic lock (#11736)', () => {
  const originalLockEnv = process.env.OM_OPTIMISTIC_LOCK

  afterEach(() => {
    if (originalLockEnv === undefined) delete process.env.OM_OPTIMISTIC_LOCK
    else process.env.OM_OPTIMISTIC_LOCK = originalLockEnv
  })

  it('rejects a stale save with 409 and leaves the stored row unchanged', async () => {
    const { flush, storedValue } = makeFixture()
    expect((await save({ softDeadlineMs: 4000 })).status).toBe(200)
    const loaded = (await read()).updatedAt as string

    expect((await save({ hardDeadlineMs: 61000 }, loaded)).status).toBe(200)
    flush.mockClear()
    const stale = await save({ softDeadlineMs: 5000, hardDeadlineMs: 60000 }, loaded)

    expect(stale.status).toBe(409)
    await expect(stale.json()).resolves.toMatchObject({ code: 'optimistic_lock_conflict', expectedUpdatedAt: loaded })
    expect(flush).not.toHaveBeenCalled()
    expect(storedValue()).toMatchObject({ softDeadlineMs: 4000, hardDeadlineMs: 61000 })
  })

  it('accepts consecutive saves that carry the returned version', async () => {
    makeFixture()
    const first: { updatedAt: string } = await (await save({ softDeadlineMs: 4000 }, NOT_YET_SAVED_VERSION)).json()
    const second = await save({ softDeadlineMs: 4500 }, first.updatedAt)
    expect(second.status).toBe(200)
    const secondBody: { updatedAt: string } = await second.json()
    expect(secondBody.updatedAt).not.toBe(first.updatedAt)
    expect((await read()).updatedAt).toBe(secondBody.updatedAt)
    expect((await save({ softDeadlineMs: 5000 }, secondBody.updatedAt)).status).toBe(200)
  })

  it('keeps last-write-wins for a request without the header', async () => {
    const { storedValue } = makeFixture()
    expect((await save({ softDeadlineMs: 4000 })).status).toBe(200)
    expect((await save({ softDeadlineMs: 4500 })).status).toBe(200)
    expect(storedValue()).toMatchObject({ softDeadlineMs: 4500 })
  })

  it('accepts the first save over an inherited instance value and conflicts a second first save', async () => {
    const { rows, storedValue } = makeFixture()
    rows.push({
      id: 'instance-fixture',
      moduleId: WEB_SEARCH_CONFIG_MODULE,
      name: WEB_SEARCH_CONFIG_NAME,
      tenantId: null,
      valueJson: { softDeadlineMs: 3000 },
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    } as ModuleConfig)
    expect((await read()).updatedAt).toBeNull()

    expect((await save({ hardDeadlineMs: 61000 }, NOT_YET_SAVED_VERSION)).status).toBe(200)
    expect((await save({ hardDeadlineMs: 60000 }, NOT_YET_SAVED_VERSION)).status).toBe(409)
    expect(storedValue()).toMatchObject({ hardDeadlineMs: 61000 })
  })

  it('does not check the version when OM_OPTIMISTIC_LOCK is off', async () => {
    process.env.OM_OPTIMISTIC_LOCK = 'off'
    makeFixture()
    expect((await save({ softDeadlineMs: 4000 })).status).toBe(200)
    expect((await save({ softDeadlineMs: 4500 }, NOT_YET_SAVED_VERSION)).status).toBe(200)
  })

  it('does not write when the stored version cannot be read', async () => {
    const { flush } = makeFixture()
    const container = await createRequestContainer()
    const service = container.resolve('moduleConfigService') as ReturnType<typeof createModuleConfigService>
    jest.spyOn(service, 'getRecord').mockRejectedValue(new Error('[internal] store down'))
    await expect(save({ softDeadlineMs: 4000 }, NOT_YET_SAVED_VERSION)).rejects.toThrow('store down')
    expect(flush).not.toHaveBeenCalled()
  })
})
