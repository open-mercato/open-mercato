/** @jest-environment node */
import { asValue, createContainer } from 'awilix'
import { z } from 'zod'
import type { ModuleConfig } from '@open-mercato/core/modules/configs/data/entities'
import { createModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'
import type { CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer, type AppContainer } from '@open-mercato/shared/lib/di/container'
import { decryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { withRequireWriteDek } from '@open-mercato/shared/lib/testing/encryptionServiceDouble'
import {
  CONTRACT_VERSION,
  READY,
  SECRET_PLACEHOLDER,
  createUnavailableAdapter,
  defineAdapterModule,
} from '@open-mercato/web-research'
import {
  UPDATE_WEB_SEARCH_SETTINGS_COMMAND_ID,
  WEB_SEARCH_CREDENTIAL_UNDO_UNAVAILABLE_CODE,
  updateWebSearchSettingsCommand,
  type UpdateWebSearchSettingsCommandInput,
} from '../../../../commands/webSearch'
import { GET, PUT } from '../route'
import { makeModuleConfigTestEm, FIXTURE_ORG } from './support/webSearchSettingsFixture'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('../../../../lib/requestOrganization', () => ({
  resolveRequestOrganizationId: async () => '22222222-2222-4222-8222-222222222222',
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const SECRET = 'fixture-adapter-key-123'
const REPLACEMENT = 'fixture-adapter-key-456'
const URL = 'http://localhost/api/agent_orchestrator/web-search/settings'

const ADAPTER = defineAdapterModule({
  id: 'fixture',
  kind: 'api',
  contractVersion: CONTRACT_VERSION,
  optionsSchema: z.object({ apiKey: z.string().min(1).optional(), timeoutMs: z.number().optional() }),
  createAdapter: () => ({ ...createUnavailableAdapter('fixture', 'fixture'), readiness: () => READY }),
})

function makeFixture(grant: { organizationIds: string[] | null } = { organizationIds: null }) {
  const rows: ModuleConfig[] = []
  const dek = generateDek()
  const flush = jest.fn(async () => {})
  const container = createContainer() as AppContainer
  const em = makeModuleConfigTestEm(rows, flush, { tail: Promise.resolve() })
  container.register({
    em: asValue({ ...em, getConnection: () => ({ execute: async () => [{ id: FIXTURE_ORG, ancestorIds: [] }, { id: ORG_B, ancestorIds: [] }] }) }),
    tenantEncryptionService: asValue(withRequireWriteDek({
      isEnabled: () => true,
      getWriteDek: async () => ({ key: dek }),
      createDek: async () => null,
      getReadDeks: async () => [{ key: dek }],
    })),
    webResearchAdapterEntries: asValue([{ packageName: 'fixture', module: ADAPTER }]),
    rbacService: asValue({
      resolveFeatureOrganizationAccess: async () => ({
        unrestricted: grant.organizationIds === null,
        filterOrganizationIds: (candidates: ReadonlyArray<{ id: string }>) =>
          candidates.map(({ id }) => id).filter((id) => grant.organizationIds?.includes(id) ?? true),
      }),
    }),
  })
  container.register({ moduleConfigService: asValue(createModuleConfigService(container)) })
  const storedValue = () => rows.find((row) => row.tenantId === TENANT)?.valueJson as Record<string, unknown> | undefined
  const storedKey = () => {
    const options = (storedValue()?.adapterOptions as Record<string, Record<string, string>> | undefined)?.fixture
    return options?.apiKey ? decryptWithAesGcm(options.apiKey, dek) : null
  }
  return { container, rows, storedValue, storedKey }
}

function ctxOf(container: AppContainer): CommandRuntimeContext {
  return {
    container,
    auth: { sub: 'fixture-user', tenantId: TENANT, orgId: FIXTURE_ORG } as CommandRuntimeContext['auth'],
    organizationScope: null,
    selectedOrganizationId: FIXTURE_ORG,
    organizationIds: [FIXTURE_ORG],
  }
}

async function runSave(container: AppContainer, patch: UpdateWebSearchSettingsCommandInput['patch']) {
  const ctx = ctxOf(container)
  const input = { tenantId: TENANT, patch }
  const result = await updateWebSearchSettingsCommand.execute(input, ctx)
  const log = await updateWebSearchSettingsCommand.buildLog!({ input, result, ctx, snapshots: {} })
  const logEntry = {
    commandId: UPDATE_WEB_SEARCH_SETTINGS_COMMAND_ID,
    commandPayload: log?.payload,
    snapshotBefore: log?.snapshotBefore,
    snapshotAfter: log?.snapshotAfter,
  } as unknown as CommandUndoLogEntry
  return { ctx, input, result, log, logEntry }
}

describe('agent_orchestrator.webSearchSettings.update', () => {
  it('keeps every adapter credential out of the audit snapshots, undo payload and redo input', async () => {
    const { container, storedValue } = makeFixture()
    await runSave(container, { adapterOptions: { fixture: { apiKey: SECRET } } })
    const sealed = JSON.stringify(storedValue())
    const { log } = await runSave(container, { softDeadlineMs: 4000, adapterOptions: { fixture: { apiKey: REPLACEMENT } } })

    const logged = JSON.stringify(log)
    expect(logged).not.toContain(SECRET)
    expect(logged).not.toContain(REPLACEMENT)
    expect(logged).not.toContain(JSON.parse(sealed).adapterOptions.fixture.apiKey)
    expect(log?.snapshotBefore).toMatchObject({ adapterOptions: { fixture: { apiKey: SECRET_PLACEHOLDER } } })
    expect(log?.snapshotAfter).toMatchObject({ softDeadlineMs: 4000, adapterOptions: { fixture: { apiKey: SECRET_PLACEHOLDER } } })
    expect(log?.redoInput).toEqual({ tenantId: TENANT, patch: { softDeadlineMs: 4000, adapterOptions: { fixture: { apiKey: SECRET_PLACEHOLDER } } } })
  })

  it('undoes a save that kept the credential, restoring the policy and keeping the stored key', async () => {
    const { container, storedValue, storedKey } = makeFixture()
    await runSave(container, { softDeadlineMs: 3000, adapterOptions: { fixture: { apiKey: SECRET } } })
    const { ctx, input, logEntry } = await runSave(container, {
      softDeadlineMs: 4500,
      adapterOptions: { fixture: { apiKey: SECRET_PLACEHOLDER, timeoutMs: 900 } },
    })
    expect(storedValue()).toMatchObject({ softDeadlineMs: 4500 })

    await updateWebSearchSettingsCommand.authorizeReplay!({ operation: 'undo', input, ctx, logEntry })
    await updateWebSearchSettingsCommand.undo!({ input, ctx, logEntry })

    expect(storedValue()).toMatchObject({ softDeadlineMs: 3000 })
    expect((storedValue()?.adapterOptions as Record<string, Record<string, unknown>>).fixture.timeoutMs).toBeUndefined()
    expect(storedKey()).toBe(SECRET)
  })

  it('redoes an undone save from the redacted redo input without touching the stored key', async () => {
    const { container, storedValue, storedKey } = makeFixture()
    await runSave(container, { softDeadlineMs: 3000, adapterOptions: { fixture: { apiKey: SECRET } } })
    const { ctx, input, log, logEntry } = await runSave(container, {
      softDeadlineMs: 4500,
      adapterOptions: { fixture: { apiKey: SECRET_PLACEHOLDER, timeoutMs: 900 } },
    })
    await updateWebSearchSettingsCommand.undo!({ input, ctx, logEntry })
    expect(storedValue()).toMatchObject({ softDeadlineMs: 3000 })

    const redoInput = log?.redoInput as UpdateWebSearchSettingsCommandInput
    await updateWebSearchSettingsCommand.authorizeReplay!({ operation: 'redo', input: redoInput, ctx, logEntry })
    await updateWebSearchSettingsCommand.execute(redoInput, ctx)

    expect(storedValue()).toMatchObject({ softDeadlineMs: 4500 })
    expect((storedValue()?.adapterOptions as Record<string, Record<string, unknown>>).fixture.timeoutMs).toBe(900)
    expect(JSON.stringify(storedValue())).not.toContain(SECRET_PLACEHOLDER)
    expect(storedKey()).toBe(SECRET)
  })

  it('pins the write key before the row lock only when the save seals a credential', async () => {
    const previous = process.env.TENANT_DATA_ENCRYPTION
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    try {
      const { container } = makeFixture()
      const service = container.resolve('tenantEncryptionService') as Record<string, unknown>
      const pin = jest.fn(async (_keyId: string, run: () => Promise<unknown>) => run())
      service.runWithPinnedWriteDek = pin
      await runSave(container, { softDeadlineMs: 3000 })
      expect(pin).not.toHaveBeenCalled()
      await runSave(container, { adapterOptions: { fixture: { apiKey: SECRET } } })
      expect(pin).toHaveBeenCalledTimes(1)
      expect(pin.mock.calls[0][0]).toBe(TENANT)
      await runSave(container, { softDeadlineMs: 3500 })
      expect(pin).toHaveBeenCalledTimes(2)
    } finally {
      if (previous === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = previous
    }
  })

  it('refuses to undo a save that replaced a credential, before any write', async () => {
    const { container, storedKey } = makeFixture()
    await runSave(container, { adapterOptions: { fixture: { apiKey: SECRET } } })
    const { ctx, input, logEntry } = await runSave(container, { adapterOptions: { fixture: { apiKey: REPLACEMENT } } })

    await expect(
      updateWebSearchSettingsCommand.authorizeReplay!({ operation: 'undo', input, ctx, logEntry }),
    ).rejects.toMatchObject({ status: 409, body: { code: WEB_SEARCH_CREDENTIAL_UNDO_UNAVAILABLE_CODE } })
    await expect(updateWebSearchSettingsCommand.undo!({ input, ctx, logEntry })).rejects.toMatchObject({ status: 409 })
    expect(storedKey()).toBe(REPLACEMENT)
  })

  it('refuses an undo once a later save changed the row', async () => {
    const { container, storedValue } = makeFixture()
    const first = await runSave(container, { softDeadlineMs: 3000 })
    await runSave(container, { softDeadlineMs: 3500 })

    await expect(
      updateWebSearchSettingsCommand.undo!({ input: first.input, ctx: first.ctx, logEntry: first.logEntry }),
    ).rejects.toMatchObject({ status: 409 })
    expect(storedValue()).toMatchObject({ softDeadlineMs: 3500 })
  })

  it('refuses the write and the undo replay for an admin limited to some organizations of the tenant', async () => {
    const full = makeFixture()
    const saved = await runSave(full.container, { softDeadlineMs: 3000 })
    const limited = makeFixture({ organizationIds: [FIXTURE_ORG] })

    await expect(
      updateWebSearchSettingsCommand.execute({ tenantId: TENANT, patch: { softDeadlineMs: 4000 } }, ctxOf(limited.container)),
    ).rejects.toMatchObject({ status: 403 })
    expect(limited.storedValue()).toBeUndefined()
    await expect(
      updateWebSearchSettingsCommand.authorizeReplay!({
        operation: 'undo',
        input: saved.input,
        ctx: ctxOf(limited.container),
        logEntry: saved.logEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })
  })
})

describe('web-search settings route authority', () => {
  beforeEach(() => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: 'fixture-user', tenantId: TENANT, orgId: FIXTURE_ORG } as never)
  })

  it('answers 403 on save and canWrite false on read for an admin limited to some organizations', async () => {
    const { container, storedValue } = makeFixture({ organizationIds: [FIXTURE_ORG] })
    jest.mocked(createRequestContainer).mockResolvedValue(container)

    const write = await PUT(new Request(URL, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ softDeadlineMs: 4000 }) }))
    expect(write.status).toBe(403)
    expect(storedValue()).toBeUndefined()

    const read = await GET(new Request(URL))
    expect(read.status).toBe(200)
    expect((await read.json()).canWrite).toBe(false)
  })

  it('reports canWrite true to a tenant-wide admin', async () => {
    const { container } = makeFixture()
    jest.mocked(createRequestContainer).mockResolvedValue(container)
    expect((await (await GET(new Request(URL))).json()).canWrite).toBe(true)
  })
})
