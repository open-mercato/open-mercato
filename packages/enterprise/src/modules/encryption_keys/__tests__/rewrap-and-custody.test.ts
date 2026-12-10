import crypto from 'node:crypto'
import { Pool } from 'pg'
import { decryptWithAesGcm, encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { createDerivedKeyKmsService } from '@open-mercato/shared/lib/encryption/kms'
import { manifestSchema, kmsCustodyInventorySchema } from '../../backups/lib/engine/schemas'
import {
  EnterpriseEnvelopeKmsService,
  EnterpriseKeyStore,
  assertAdoptionCoversTenantInventory,
  buildBackupKmsCustodyInventory,
  createEnterpriseKeyStorePool,
  discardKmsMaintenanceCheckpoint,
  getKmsMaintenanceStatus,
  runKmsRewrap,
  verifyAndRewrapQuarantinedRestore,
  verifyRestoredKmsCustody,
  type EnterpriseEnvelopeAdapter,
} from '../lib'

function createAdapter(options: {
  driverId: string
  profileId: string
  settingsRevision: string
  deploymentNamespace: string
  kekRef: string
  secret?: Buffer
  readOnly?: boolean
}): EnterpriseEnvelopeAdapter & { wrapCount: number; unwrapCount: number } {
  const secret = options.secret ?? crypto.randomBytes(32)
  const adapter = {
    driverId: options.driverId,
    profileId: options.profileId,
    settingsRevision: options.settingsRevision,
    deploymentNamespace: options.deploymentNamespace,
    kekIdentity: options.kekRef,
    allowedKekRefs: [options.kekRef],
    wrapCount: 0,
    unwrapCount: 0,
    async wrap({ dekBytes, context }: Parameters<EnterpriseEnvelopeAdapter['wrap']>[0]) {
      if (options.readOnly) throw new Error('read-only recovery identity cannot wrap')
      adapter.wrapCount += 1
      const iv = crypto.randomBytes(12)
      const cipher = crypto.createCipheriv('aes-256-gcm', secret, iv)
      cipher.setAAD(context.aadBytes)
      const enc = Buffer.concat([cipher.update(dekBytes), cipher.final()])
      const tag = cipher.getAuthTag()
      return {
        wrappedBlob: Buffer.concat([iv, tag, enc]),
        kekRef: options.kekRef,
        wrapFormat: `${options.driverId}-test-v1`,
      }
    },
    async unwrap({ wrappedBlob, context }: Parameters<EnterpriseEnvelopeAdapter['unwrap']>[0]) {
      adapter.unwrapCount += 1
      const iv = wrappedBlob.subarray(0, 12)
      const tag = wrappedBlob.subarray(12, 28)
      const enc = wrappedBlob.subarray(28)
      const decipher = crypto.createDecipheriv('aes-256-gcm', secret, iv)
      decipher.setAAD(context.aadBytes)
      decipher.setAuthTag(tag)
      return Buffer.concat([decipher.update(enc), decipher.final()])
    },
    async probe() {},
    close() {},
  }
  return adapter
}

const TEST_DB_URL = process.env.OM_KMS_TEST_DATABASE_URL || process.env.DATABASE_URL

describe('Enterprise KMS rewrap, adoption, discard rules, and backup custody quarantine', () => {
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
    schemaName = `om_kms_rw_${crypto.randomBytes(6).toString('hex')}`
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

  it('refuses to fence a rewrap whose source inventory changed during the initial read', async () => {
    const originalScope = crypto.randomUUID()
    const newScope = crypto.randomUUID()
    const source = createAdapter({
      driverId: 'open-mercato/aws-kms',
      profileId: 'source',
      settingsRevision: 'source-v1',
      deploymentNamespace: 'source-namespace',
      kekRef: 'arn:aws:kms:eu-central-1:111122223333:key/source',
      secret: crypto.randomBytes(32),
    })
    const target = createAdapter({
      driverId: 'open-mercato/aws-kms',
      profileId: 'target',
      settingsRevision: 'target-v1',
      deploymentNamespace: 'target-namespace',
      kekRef: 'arn:aws:kms:eu-central-1:111122223333:key/target',
      secret: crypto.randomBytes(32),
    })
    await runKmsRewrap({
      store,
      source: {
        kind: 'legacy-kms',
        profileName: 'derived',
        driverId: 'legacy/derived',
        service: createDerivedKeyKmsService('source-inventory-regression-test'),
        scopeIds: [originalScope],
      },
      targetProfileName: source.profileId,
      targetAdapter: source,
      ackOfflineFence: true,
    })
    const serving = new EnterpriseEnvelopeKmsService({ adapter: source, store })
    const sourceWithConcurrentProvisioning: EnterpriseEnvelopeAdapter = {
      ...source,
      async unwrap(input) {
        await serving.provisionNewScopeDek(newScope)
        return source.unwrap(input)
      },
    }

    await expect(runKmsRewrap({
      store,
      source: { kind: 'envelope-adapter', profileName: source.profileId, adapter: sourceWithConcurrentProvisioning },
      targetProfileName: target.profileId,
      targetAdapter: target,
      ackOfflineFence: true,
    })).rejects.toMatchObject({ code: 'checkpoint_conflict' })

    expect(await store.getBinding()).toMatchObject({
      status: 'active',
      deploymentNamespace: source.deploymentNamespace,
    })
    expect(await serving.getTenantDek(newScope)).not.toBeNull()
    expect(await store.listAllEnvelopes(target.deploymentNamespace)).toHaveLength(0)
  })

  it('adopts derived keys into AWS, rewraps AWS -> GCP preserving ciphertext, enforces dry-run read-only and discard/fence rules', async () => {
    const tenantId = crypto.randomUUID()
    const systemScope = 'system:auth:user'
    const legacyKms = createDerivedKeyKmsService('derived-root-secret-for-adoption-test-32bytes!')
    const originalTenantDek = (await legacyKms.getTenantDek(tenantId))!
    const originalSystemDek = (await legacyKms.getTenantDek(systemScope))!
    const existingCiphertext = encryptWithAesGcm('customer@acme.test', originalTenantDek.key).value

    const awsSecret = crypto.randomBytes(32)
    const awsAdapter = createAdapter({
      driverId: 'open-mercato/aws-kms',
      profileId: 'prod-aws',
      settingsRevision: 'aws-rev-1',
      deploymentNamespace: 'prod-eu',
      kekRef: 'arn:aws:kms:eu-central-1:111122223333:key/aws-1',
      secret: awsSecret,
    })

    // 1. Dry-run adoption makes ZERO DB writes
    const preview = await runKmsRewrap({
      store,
      source: {
        kind: 'legacy-kms',
        profileName: 'derived',
        driverId: 'legacy/derived',
        service: legacyKms,
        scopeIds: [tenantId, systemScope],
      },
      targetProfileName: 'prod-aws',
      targetAdapter: awsAdapter,
      dryRun: true,
      sampleCiphertexts: new Map([[tenantId, [existingCiphertext]]]),
    })
    expect(preview.mode).toBe('dry-run')
    expect(preview.verifiedScopes).toBe(2)
    expect(await store.getBinding()).toBeNull()
    expect(await store.listAllEnvelopes('prod-eu')).toHaveLength(0)

    // 2. Apply requires --ack-offline-fence
    await expect(
      runKmsRewrap({
        store,
        source: {
          kind: 'legacy-kms',
          profileName: 'derived',
          driverId: 'legacy/derived',
          service: legacyKms,
          scopeIds: [tenantId, systemScope],
        },
        targetProfileName: 'prod-aws',
        targetAdapter: awsAdapter,
        dryRun: false,
      }),
    ).rejects.toMatchObject({ code: 'checkpoint_conflict' })

    // 3. Apply adoption derived -> AWS
    const adopted = await runKmsRewrap({
      store,
      source: {
        kind: 'legacy-kms',
        profileName: 'derived',
        driverId: 'legacy/derived',
        service: legacyKms,
        scopeIds: [tenantId, systemScope],
      },
      targetProfileName: 'prod-aws',
      targetAdapter: awsAdapter,
      dryRun: false,
      ackOfflineFence: true,
      sampleCiphertexts: new Map([[tenantId, [existingCiphertext]]]),
    })
    expect(adopted.status).toBe('activated')
    expect(adopted.verifiedScopes).toBe(2)
    expect(awsAdapter.unwrapCount).toBe(2) // Proves fresh target unwrap even for same-DEK adoption

    const statusReport = await getKmsMaintenanceStatus(store, adopted.checkpointId!)
    expect(statusReport.checkpoint.status).toBe('activated')
    expect(statusReport.activeDriverId).toBe('open-mercato/aws-kms')

    // Verify AWS serving service decrypts existing ciphertext unchanged!
    const awsServing = new EnterpriseEnvelopeKmsService({ adapter: awsAdapter, store })
    const awsTenantDek = (await awsServing.getTenantDek(tenantId))!
    expect(awsTenantDek.key).toBe(originalTenantDek.key)
    expect(decryptWithAesGcm(existingCiphertext, awsTenantDek.key)).toBe('customer@acme.test')
    expect((await awsServing.getTenantDek(systemScope))?.key).toBe(originalSystemDek.key)

    // 4. Cross-cloud rewrap AWS -> GCP
    const gcpSecret = crypto.randomBytes(32)
    const gcpAdapter = createAdapter({
      driverId: 'open-mercato/gcp-kms',
      profileId: 'prod-gcp',
      settingsRevision: 'gcp-rev-1',
      deploymentNamespace: 'prod-eu',
      kekRef: 'projects/acme/locations/europe-west3/keyRings/om/cryptoKeys/kek/cryptoKeyVersions/1',
      secret: gcpSecret,
    })

    const rewrapped = await runKmsRewrap({
      store,
      source: { kind: 'envelope-adapter', profileName: 'prod-aws', adapter: awsAdapter },
      targetProfileName: 'prod-gcp',
      targetAdapter: gcpAdapter,
      dryRun: false,
      ackOfflineFence: true,
      sampleCiphertexts: new Map([[tenantId, [existingCiphertext]]]),
    })
    expect(rewrapped.status).toBe('activated')
    expect(rewrapped.targetEpoch).toBe(adopted.targetEpoch + 1)
    expect(gcpAdapter.unwrapCount).toBe(2)

    const gcpServing = new EnterpriseEnvelopeKmsService({ adapter: gcpAdapter, store })
    const gcpDek = (await gcpServing.getTenantDek(tenantId))!
    expect(gcpDek.key).toBe(originalTenantDek.key)
    expect(decryptWithAesGcm(existingCiphertext, gcpDek.key)).toBe('customer@acme.test')

    // 5. Interrupted same-DEK rewrap can be discarded cleanly; interrupted DEK rotation after rewrite CANNOT
    const currentBinding = (await store.getBinding())!
    const safeCheckpoint = await store.createCheckpoint({
      kind: 'rewrap',
      sourceProfile: 'prod-gcp',
      sourceDriverId: 'open-mercato/gcp-kms',
      targetProfile: 'prod-azure',
      targetDriverId: 'open-mercato/azure-key-vault',
      deploymentNamespace: 'prod-eu',
      baseEpoch: currentBinding.epoch,
      targetEpoch: currentBinding.epoch + 1,
      scopeInventory: [tenantId, systemScope],
    })
    await store.fenceBinding({ expectedEpoch: currentBinding.epoch, reason: 'rewrap-in-progress', checkpointId: safeCheckpoint.id })
    await discardKmsMaintenanceCheckpoint(store, safeCheckpoint.id)
    expect((await store.getBinding())?.status).toBe('active')

    const rewrittenCheckpoint = await store.createCheckpoint({
      kind: 'rotate',
      sourceProfile: 'prod-gcp',
      sourceDriverId: 'open-mercato/gcp-kms',
      targetProfile: 'prod-gcp-gen2',
      targetDriverId: 'open-mercato/gcp-kms',
      deploymentNamespace: 'prod-eu',
      baseEpoch: currentBinding.epoch,
      targetEpoch: currentBinding.epoch + 1,
      scopeInventory: [tenantId],
    })
    await store.fenceBinding({ expectedEpoch: currentBinding.epoch, reason: 'rotate-in-progress', checkpointId: rewrittenCheckpoint.id })
    await store.updateCheckpoint(rewrittenCheckpoint.id, { ciphertextRewritten: true })
    await expect(discardKmsMaintenanceCheckpoint(store, rewrittenCheckpoint.id)).rejects.toMatchObject({
      code: 'maintenance_fenced',
    })
    expect((await store.getBinding())?.status).toBe('fenced')
  })

  it('produces backup custody inventory without KMS unwrap grants, detects tampering, enforces quarantine, and supports quarantined cross-cloud restore rewrap', async () => {
    const tenantId = crypto.randomUUID()
    const awsSecret = crypto.randomBytes(32)
    const awsAdapter = createAdapter({
      driverId: 'open-mercato/aws-kms',
      profileId: 'prod-aws',
      settingsRevision: 'rev-1',
      deploymentNamespace: 'prod-eu',
      kekRef: 'arn:aws:kms:eu-central-1:111122223333:key/aws-backup-kek',
      secret: awsSecret,
    })

    await store.initializeBinding({
      deploymentNamespace: 'prod-eu',
      driverId: 'open-mercato/aws-kms',
      profileId: 'prod-aws',
      settingsRevision: 'rev-1',
      allowedKekRefs: [...awsAdapter.allowedKekRefs],
    })
    await store.registerScope({ deploymentNamespace: 'prod-eu', scopeKind: 'tenant', logicalKeyId: tenantId })
    const serving = new EnterpriseEnvelopeKmsService({ adapter: awsAdapter, store })
    const dek = (await serving.createTenantDek(tenantId))!
    const sampleCipher = encryptWithAesGcm('backup-secret-row', dek.key).value

    // Build backup custody inventory — ZERO unwrap calls made!
    const unwrapBefore = awsAdapter.unwrapCount
    const custody = await buildBackupKmsCustodyInventory(store)
    expect(awsAdapter.unwrapCount).toBe(unwrapBefore)
    expect(custody).not.toBeNull()
    expect(kmsCustodyInventorySchema.parse(custody)).toEqual(custody)
    expect(JSON.stringify(custody)).not.toContain(dek.key)

    // Backward-compatible manifestSchema accepts both legacy manifests without kmsCustody and new manifests with it
    const baseManifest = {
      schemaVersion: 1,
      state: 'complete',
      backupId: crypto.randomUUID(),
      kind: 'postgresql-logical-chunked',
      scope: 'whole-database',
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      encryption: { mode: 'age-v1', recipientSetFingerprint: 'a'.repeat(64) },
      compression: 'gzip',
      consistency: { mode: 'single-snapshot', epochs: 1 },
      sourceIdentityDigest: 'b'.repeat(64),
      serverMajor: 17,
      encoding: 'UTF8',
      collation: 'C',
      index: { path: 'index.age', sizeBytes: '128', sha256: 'c'.repeat(64) },
      chunkCount: 2,
      totalCipherBytes: '256',
      exclusions: ['vault'],
    }
    expect(manifestSchema.parse(baseManifest).kmsCustody).toBeUndefined()
    expect(manifestSchema.parse({ ...baseManifest, kmsCustody: custody! }).kmsCustody?.inventoryDigest).toBe(
      custody!.inventoryDigest,
    )

    // Missing source cloud access keeps restore quarantined!
    await expect(
      verifyRestoredKmsCustody({
        store,
        expectedCustody: custody!,
        adaptersByDriver: new Map(),
      }),
    ).rejects.toMatchObject({ code: 'custody_unverified' })

    // Read-only source recovery identity (unwrap ONLY, wrap forbidden) passes custody verification
    const readOnlyAws = createAdapter({
      driverId: 'open-mercato/aws-kms',
      profileId: 'prod-aws',
      settingsRevision: 'rev-1',
      deploymentNamespace: 'prod-eu',
      kekRef: 'arn:aws:kms:eu-central-1:111122223333:key/aws-backup-kek',
      secret: awsSecret,
      readOnly: true,
    })
    const verified = await verifyRestoredKmsCustody({
      store,
      expectedCustody: custody!,
      adaptersByDriver: new Map([['open-mercato/aws-kms', readOnlyAws]]),
      sampleCiphertexts: new Map([[tenantId, [sampleCipher]]]),
    })
    expect(verified.quarantineReleasable).toBe(true)
    expect(verified.verifiedScopes).toBe(1)

    // Cross-cloud / cross-namespace quarantined restore rewrap (prod-eu AWS -> dr-us Azure)
    const azureSecret = crypto.randomBytes(32)
    const azureDrAdapter = createAdapter({
      driverId: 'open-mercato/azure-key-vault',
      profileId: 'dr-azure',
      settingsRevision: 'az-rev-1',
      deploymentNamespace: 'dr-us',
      kekRef: 'https://dr-kv.vault.azure.net/keys/kek/v1',
      secret: azureSecret,
    })
    const restoredRewrap = await verifyAndRewrapQuarantinedRestore({
      store,
      expectedCustody: custody!,
      sourceProfileName: 'prod-aws',
      sourceAdapter: readOnlyAws,
      targetProfileName: 'dr-azure',
      targetAdapter: azureDrAdapter,
      sampleCiphertexts: new Map([[tenantId, [sampleCipher]]]),
    })
    expect(restoredRewrap.status).toBe('activated')
    expect(restoredRewrap.deploymentNamespace).toBe('dr-us')

    const drServing = new EnterpriseEnvelopeKmsService({ adapter: azureDrAdapter, store })
    expect((await drServing.getTenantDek(tenantId))?.key).toBe(dek.key)
    expect(decryptWithAesGcm(sampleCipher, (await drServing.getTenantDek(tenantId))!.key)).toBe('backup-secret-row')

    // Tampered manifest digest keeps restore quarantined
    await expect(
      verifyRestoredKmsCustody({
        store,
        expectedCustody: { ...custody!, inventoryDigest: 'f'.repeat(64) },
        adaptersByDriver: new Map([['open-mercato/azure-key-vault', azureDrAdapter]]),
      }),
    ).rejects.toMatchObject({ code: 'custody_unverified' })
  })

  it('resumes or discards an interrupted greenfield adoption without reopening an unverified binding', async () => {
    const tenantA = crypto.randomUUID()
    const tenantB = crypto.randomUUID()
    const legacyKms = createDerivedKeyKmsService('derived-root-secret-for-interrupted-adoption!!')
    const legacySource = {
      kind: 'legacy-kms' as const,
      profileName: 'derived' as const,
      driverId: 'legacy/derived',
      service: legacyKms,
      scopeIds: [tenantA, tenantB],
    }
    const awsSecret = crypto.randomBytes(32)
    const healthy = createAdapter({
      driverId: 'open-mercato/aws-kms',
      profileId: 'prod-aws',
      settingsRevision: 'aws-rev-1',
      deploymentNamespace: 'prod-eu',
      kekRef: 'arn:aws:kms:eu-central-1:111122223333:key/aws-1',
      secret: awsSecret,
    })
    let wrapsBeforeOutage = 1
    const flaky: EnterpriseEnvelopeAdapter = {
      ...healthy,
      async wrap(input) {
        if (wrapsBeforeOutage <= 0) throw new Error('simulated KMS outage')
        wrapsBeforeOutage -= 1
        return healthy.wrap(input)
      },
      unwrap: (input) => healthy.unwrap(input),
    }

    await expect(
      runKmsRewrap({ store, source: legacySource, targetProfileName: 'prod-aws', targetAdapter: flaky, ackOfflineFence: true }),
    ).rejects.toThrow()
    const fenced = (await store.getBinding())!
    expect(fenced.status).toBe('fenced')
    expect(fenced.epoch).toBe(1)
    const checkpointId = fenced.maintenanceCheckpointId!
    const checkpoint = (await store.getCheckpoint(checkpointId))!
    expect(checkpoint.baseEpoch).toBe(1)
    expect(checkpoint.targetEpoch).toBe(2)

    await expect(
      runKmsRewrap({ store, source: legacySource, targetProfileName: 'prod-aws', targetAdapter: healthy, ackOfflineFence: true }),
    ).rejects.toMatchObject({ code: 'maintenance_fenced' })

    await expect(
      store.fenceBinding({ expectedEpoch: 1, reason: 'rewrap-in-progress', checkpointId: crypto.randomUUID() }),
    ).rejects.toMatchObject({ code: 'epoch_mismatch' })
    await expect(
      store.activateStagedEnvelopesAndBinding({
        checkpointId: crypto.randomUUID(),
        expectedEpoch: 1,
        targetEpoch: 2,
        deploymentNamespace: 'prod-eu',
        driverId: 'open-mercato/aws-kms',
        profileId: 'prod-aws',
        settingsRevision: 'aws-rev-1',
        allowedKekRefs: [],
        stagedEnvelopeIds: [],
      }),
    ).rejects.toMatchObject({ code: 'checkpoint_conflict' })

    const discarded = await discardKmsMaintenanceCheckpoint(store, checkpointId)
    expect(discarded.discardedEnvelopes).toBe(1)
    expect((await store.getBinding())?.status).toBe('unadopted')
    expect(await store.listScopes('prod-eu')).toHaveLength(0)

    wrapsBeforeOutage = 1
    await expect(
      runKmsRewrap({ store, source: legacySource, targetProfileName: 'prod-aws', targetAdapter: flaky, ackOfflineFence: true }),
    ).rejects.toThrow()
    const secondRun = (await store.getBinding())!
    expect(secondRun.status).toBe('fenced')
    const resumed = await runKmsRewrap({
      store,
      source: legacySource,
      targetProfileName: 'prod-aws',
      targetAdapter: healthy,
      ackOfflineFence: true,
      resumeCheckpointId: secondRun.maintenanceCheckpointId!,
    })
    expect(resumed.status).toBe('activated')
    expect(resumed.targetEpoch).toBe(secondRun.epoch + 1)

    const serving = new EnterpriseEnvelopeKmsService({ adapter: healthy, store })
    expect((await serving.getTenantDek(tenantA))?.key).toBe((await legacyKms.getTenantDek(tenantA))?.key)
    expect((await serving.getTenantDek(tenantB))?.key).toBe((await legacyKms.getTenantDek(tenantB))?.key)
  })

  it('retries a same-namespace rewrap after a discarded run instead of colliding with the discarded wrapper slot', async () => {
    const tenantId = crypto.randomUUID()
    const sourceAdapter = createAdapter({
      driverId: 'open-mercato/aws-kms',
      profileId: 'prod-aws',
      settingsRevision: 'rev-1',
      deploymentNamespace: 'prod-eu',
      kekRef: 'arn:aws:kms:eu-central-1:111122223333:key/old-kek',
    })
    await store.initializeBinding({
      deploymentNamespace: 'prod-eu',
      driverId: 'open-mercato/aws-kms',
      profileId: 'prod-aws',
      settingsRevision: 'rev-1',
      allowedKekRefs: [...sourceAdapter.allowedKekRefs],
    })
    await store.registerScope({ deploymentNamespace: 'prod-eu', scopeKind: 'tenant', logicalKeyId: tenantId })
    const original = (await new EnterpriseEnvelopeKmsService({ adapter: sourceAdapter, store }).createTenantDek(tenantId))!

    const targetAdapter = createAdapter({
      driverId: 'open-mercato/aws-kms',
      profileId: 'prod-aws-new-kek',
      settingsRevision: 'rev-2',
      deploymentNamespace: 'prod-eu',
      kekRef: 'arn:aws:kms:eu-central-1:111122223333:key/new-kek',
    })
    const failingVerify: EnterpriseEnvelopeAdapter = {
      ...targetAdapter,
      wrap: (input) => targetAdapter.wrap(input),
      async unwrap() {
        throw new Error('simulated verification outage')
      },
    }
    await expect(
      runKmsRewrap({
        store,
        source: { kind: 'envelope-adapter', profileName: 'prod-aws', adapter: sourceAdapter },
        targetProfileName: 'prod-aws-new-kek',
        targetAdapter: failingVerify,
        ackOfflineFence: true,
      }),
    ).rejects.toThrow()
    const fenced = (await store.getBinding())!
    await discardKmsMaintenanceCheckpoint(store, fenced.maintenanceCheckpointId!)
    expect((await store.getBinding())?.status).toBe('active')
    expect((await store.getActiveEnvelope('prod-eu', tenantId))?.scope.status).toBe('active')

    const retried = await runKmsRewrap({
      store,
      source: { kind: 'envelope-adapter', profileName: 'prod-aws', adapter: sourceAdapter },
      targetProfileName: 'prod-aws-new-kek',
      targetAdapter,
      ackOfflineFence: true,
    })
    expect(retried.status).toBe('activated')
    const active = (await store.getActiveEnvelope('prod-eu', tenantId))!
    expect(active.envelope?.wrapperRevision).toBe(3)
    expect(active.envelope?.kekRef).toBe('arn:aws:kms:eu-central-1:111122223333:key/new-kek')
    const rewrappedServing = new EnterpriseEnvelopeKmsService({ adapter: targetAdapter, store })
    expect((await rewrappedServing.getTenantDek(tenantId))?.key).toBe(original.key)
  })

  async function stageCompetingCheckpoints() {
    const tenantId = crypto.randomUUID()
    const source = {
      deploymentNamespace: 'source',
      driverId: 'open-mercato/aws-kms',
      profileId: 'source-profile',
      settingsRevision: 'rev-1',
      allowedKekRefs: ['source-kek'],
    }
    await store.initializeBinding(source)
    const target = {
      deploymentNamespace: 'target',
      driverId: 'open-mercato/gcp-kms',
      profileId: 'target-profile',
      settingsRevision: 'rev-1',
      allowedKekRefs: ['target-kek'],
    }
    const plan = {
      kind: 'rewrap' as const,
      sourceProfile: source.profileId,
      sourceDriverId: source.driverId,
      targetProfile: target.profileId,
      targetDriverId: target.driverId,
      deploymentNamespace: target.deploymentNamespace,
      baseEpoch: 1,
      targetEpoch: 2,
      scopeInventory: [tenantId],
    }
    const winner = await store.createCheckpoint(plan)
    const loser = await store.createCheckpoint(plan)
    await store.fenceBinding({ expectedEpoch: 1, reason: 'rewrap-in-progress', checkpointId: winner.id })
    await expect(
      store.fenceBinding({ expectedEpoch: 1, reason: 'rewrap-in-progress', checkpointId: loser.id }),
    ).rejects.toMatchObject({ code: 'epoch_mismatch' })
    const scope = await store.registerMaintenanceScope(winner.id, {
      deploymentNamespace: target.deploymentNamespace,
      scopeKind: 'tenant',
      logicalKeyId: tenantId,
    })
    const stage = {
      checkpointId: winner.id,
      scopeId: scope.id,
      deploymentNamespace: target.deploymentNamespace,
      scopeKind: scope.scopeKind,
      logicalKeyId: tenantId,
      generation: 1,
      wrapperRevision: 1,
      driverId: target.driverId,
      profileId: target.profileId,
      settingsRevision: target.settingsRevision,
      kekRef: target.allowedKekRefs[0],
      wrapFormat: 'test-v1',
      contextDigest: 'a'.repeat(64),
      wrappedDekBlob: Buffer.alloc(32),
      bindingEpoch: 2,
    }
    const staged = await store.stageEnvelope(stage)
    return {
      winner,
      loser,
      stage,
      activate: () => store.activateStagedEnvelopesAndBinding({
        ...target,
        checkpointId: winner.id,
        expectedEpoch: 1,
        targetEpoch: 2,
        stagedEnvelopeIds: [staged.id],
      }),
    }
  }

  it('refuses discard by the checkpoint that lost the fence and limits owner discard to its target inventory', async () => {
    const { winner, loser, stage } = await stageCompetingCheckpoints()
    const otherScope = await store.registerScope({
      deploymentNamespace: stage.deploymentNamespace,
      scopeKind: 'tenant',
      logicalKeyId: crypto.randomUUID(),
    })
    await scopedPool.query(
      `insert into enterprise_kms_dek_envelopes (
         scope_id, deployment_namespace, scope_kind, logical_key_id, generation, wrapper_revision,
         driver_id, profile_id, settings_revision, kek_ref, wrap_format, context_digest, wrapped_dek_blob,
         status, binding_epoch
       )
       select $1, deployment_namespace, scope_kind, $2, generation, wrapper_revision,
         driver_id, profile_id, settings_revision, kek_ref, wrap_format, context_digest, wrapped_dek_blob,
         status, binding_epoch
       from enterprise_kms_dek_envelopes where scope_id = $3`,
      [otherScope.id, otherScope.logicalKeyId, stage.scopeId],
    )

    await expect(discardKmsMaintenanceCheckpoint(store, loser.id)).rejects.toMatchObject({ code: 'checkpoint_conflict' })
    expect(await store.getCheckpoint(loser.id)).toMatchObject({ status: 'staged' })
    expect(await store.getBinding()).toMatchObject({ status: 'fenced', maintenanceCheckpointId: winner.id })
    expect(await store.findStagedEnvelope(stage)).not.toBeNull()

    await expect(discardKmsMaintenanceCheckpoint(store, winner.id)).resolves.toMatchObject({ discardedEnvelopes: 1 })
    expect(await store.listAllEnvelopes(stage.deploymentNamespace)).toEqual(expect.arrayContaining([
      expect.objectContaining({ logicalKeyId: stage.logicalKeyId, status: 'discarded' }),
      expect.objectContaining({ logicalKeyId: otherScope.logicalKeyId, status: 'staged' }),
    ]))
    expect(await store.getBinding()).toMatchObject({ status: 'active', epoch: 1, maintenanceCheckpointId: null })
    await expect(
      store.fenceBinding({ expectedEpoch: 1, reason: 'rewrap-in-progress', checkpointId: winner.id }),
    ).rejects.toMatchObject({ code: 'checkpoint_conflict' })
  })

  it('serializes discard against activation without reopening the losing path', async () => {
    const { winner, stage, activate } = await stageCompetingCheckpoints()
    const [activation, discard] = await Promise.allSettled([
      activate(),
      discardKmsMaintenanceCheckpoint(store, winner.id),
    ])
    const binding = await store.getBinding()
    const checkpoint = await store.getCheckpoint(winner.id)
    const envelopes = await store.listAllEnvelopes(stage.deploymentNamespace)
    if (activation.status === 'fulfilled') {
      expect(discard).toMatchObject({ status: 'rejected', reason: { code: 'checkpoint_conflict' } })
      expect(binding).toMatchObject({ status: 'active', epoch: 2, maintenanceCheckpointId: null })
      expect(checkpoint).toMatchObject({ status: 'activated' })
      expect(envelopes).toEqual([expect.objectContaining({ status: 'active' })])
    } else {
      expect(activation.reason).toMatchObject({ code: 'checkpoint_conflict' })
      expect(discard).toMatchObject({ status: 'fulfilled', value: { discardedEnvelopes: 1 } })
      expect(binding).toMatchObject({ status: 'active', epoch: 1, maintenanceCheckpointId: null })
      expect(checkpoint).toMatchObject({ status: 'discarded' })
      expect(envelopes).toEqual([expect.objectContaining({ status: 'discarded' })])
    }
    await expect(store.updateCheckpoint(winner.id, { status: 'verifying' })).rejects.toMatchObject({ code: 'checkpoint_conflict' })
    await expect(store.stageEnvelope({ ...stage, wrapperRevision: 2 })).rejects.toMatchObject({ code: 'checkpoint_conflict' })
  })

  it('refuses a legacy adoption scope list that omits any tenant in the application inventory', async () => {
    const covered = crypto.randomUUID()
    const omitted = crypto.randomUUID()
    const pool = createEnterpriseKeyStorePool({ pool: scopedPool })
    await scopedPool.query('create table tenants (id uuid primary key)')
    try {
      await scopedPool.query('insert into tenants (id) values ($1), ($2)', [covered, omitted])
      await expect(assertAdoptionCoversTenantInventory(pool, [covered, 'system:auth:user'])).rejects.toMatchObject({
        code: 'custody_unverified',
      })
      await expect(assertAdoptionCoversTenantInventory(pool, [covered, omitted])).resolves.toBeUndefined()
    } finally {
      await scopedPool.query('drop table tenants')
    }
  })
})
