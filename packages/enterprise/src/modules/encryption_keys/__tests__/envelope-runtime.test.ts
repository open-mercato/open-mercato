import crypto from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import { Pool } from 'pg'
import { z } from 'zod'
import { Role, RoleAcl, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { defaultEncryptionMaps } from '@open-mercato/core/modules/auth/encryption'
import { setupInitialTenant } from '@open-mercato/core/modules/auth/lib/setup-app'
import { ModuleConfig } from '@open-mercato/core/modules/configs/data/entities'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { decryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { createDerivedKeyKmsService, createKmsService } from '@open-mercato/shared/lib/encryption/kms'
import {
  defineKmsDriverRegistration,
  prepareKmsDriver,
  resetKmsDriverStateForTests,
  setKmsDriverRegistrations,
} from '@open-mercato/shared/lib/encryption/kms-driver'
import {
  AZURE_CONTEXT_FRAME_LENGTH,
  EnterpriseEnvelopeKmsService,
  EnterpriseKeyStore,
  EnterpriseKmsError,
  buildCanonicalEnvelopeContext,
  createEnterpriseKeyStorePool,
  createPinnedMaintenanceEnvelopeKmsService,
  createPostgresKmsBindingChecker,
  defineEnterpriseEnvelopeKmsDriver,
  packContextBoundDekFrame,
  unpackContextBoundDekFrame,
  runKmsRewrap,
  type EnterpriseEnvelopeAdapter,
} from '../lib'

/** Local AES-256-GCM simulated KEK adapter implementing the narrow EnterpriseEnvelopeAdapter contract. */
function createInMemoryKekAdapter(options: {
  driverId?: string
  profileId?: string
  settingsRevision?: string
  deploymentNamespace?: string
  kekRef?: string
  allowedKekRefs?: string[]
  kekSecret?: Buffer
} = {}): EnterpriseEnvelopeAdapter & {
  setFailing(fail: boolean): void
  wrapCalls: number
  unwrapCalls: number
} {
  const secret = options.kekSecret ?? crypto.randomBytes(32)
  const kekRef = options.kekRef ?? 'arn:aws:kms:eu-central-1:111122223333:key/test-kek-1'
  let failing = false
  const adapter = {
    driverId: options.driverId ?? 'open-mercato/aws-kms',
    profileId: options.profileId ?? 'prod-aws',
    settingsRevision: options.settingsRevision ?? 'rev-1',
    deploymentNamespace: options.deploymentNamespace ?? 'prod-eu',
    kekIdentity: kekRef,
    allowedKekRefs: options.allowedKekRefs ?? [kekRef],
    wrapCalls: 0,
    unwrapCalls: 0,
    setFailing(value: boolean) {
      failing = value
    },
    async wrap({ dekBytes, context }: Parameters<EnterpriseEnvelopeAdapter['wrap']>[0]) {
      adapter.wrapCalls += 1
      if (failing) throw new Error('simulated kms outage')
      const iv = crypto.randomBytes(12)
      const cipher = crypto.createCipheriv('aes-256-gcm', secret, iv)
      cipher.setAAD(context.aadBytes)
      const enc = Buffer.concat([cipher.update(dekBytes), cipher.final()])
      const tag = cipher.getAuthTag()
      return {
        wrappedBlob: Buffer.concat([iv, tag, enc]),
        kekRef,
        wrapFormat: 'test-aes-gcm-v1',
      }
    },
    async unwrap({ wrappedBlob, context }: Parameters<EnterpriseEnvelopeAdapter['unwrap']>[0]) {
      adapter.unwrapCalls += 1
      if (failing) throw new Error('simulated kms outage')
      const iv = wrappedBlob.subarray(0, 12)
      const tag = wrappedBlob.subarray(12, 28)
      const enc = wrappedBlob.subarray(28)
      const decipher = crypto.createDecipheriv('aes-256-gcm', secret, iv)
      decipher.setAAD(context.aadBytes)
      decipher.setAuthTag(tag)
      return Buffer.concat([decipher.update(enc), decipher.final()])
    },
    async probe() {
      if (failing) throw new Error('simulated kms probe outage')
    },
    close() {},
  }
  return adapter
}

describe('canonical envelope context & Azure context-bound framing', () => {
  it('builds opaque non-secret AWS EncryptionContext and detects cross-scope frame swaps', () => {
    const tenantA = '11111111-1111-1111-1111-111111111111'
    const tenantB = '22222222-2222-2222-2222-222222222222'
    const ctxA = buildCanonicalEnvelopeContext({
      deploymentNamespace: 'prod',
      scopeKind: 'tenant',
      logicalKeyId: tenantA,
      generation: 1,
      driverId: 'open-mercato/azure-key-vault',
      kekIdentity: 'https://vault.vault.azure.net/keys/kek/v1',
    })
    const ctxB = buildCanonicalEnvelopeContext({
      deploymentNamespace: 'prod',
      scopeKind: 'tenant',
      logicalKeyId: tenantB,
      generation: 1,
      driverId: 'open-mercato/azure-key-vault',
      kekIdentity: 'https://vault.vault.azure.net/keys/kek/v1',
    })

    // AWS EncryptionContext contains ONLY version + SHA-256 digest (no raw tenant identifiers)
    expect(ctxA.awsEncryptionContext.om_kms_ctx_v).toBe('1')
    expect(ctxA.awsEncryptionContext.om_kms_ctx_sha256).toHaveLength(64)
    expect(JSON.stringify(ctxA.awsEncryptionContext)).not.toContain(tenantA)

    const dek = crypto.randomBytes(32)
    const frame = packContextBoundDekFrame(dek, ctxA)
    expect(frame.length).toBe(AZURE_CONTEXT_FRAME_LENGTH)
    expect(unpackContextBoundDekFrame(frame, ctxA).equals(dek)).toBe(true)

    // Swapping envelope to another tenant MUST fail with context_mismatch
    expect(() => unpackContextBoundDekFrame(frame, ctxB)).toThrow(
      expect.objectContaining({ code: 'context_mismatch' }),
    )
    // Tampering magic header MUST fail with envelope_corrupted
    const badMagic = Buffer.from(frame)
    badMagic[0] ^= 0xff
    expect(() => unpackContextBoundDekFrame(badMagic, ctxA)).toThrow(
      expect.objectContaining({ code: 'envelope_corrupted' }),
    )
  })
})

describe('Enterprise activation guard', () => {
  const prevEnterprise = process.env.OM_ENABLE_ENTERPRISE_MODULES

  afterEach(() => {
    if (prevEnterprise === undefined) delete process.env.OM_ENABLE_ENTERPRISE_MODULES
    else process.env.OM_ENABLE_ENTERPRISE_MODULES = prevEnterprise
  })

  it('refuses construction when OM_ENABLE_ENTERPRISE_MODULES is disabled', async () => {
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'false'
    const adapter = createInMemoryKekAdapter()
    const driver = defineEnterpriseEnvelopeKmsDriver({
      id: 'open-mercato/aws-kms',
      settingsSchema: z.object({}).strict(),
      createAdapter: () => adapter,
    })

    await expect(
      driver.create(
        {},
        {
          signal: new AbortController().signal,
          deadlineMs: 3_000,
          logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
          debug: false,
        },
      ),
    ).rejects.toMatchObject({ code: 'enterprise_required' })
  })
})

const TEST_DB_URL = process.env.OM_KMS_TEST_DATABASE_URL || process.env.DATABASE_URL

describe('EnterpriseEnvelopeKmsService PostgreSQL lifecycle', () => {
  if (!TEST_DB_URL) {
    it('skips live PostgreSQL tests when DATABASE_URL is not configured', () => {
      expect(true).toBe(true)
    })
    return
  }

  let schemaName: string
  let adminPool: Pool
  let scopedPool: Pool
  let store: EnterpriseKeyStore

  beforeAll(async () => {
    schemaName = `om_kms_test_${crypto.randomBytes(6).toString('hex')}`
    adminPool = new Pool({ connectionString: TEST_DB_URL, max: 2 })
    await adminPool.query(`create schema "${schemaName}"`)
    const sep = TEST_DB_URL.includes('?') ? '&' : '?'
    scopedPool = new Pool({
      connectionString: `${TEST_DB_URL}${sep}options=-c%20search_path%3D${schemaName},public`,
      max: 4,
    })
    store = new EnterpriseKeyStore(createEnterpriseKeyStorePool({ pool: scopedPool }))
    await store.ensureSchema()
  })

  afterAll(async () => {
    await scopedPool?.end()
    if (adminPool && schemaName) {
      await adminPool.query(`drop schema if exists "${schemaName}" cascade`)
      await adminPool.end()
    }
  })

  beforeEach(async () => {
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
    await scopedPool.query(
      'truncate table enterprise_kms_maintenance_checkpoints, enterprise_kms_dek_envelopes, enterprise_kms_scopes, enterprise_kms_bindings',
    )
  })

  it('provisions a new tenant through installed-driver auth setup after legacy adoption', async () => {
    const adapter = createInMemoryKekAdapter()
    const existingTenant = crypto.randomUUID()
    const legacy = createDerivedKeyKmsService('envelope-provisioning-test-legacy-secret')
    const oldKey = await legacy.getTenantDek(existingTenant)
    const driver = defineEnterpriseEnvelopeKmsDriver({
      id: 'open-mercato/aws-kms',
      settingsSchema: z.object({}).strict(),
      createAdapter: () => adapter,
      resolveKeyStorePool: () => createEnterpriseKeyStorePool({ pool: scopedPool }),
    })
    const adopted = await runKmsRewrap({
      store,
      source: {
        kind: 'legacy-kms',
        profileName: 'derived',
        driverId: 'legacy/derived',
        service: legacy,
        scopeIds: [existingTenant],
      },
      targetProfileName: adapter.profileId,
      targetAdapter: adapter,
      dryRun: false,
      ackOfflineFence: true,
    })
    expect(adopted.status).toBe('activated')

    const orm = await MikroORM.init({
      entities: [User, Role, UserRole, UserAcl, RoleAcl, Tenant, Organization, EncryptionMap, ModuleConfig],
      clientUrl: TEST_DB_URL,
      driverOptions: { options: `-c search_path=${schemaName},public` },
      schema: schemaName,
    })
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      OM_KMS_DRIVER: driver.id,
      TENANT_DATA_ENCRYPTION: 'true',
    })
    try {
      await orm.schema.create()
      registerEntityIds({ auth: { user: 'auth:user', user_acl: 'auth:user_acl' } })
      setKmsDriverRegistrations([defineKmsDriverRegistration({
        packageMetadata: {
          name: '@open-mercato/enterprise-kms-driver-aws',
          openMercato: { kmsDriver: { contractVersion: 1, id: driver.id, edition: 'enterprise' } },
        },
        load: async () => driver,
        settings: () => ({}),
      })])
      await prepareKmsDriver({ enterpriseEnabled: true })
      const kms = createKmsService()
      const unknownScope = crypto.randomUUID()
      await expect(kms.createTenantDek(unknownScope)).rejects.toMatchObject({ code: 'KMS_UNAVAILABLE' })
      expect(await store.getScope('prod-eu', 'tenant', unknownScope)).toBeNull()
      expect((await kms.getTenantDek(existingTenant))?.key).toBe(oldKey?.key)

      const email = 'scope-owner@example.test'
      const result = await setupInitialTenant(orm.em.fork(), {
        orgName: 'New scope',
        primaryUser: { email, password: 'Provision#Owner1' },
        includeDerivedUsers: false,
        modules: [{ id: 'auth', info: { name: 'Auth' }, defaultEncryptionMaps }],
      })
      const [row] = await orm.em.execute<{ email: string }[]>('select email from users where tenant_id = ?', [result.tenantId])
      const provisioned = await kms.getTenantDek(result.tenantId)
      expect(provisioned).not.toBeNull()
      expect(row?.email).not.toBe(email)
      expect(decryptWithAesGcm(row.email, provisioned!.key)).toBe(email)
      expect(await store.getScope('prod-eu', 'tenant', result.tenantId)).toMatchObject({ status: 'active' })

      const newSystemEntity = 'auth:user_acl'
      const newSystemKeyId = `system:${newSystemEntity}`
      await expect(kms.createTenantDek(newSystemKeyId)).rejects.toMatchObject({ code: 'KMS_UNAVAILABLE' })
      const operatorSetup = () => setupInitialTenant(orm.em.fork(), {
        orgName: 'New scope',
        primaryUser: { email, password: 'Provision#Owner1' },
        includeDerivedUsers: false,
        operatorSystemScopeProvisioning: { entityId: newSystemEntity },
        modules: [{
          id: 'auth',
          info: { name: 'Auth' },
          defaultEncryptionMaps: [
            ...defaultEncryptionMaps,
            { entityId: newSystemEntity, keyScope: 'system', fields: [{ field: 'featuresJson' }] },
          ],
        }],
      })
      await operatorSetup()
      const systemKey = await kms.getTenantDek(newSystemKeyId)
      expect(systemKey).not.toBeNull()
      await operatorSetup()
      expect((await kms.getTenantDek(newSystemKeyId))?.key).toBe(systemKey?.key)
    } finally {
      await resetKmsDriverStateForTests()
      env.restore()
      await orm.close(true)
    }
  }, 30_000)

  it('handles two-process CAS provisioning, restart, system scopes, swap rejection, fencing, and pinned maintenance', async () => {
    const sharedSecret = crypto.randomBytes(32)
    const adapterA = createInMemoryKekAdapter({ kekSecret: sharedSecret })
    const adapterB = createInMemoryKekAdapter({ kekSecret: sharedSecret })

    const binding = await store.initializeBinding({
      deploymentNamespace: 'prod-eu',
      driverId: 'open-mercato/aws-kms',
      profileId: 'prod-aws',
      settingsRevision: 'rev-1',
      allowedKekRefs: [...adapterA.allowedKekRefs],
    })
    expect(binding.epoch).toBe(1)

    const tenantId = crypto.randomUUID()
    const systemScope = 'system:auth:user'
    await store.registerScope({ deploymentNamespace: 'prod-eu', scopeKind: 'tenant', logicalKeyId: tenantId })
    await store.registerScope({ deploymentNamespace: 'prod-eu', scopeKind: 'system', logicalKeyId: systemScope })

    const svcA = new EnterpriseEnvelopeKmsService({ adapter: adapterA, store })
    const svcB = new EnterpriseEnvelopeKmsService({ adapter: adapterB, store })

    // Readiness probe succeeds and creates zero envelopes
    await expect(svcA.probe({ signal: new AbortController().signal, deadlineMs: 3_000 })).resolves.toBeUndefined()
    expect(await store.listAllEnvelopes('prod-eu')).toHaveLength(0)

    // Unregistered scope fails closed without provisioning
    await expect(svcA.getTenantDek('unregistered-tenant')).rejects.toMatchObject({ code: 'scope_not_registered' })
    await expect(svcA.createTenantDek('unregistered-tenant')).rejects.toMatchObject({ code: 'scope_not_registered' })

    // Two concurrent processes race to provision the same never_issued tenant scope -> identical winner
    const [dekA, dekB] = await Promise.all([svcA.createTenantDek(tenantId), svcB.createTenantDek(tenantId)])
    expect(dekA).not.toBeNull()
    expect(dekB).not.toBeNull()
    expect(dekA!.key).toBe(dekB!.key)

    // System scope is isolated
    const sysDek = await svcA.createTenantDek(systemScope)
    expect(sysDek).not.toBeNull()
    expect(sysDek!.key).not.toBe(dekA!.key)

    // Restarted process unwraps exact same committed DEKs
    const restarted = new EnterpriseEnvelopeKmsService({
      adapter: createInMemoryKekAdapter({ kekSecret: sharedSecret }),
      store,
    })
    expect((await restarted.getTenantDek(tenantId))?.key).toBe(dekA!.key)
    expect((await restarted.getTenantDek(systemScope))?.key).toBe(sysDek!.key)

    // Pinned maintenance service reads exact versioned envelope without caching
    const pinnedHandles = new Map([
      [
        tenantId,
        {
          deploymentNamespace: 'prod-eu',
          logicalKeyId: tenantId,
          generation: 1,
          wrapperRevision: 1,
          profileId: 'prod-aws',
          settingsRevision: 'rev-1',
          bindingEpoch: 1,
        },
      ],
    ])
    const pinnedKms = createPinnedMaintenanceEnvelopeKmsService({
      adapter: adapterA,
      store,
      handles: pinnedHandles,
      expectedBindingEpoch: 1,
    })
    expect((await pinnedKms.getTenantDek(tenantId))?.key).toBe(dekA!.key)
    await expect(pinnedKms.createTenantDek(tenantId)).rejects.toMatchObject({ code: 'scope_not_provisionable' })

    // Swapping tenantId's wrapped blob into another scope's row MUST fail unwrap due to context digest & AAD!
    const victimId = crypto.randomUUID()
    await store.registerScope({ deploymentNamespace: 'prod-eu', scopeKind: 'tenant', logicalKeyId: victimId })
    await svcA.createTenantDek(victimId)
    const tenantEnv = (await store.getActiveEnvelope('prod-eu', tenantId))!.envelope!
    await scopedPool.query(
      `update enterprise_kms_dek_envelopes set wrapped_dek_blob = $1 where logical_key_id = $2`,
      [tenantEnv.wrappedDekBlob, victimId],
    )
    restarted.invalidateDek(victimId)
    await expect(restarted.getTenantDek(victimId)).rejects.toBeInstanceOf(EnterpriseKmsError)

    // Maintenance fencing blocks both the OSS binding checker AND serving probes/lookups and revokes cache
    const checkpoint = await store.createCheckpoint({
      kind: 'rewrap',
      sourceProfile: 'prod-aws',
      sourceDriverId: 'open-mercato/aws-kms',
      targetProfile: 'prod-gcp',
      targetDriverId: 'open-mercato/gcp-kms',
      deploymentNamespace: 'prod-eu',
      baseEpoch: 1,
      targetEpoch: 2,
      scopeInventory: [tenantId, systemScope],
    })
    await store.fenceBinding({ expectedEpoch: 1, reason: 'rewrap-in-progress', checkpointId: checkpoint.id })

    const bindingChecker = createPostgresKmsBindingChecker({
      pool: createEnterpriseKeyStorePool({ pool: scopedPool }),
    })
    const checked = await bindingChecker({
      env: {},
      selectedDriverId: 'open-mercato/aws-kms',
      enterpriseEnabled: true,
      signal: new AbortController().signal,
      deadlineMs: 3_000,
    })
    expect(checked).toMatchObject({ status: 'fenced', checkpointId: checkpoint.id })

    await expect(restarted.probe({ signal: new AbortController().signal, deadlineMs: 3_000 })).rejects.toMatchObject({
      code: 'maintenance_fenced',
    })
    expect(restarted.getCachedTenantDek(tenantId)).toBeNull()

    await svcA.close()
    await svcB.close()
    await restarted.close()
  })

  it('keeps provisioning across a provider-managed primary key version rollover and refuses a wrap that drifts from its bound version', async () => {
    const cryptoKey = 'projects/acme/locations/europe-west3/keyRings/om/cryptoKeys/kek'
    const secrets = new Map<string, Buffer>([['1', crypto.randomBytes(32)], ['2', crypto.randomBytes(32)]])
    let primary = '1'
    let honourPinnedVersion = true
    const versionOf = (ref: string) => (ref.startsWith(`${cryptoKey}/cryptoKeyVersions/`) ? ref.split('/').pop()! : null)
    const adapter: EnterpriseEnvelopeAdapter = {
      driverId: 'open-mercato/gcp-kms',
      profileId: 'prod-gcp',
      settingsRevision: 'rev-1',
      deploymentNamespace: 'prod-eu',
      kekIdentity: cryptoKey,
      allowedKekRefs: [cryptoKey],
      isKekRefAllowed: (ref) => versionOf(ref) !== null,
      async wrap({ dekBytes, context }) {
        const pinned = honourPinnedVersion ? versionOf(context.kekIdentity) : null
        const version = pinned ?? primary
        if (!honourPinnedVersion) primary = primary === '1' ? '2' : '1'
        const iv = crypto.randomBytes(12)
        const cipher = crypto.createCipheriv('aes-256-gcm', secrets.get(version)!, iv)
        cipher.setAAD(context.aadBytes)
        const enc = Buffer.concat([cipher.update(dekBytes), cipher.final()])
        return {
          wrappedBlob: Buffer.concat([Buffer.from([Number(version)]), iv, cipher.getAuthTag(), enc]),
          kekRef: `${cryptoKey}/cryptoKeyVersions/${version}`,
          wrapFormat: 'gcp-test-v1',
        }
      },
      async unwrap({ wrappedBlob, context }) {
        const decipher = crypto.createDecipheriv('aes-256-gcm', secrets.get(String(wrappedBlob[0]))!, wrappedBlob.subarray(1, 13))
        decipher.setAAD(context.aadBytes)
        decipher.setAuthTag(wrappedBlob.subarray(13, 29))
        return Buffer.concat([decipher.update(wrappedBlob.subarray(29)), decipher.final()])
      },
      async probe() {},
      close() {},
    }
    await store.initializeBinding({
      deploymentNamespace: 'prod-eu',
      driverId: 'open-mercato/gcp-kms',
      profileId: 'prod-gcp',
      settingsRevision: 'rev-1',
      allowedKekRefs: [cryptoKey, `${cryptoKey}/cryptoKeyVersions/1`],
    })
    const before = crypto.randomUUID()
    const after = crypto.randomUUID()
    const drifting = crypto.randomUUID()
    for (const id of [before, after, drifting]) {
      await store.registerScope({ deploymentNamespace: 'prod-eu', scopeKind: 'tenant', logicalKeyId: id })
    }
    const service = new EnterpriseEnvelopeKmsService({ adapter, store })
    const first = (await service.createTenantDek(before))!
    primary = '2'
    const second = (await service.createTenantDek(after))!
    expect((await store.getActiveEnvelope('prod-eu', after))?.envelope?.kekRef).toBe(`${cryptoKey}/cryptoKeyVersions/2`)

    honourPinnedVersion = false
    await expect(service.createTenantDek(drifting)).rejects.toMatchObject({ code: 'wrap_failed' })
    expect((await store.getActiveEnvelope('prod-eu', drifting))?.scope.status).toBe('never_issued')

    const restarted = new EnterpriseEnvelopeKmsService({ adapter, store })
    expect((await restarted.getTenantDek(before))?.key).toBe(first.key)
    expect((await restarted.getTenantDek(after))?.key).toBe(second.key)
    await service.close()
    await restarted.close()
  })

  it('createMaintenanceHandle pins the profile envelope per tenant, reads through a fenced binding, and fails closed on missing scopes', async () => {
    const sharedSecret = crypto.randomBytes(32)
    const servingAdapter = createInMemoryKekAdapter({ kekSecret: sharedSecret })
    await store.initializeBinding({
      deploymentNamespace: 'prod-eu',
      driverId: 'open-mercato/aws-kms',
      profileId: 'prod-aws',
      settingsRevision: 'rev-1',
      allowedKekRefs: [...servingAdapter.allowedKekRefs],
    })
    const issued = crypto.randomUUID()
    const neverIssued = crypto.randomUUID()
    for (const id of [issued, neverIssued]) {
      await store.registerScope({ deploymentNamespace: 'prod-eu', scopeKind: 'tenant', logicalKeyId: id })
    }
    const serving = new EnterpriseEnvelopeKmsService({ adapter: servingAdapter, store })
    const dek = (await serving.createTenantDek(issued))!
    await serving.close()

    const checkpoint = await store.createCheckpoint({
      kind: 'rewrap',
      sourceProfile: 'prod-aws',
      sourceDriverId: 'open-mercato/aws-kms',
      targetProfile: 'prod-gcp',
      targetDriverId: 'open-mercato/gcp-kms',
      deploymentNamespace: 'prod-eu',
      baseEpoch: 1,
      targetEpoch: 2,
      scopeInventory: [issued, neverIssued],
    })
    await store.fenceBinding({ expectedEpoch: 1, reason: 'rotation-verification', checkpointId: checkpoint.id })

    const providedPool = createEnterpriseKeyStorePool({ pool: scopedPool })
    const closeSpy = jest.spyOn(providedPool, 'close')
    const host = {
      signal: new AbortController().signal,
      deadlineMs: 3_000,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      debug: false,
    }
    const enterpriseEnv = { OM_ENABLE_ENTERPRISE_MODULES: 'true' }
    const defineFor = (adapter: EnterpriseEnvelopeAdapter) =>
      defineEnterpriseEnvelopeKmsDriver({
        id: 'open-mercato/aws-kms',
        settingsSchema: z.object({}).strict(),
        createAdapter: () => adapter,
        resolveKeyStorePool: () => providedPool,
      })

    const maintenanceAdapter = createInMemoryKekAdapter({ kekSecret: sharedSecret })
    const handle = await defineFor(maintenanceAdapter).createMaintenanceHandle!({}, {
      tenantIds: [issued, neverIssued],
      host,
      env: enterpriseEnv,
    })
    expect((await handle.service.getTenantDek(issued))?.key).toBe(dek.key)
    await expect(handle.service.getTenantDek(neverIssued)).rejects.toMatchObject({ code: 'scope_not_registered' })
    await expect(handle.service.createTenantDek(neverIssued)).rejects.toMatchObject({ code: 'scope_not_provisionable' })
    expect(await store.listAllEnvelopes('prod-eu')).toHaveLength(1)
    await handle.close()
    expect(closeSpy).not.toHaveBeenCalled()

    const otherProfile = await defineFor(
      createInMemoryKekAdapter({ kekSecret: sharedSecret, profileId: 'prod-aws-dr' }),
    ).createMaintenanceHandle!({}, { tenantIds: [issued], host, env: enterpriseEnv })
    await expect(otherProfile.service.getTenantDek(issued)).rejects.toMatchObject({ code: 'scope_not_registered' })
    await otherProfile.close()

    await expect(
      defineFor(maintenanceAdapter).createMaintenanceHandle!({}, {
        tenantIds: [issued],
        host,
        env: { OM_ENABLE_ENTERPRISE_MODULES: 'false' },
      }),
    ).rejects.toMatchObject({ code: 'enterprise_required' })
  })
})
