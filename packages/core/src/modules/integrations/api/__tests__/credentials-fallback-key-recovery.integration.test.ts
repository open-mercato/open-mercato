/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { decryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import {
  clearRegisteredIntegrations,
  registerIntegrations,
  type IntegrationDefinition,
} from '@open-mercato/shared/modules/integrations/types'
import { startFakeVault, type FakeVault } from '../../../../__tests__/support/fake-vault'
import { createTestKms, startPgTestOrm, type PgTestOrm } from '../../__tests__/support/pgTestOrm'
import { MASKED_SECRET_VALUE } from '../../lib/credentials-masking'
import { createCredentialsService } from '../../lib/credentials-service'
import * as credentialsRoute from '../[id]/credentials/route'

jest.mock('@open-mercato/shared/lib/encryption/kms', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/kms'),
  createKmsService: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ t: (key: string) => key })),
}))

jest.mock('../../events', () => ({
  emitIntegrationsEvent: jest.fn(),
}))

jest.mock('../guards', () => ({
  resolveUserFeatures: jest.fn(() => []),
  runIntegrationMutationGuards: jest.fn(async () => ({ ok: true })),
  runIntegrationMutationGuardAfterSuccess: jest.fn(async () => undefined),
}))

const actualKms = jest.requireActual('@open-mercato/shared/lib/encryption/kms') as typeof import('@open-mercato/shared/lib/encryption/kms')

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const CASE_TIMEOUT_MS = 30_000
const VAULT_REQUEST_TIMEOUT_MS = 200
const BLOB_KEY = '__om_encrypted_credentials_blob_v1'
const VAULT_ENV_NAMES = ['VAULT_ADDR', 'VAULT_TOKEN', 'VAULT_REQUEST_TIMEOUT_MS', 'VAULT_RECOVERY_COOLDOWN_MS'] as const

const BEFORE_OUTAGE_ID = 'zz_recovery_before_outage'
const DURING_OUTAGE_ID = 'zz_recovery_during_outage'
const OTHER_KEY_ID = 'zz_recovery_other_key'
const PROCESS_KEY_ID = 'zz_recovery_process_key'

const credentialsSchema: IntegrationDefinition['credentials'] = {
  fields: [
    { key: 'apiUrl', label: 'API URL', type: 'url' },
    { key: 'apiKey', label: 'API key', type: 'secret' },
  ],
}

const mockGetAuthFromRequest = getAuthFromRequest as jest.MockedFunction<typeof getAuthFromRequest>
const mockCreateRequestContainer = createRequestContainer as jest.MockedFunction<typeof createRequestContainer>

type SealedUnder = 'vault' | 'derived' | 'other' | 'plaintext'
type CredentialsBody = {
  credentials: Record<string, unknown>
  secretFieldsConfigured: Record<string, boolean>
}

describeWithPostgres('integration credentials sealed with the env fallback key during a Vault outage', () => {
  const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
  const previousVaultEnv = new Map<string, string | undefined>(VAULT_ENV_NAMES.map((name) => [name, process.env[name]]))
  let pg: PgTestOrm | null = null
  let vault: FakeVault | null = null
  let derivedKey = ''

  function harness(): PgTestOrm {
    if (!pg) throw new Error('[internal] pgTestOrm is not started')
    return pg
  }

  function fakeVault(): FakeVault {
    if (!vault) throw new Error('[internal] fake Vault is not started')
    return vault
  }

  function fork(): EntityManager {
    return harness().em.fork()
  }

  function startAppProcess(): KmsService {
    const kms = actualKms.createKmsService()
    harness().setKms(kms)
    return kms
  }

  function routeContext(id: string) {
    return { params: { id } }
  }

  async function getCredentials(id: string): Promise<Response> {
    return credentialsRoute.GET(new Request(`http://localhost/api/integrations/${id}/credentials`), routeContext(id))
  }

  async function putCredentials(id: string, credentials: Record<string, unknown>): Promise<Response> {
    return credentialsRoute.PUT(new Request(`http://localhost/api/integrations/${id}/credentials`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ credentials }),
    }), routeContext(id))
  }

  async function readStoredColumn(id: string): Promise<string> {
    const [row] = await fork().execute<Array<{ credentials: string }>>(
      `select "credentials"::text as "credentials" from "integration_credentials"
       where "integration_id" = ? and "tenant_id" = ? and "organization_id" = ? and "deleted_at" is null`,
      [id, scope.tenantId, scope.organizationId],
    )
    if (!row) throw new Error(`[internal] no credentials row for ${id}`)
    return row.credentials
  }

  function sealedUnder(value: string): SealedUnder {
    const vaultKey = fakeVault().keyFor(scope.tenantId)
    if (vaultKey && decryptWithAesGcm(value, vaultKey) !== null) return 'vault'
    if (decryptWithAesGcm(value, derivedKey) !== null) return 'derived'
    return value.endsWith(':v1') ? 'other' : 'plaintext'
  }

  function openWith(value: string, ...keys: string[]): string {
    for (const key of keys) {
      const opened = decryptWithAesGcm(value, key)
      if (opened !== null) return opened
    }
    throw new Error('[internal] no fixture key opens the value')
  }

  async function storedSealing(id: string): Promise<{ outer: SealedUnder; envelope: SealedUnder }> {
    const outer = JSON.parse(await readStoredColumn(id)) as string
    const keys = [fakeVault().keyFor(scope.tenantId) ?? '', derivedKey].filter(Boolean)
    const record = JSON.parse(openWith(outer, ...keys)) as Record<string, string>
    return { outer: sealedUnder(outer), envelope: sealedUnder(record[BLOB_KEY]) }
  }

  beforeAll(async () => {
    pg = await startPgTestOrm()
    vault = await startFakeVault()
    process.env.VAULT_ADDR = vault.url
    process.env.VAULT_TOKEN = vault.token
    process.env.VAULT_REQUEST_TIMEOUT_MS = String(VAULT_REQUEST_TIMEOUT_MS)
    process.env.VAULT_RECOVERY_COOLDOWN_MS = String(VAULT_REQUEST_TIMEOUT_MS)
    const fallbackSecret = process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    if (!fallbackSecret) throw new Error('[internal] pgTestOrm did not set a fallback key')
    const derived = await actualKms.createDerivedKeyKmsService(fallbackSecret).getTenantDek(scope.tenantId)
    if (!derived) throw new Error('[internal] derived key fixture missing')
    derivedKey = derived.key
    clearRegisteredIntegrations()
    registerIntegrations([BEFORE_OUTAGE_ID, DURING_OUTAGE_ID, OTHER_KEY_ID, PROCESS_KEY_ID].map((id) => ({
      id,
      title: id,
      credentials: credentialsSchema,
    })))
    mockGetAuthFromRequest.mockResolvedValue({ sub: randomUUID(), tenantId: scope.tenantId, orgId: scope.organizationId } as never)
    mockCreateRequestContainer.mockImplementation(appProcessContainer)
  }, 120_000)

  async function appProcessContainer() {
    return {
      resolve: (key: string) => {
        if (key === 'integrationCredentialsService') return createCredentialsService(fork(), harness().encryption)
        throw new Error(`[internal] unexpected resolve(${key})`)
      },
    } as never
  }

  /** The default runtime: `bootstrap()` per request builds a new `KmsService` and a new encryption service. */
  async function perRequestKmsContainer() {
    const requestEm = fork()
    const requestService = new TenantDataEncryptionService(requestEm, {
      kms: actualKms.createKmsService(),
      defaultEncryptionMaps: [],
    })
    return {
      resolve: (key: string) => {
        if (key === 'integrationCredentialsService') return createCredentialsService(requestEm, requestService)
        throw new Error(`[internal] unexpected resolve(${key})`)
      },
    } as never
  }

  afterAll(async () => {
    clearRegisteredIntegrations()
    for (const [name, value] of previousVaultEnv) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await vault?.close()
    await pg?.close()
  }, 30_000)

  it('reads credentials sealed during the outage after Vault recovers and re-seals them on the next save', async () => {
    const beforeOutage = startAppProcess()
    await beforeOutage.createTenantDek(scope.tenantId)
    expect((await putCredentials(BEFORE_OUTAGE_ID, { apiUrl: 'https://before.example', apiKey: 'before-secret' })).status).toBe(200)
    expect(await storedSealing(BEFORE_OUTAGE_ID)).toEqual({ outer: 'vault', envelope: 'vault' })

    fakeVault().setMode('hang')
    startAppProcess()
    expect((await putCredentials(DURING_OUTAGE_ID, { apiUrl: 'https://outage.example', apiKey: 'outage-secret' })).status).toBe(200)
    expect(await storedSealing(DURING_OUTAGE_ID)).toEqual({ outer: 'derived', envelope: 'derived' })

    const vaultSealedBefore = await readStoredColumn(BEFORE_OUTAGE_ID)
    await expect(getCredentials(BEFORE_OUTAGE_ID)).rejects.toBeInstanceOf(EncryptionUnavailableError)
    expect(await readStoredColumn(BEFORE_OUTAGE_ID)).toBe(vaultSealedBefore)

    fakeVault().setMode('up')
    startAppProcess()
    const recovered = await getCredentials(DURING_OUTAGE_ID)
    expect(recovered.status).toBe(200)
    expect(await recovered.json() as CredentialsBody).toMatchObject({
      credentials: { apiUrl: 'https://outage.example', apiKey: MASKED_SECRET_VALUE },
      secretFieldsConfigured: { apiKey: true },
    })
    const beforeRead = await getCredentials(BEFORE_OUTAGE_ID)
    expect(beforeRead.status).toBe(200)
    expect(await beforeRead.json() as CredentialsBody).toMatchObject({
      credentials: { apiUrl: 'https://before.example', apiKey: MASKED_SECRET_VALUE },
    })

    expect((await putCredentials(DURING_OUTAGE_ID, { apiUrl: 'https://outage.example', apiKey: MASKED_SECRET_VALUE })).status).toBe(200)
    expect(await storedSealing(DURING_OUTAGE_ID)).toEqual({ outer: 'vault', envelope: 'vault' })
    await expect(createCredentialsService(fork(), harness().encryption).getRaw(DURING_OUTAGE_ID, scope))
      .resolves.toEqual({ apiUrl: 'https://outage.example', apiKey: 'outage-secret' })
  }, CASE_TIMEOUT_MS)

  it('with the Vault key in hand, loads the form empty for a blob no key opens, refuses a masked merge and saves a full replacement', async () => {
    startAppProcess()
    const otherKeyKms = createTestKms({ deks: new Map([[scope.tenantId, generateDek()]]) })
    const mapInvalidatorOnly = { invalidateMap: harness().encryption.invalidateMap.bind(harness().encryption) }
    await createCredentialsService(fork(), mapInvalidatorOnly, { kms: otherKeyKms })
      .save(OTHER_KEY_ID, { apiUrl: 'https://other.example', apiKey: 'other-secret' }, scope)
    expect((await storedSealing(OTHER_KEY_ID)).envelope).toBe('other')
    const unreadable = await readStoredColumn(OTHER_KEY_ID)

    const formLoad = await getCredentials(OTHER_KEY_ID)
    expect(formLoad.status).toBe(200)
    expect(await formLoad.json() as CredentialsBody).toMatchObject({ credentials: {}, secretFieldsConfigured: { apiKey: false } })

    const merge = await putCredentials(OTHER_KEY_ID, { apiUrl: 'https://other.example', apiKey: MASKED_SECRET_VALUE })
    expect(merge.status).toBe(409)
    await expect(merge.json()).resolves.toEqual({
      error: 'integrations.credentials.errors.undecryptable',
      code: 'CREDENTIALS_UNDECRYPTABLE',
    })
    expect(await readStoredColumn(OTHER_KEY_ID)).toBe(unreadable)

    expect((await putCredentials(OTHER_KEY_ID, { apiUrl: 'https://other.example', apiKey: 'retyped-secret' })).status).toBe(200)
    expect(await storedSealing(OTHER_KEY_ID)).toEqual({ outer: 'vault', envelope: 'vault' })
    await expect(createCredentialsService(fork(), harness().encryption).getRaw(OTHER_KEY_ID, scope))
      .resolves.toEqual({ apiUrl: 'https://other.example', apiKey: 'retyped-secret' })
  }, CASE_TIMEOUT_MS)

  it('saves during a Vault outage with the Vault key the process already holds, with a new KmsService per request (D55)', async () => {
    startAppProcess()
    mockCreateRequestContainer.mockImplementation(perRequestKmsContainer)
    try {
      expect((await putCredentials(PROCESS_KEY_ID, { apiUrl: 'https://warm.example', apiKey: 'warm-secret' })).status).toBe(200)
      expect((await storedSealing(PROCESS_KEY_ID)).envelope).toBe('vault')

      fakeVault().setMode('hang')
      const vaultRequestsBeforeSave = fakeVault().requestCount()
      const outageRequest = await createRequestContainer()
      const outageService = outageRequest.resolve('integrationCredentialsService') as ReturnType<typeof createCredentialsService>
      await outageService.save(PROCESS_KEY_ID, { apiUrl: 'https://outage.example', apiKey: 'outage-secret' }, scope)

      expect(fakeVault().requestCount()).toBe(vaultRequestsBeforeSave)
      expect((await storedSealing(PROCESS_KEY_ID)).envelope).toBe('vault')
    } finally {
      fakeVault().setMode('up')
      mockCreateRequestContainer.mockImplementation(appProcessContainer)
    }
    await expect(createCredentialsService(fork(), harness().encryption).getRaw(PROCESS_KEY_ID, scope))
      .resolves.toEqual({ apiUrl: 'https://outage.example', apiKey: 'outage-secret' })
  }, CASE_TIMEOUT_MS)
})
