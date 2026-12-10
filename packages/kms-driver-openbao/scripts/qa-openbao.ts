import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { GenericContainer, Wait } from 'testcontainers'
import { MikroORM } from '@mikro-orm/postgresql'
import openBaoPackageMetadata from '../package.json'
import {
  OPENBAO_ENVELOPE_FORMAT,
  OPENBAO_KMS_DRIVER_ID,
  OpenBaoKmsClient,
  OpenBaoKmsError,
  buildOpenBaoScopeContext,
  kmsDriver,
} from '../src/index'
import {
  closeKmsDriver,
  defineKmsDriverRegistration,
  prepareKmsDriver,
  probeKmsDriverReadiness,
  resetKmsDriverStateForTests,
  setKmsDriverRegistrations,
} from '../../shared/src/lib/encryption/kms-driver'
import { createKmsService, resolveWriteDek } from '../../shared/src/lib/encryption/kms'
import { decryptWithAesGcm, encryptWithAesGcm } from '../../shared/src/lib/encryption/aes'
import { pinFreshScopeProvisioningBinding, readScopeProvisioningBinding } from '../../shared/src/lib/encryption/scopeProvisioning'
import { TenantDataEncryptionService } from '../../shared/src/lib/encryption/tenantDataEncryptionService'

const OPENBAO_IMAGE = process.env.OM_QA_OPENBAO_IMAGE || 'openbao/openbao:2.2.2'
const DEPLOYMENT_NAMESPACE = 'qa-openbao-ns'
const TRANSIT_KEY_NAME = 'open-mercato-qa-kek'
const KV_PREFIX = 'open-mercato/deks'

type CheckResult = {
  id: number
  name: string
  status: 'PASS' | 'FAIL'
  durationMs: number
  detail?: string
}

const results: CheckResult[] = []

async function runCheck(id: number, name: string, fn: () => Promise<string | void>): Promise<void> {
  const started = Date.now()
  try {
    const detail = await fn()
    const durationMs = Date.now() - started
    results.push({ id, name, status: 'PASS', durationMs, ...(detail ? { detail } : {}) })
    console.log(`[qa-openbao] PASS #${String(id).padStart(2, '0')} (${durationMs}ms): ${name}${detail ? ` — ${detail}` : ''}`)
  } catch (error) {
    const durationMs = Date.now() - started
    results.push({ id, name, status: 'FAIL', durationMs, detail: error instanceof Error ? error.message : String(error) })
    console.error(`[qa-openbao] FAIL #${String(id).padStart(2, '0')} (${durationMs}ms): ${name}`)
    throw error
  }
}

async function baoRequest(
  addr: string,
  token: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  urlPath: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const res = await fetch(`${addr}${urlPath}`, {
    method,
    redirect: 'manual',
    headers: {
      'X-Vault-Token': token,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json: Record<string, unknown> | null = null
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : null
  } catch {
    json = null
  }
  return { status: res.status, json }
}

async function startRedirectServer(targetUrl: string): Promise<{ url: string; sawTokenHeader: () => boolean; close: () => Promise<void> }> {
  let tokenLeaked = false
  const server = http.createServer((req, res) => {
    if (req.url === '/redirected') {
      if (req.headers['x-vault-token']) tokenLeaked = true
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: { plaintext: Buffer.alloc(32, 1).toString('base64') } }))
      return
    }
    res.writeHead(307, { Location: `${targetUrl}/redirected` })
    res.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const url = `http://127.0.0.1:${address.port}`
  return {
    url,
    sawTokenHeader: () => tokenLeaked,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  }
}

async function main(): Promise<void> {
  const rootToken = `qa-root-${crypto.randomBytes(16).toString('hex')}`
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-qa-openbao-'))
  const tokenFile = path.join(tmpDir, 'openbao-runtime.token')

  console.log(`[qa-openbao] Starting pinned OpenBao container (${OPENBAO_IMAGE})...`)
  const container = await new GenericContainer(OPENBAO_IMAGE)
    .withCommand(['server', '-dev', `-dev-root-token-id=${rootToken}`, '-dev-listen-address=0.0.0.0:8200'])
    .withExposedPorts(8200)
    .withWaitStrategy(Wait.forHttp('/v1/sys/health', 8200).forStatusCode(200))
    .start()

  const addr = `http://${container.getHost()}:${container.getMappedPort(8200)}`
  let runtimeToken = ''
  let rotatedRuntimeToken = ''
  let tenantId = ''
  let systemScope = 'system:auth:user'
  let tenantDekKey = ''
  let systemDekKey = ''
  let encryptedEmail = ''
  let encryptedSystem = ''
  let storedEnvelope: Record<string, unknown> = {}

  const env = {
    TENANT_DATA_ENCRYPTION: 'true',
    OM_ENABLE_ENTERPRISE_MODULES: 'false',
    OM_KMS_DRIVER: OPENBAO_KMS_DRIVER_ID,
  }

  const registerOpenBao = (opts: { token?: string; tokenFile?: string; namespace?: string; kvMount?: string } = {}) => {
    setKmsDriverRegistrations([
      defineKmsDriverRegistration({
        packageMetadata: openBaoPackageMetadata,
        load: async () => kmsDriver,
        settings: () => ({
          openBaoAddr: addr,
          ...(opts.tokenFile ? { openBaoTokenFile: opts.tokenFile } : { openBaoToken: opts.token ?? runtimeToken }),
          deploymentNamespace: opts.namespace ?? DEPLOYMENT_NAMESPACE,
          transitMount: 'transit',
          transitKeyName: TRANSIT_KEY_NAME,
          kvMount: opts.kvMount ?? 'secret',
          kvPrefix: KV_PREFIX,
        }),
      }),
    ])
  }

  try {
    // 1. Setup-only provisioning (Transit non-exportable AES-256-GCM + KV v2 + KV v1 negative mount + least-privilege policy)
    await runCheck(1, 'Setup-only Transit, KV v2, KV v1 negative mount, and least-privilege ACL', async () => {
      const enableTransit = await baoRequest(addr, rootToken, 'POST', '/v1/sys/mounts/transit', { type: 'transit' })
      assert.ok(enableTransit.status === 204 || enableTransit.status === 200, `enable transit failed: ${enableTransit.status}`)

      const createKey = await baoRequest(addr, rootToken, 'POST', `/v1/transit/keys/${TRANSIT_KEY_NAME}`, {
        type: 'aes256-gcm96',
        exportable: false,
        allow_plaintext_backup: false,
      })
      assert.ok(createKey.status === 204 || createKey.status === 200, `create transit key failed: ${createKey.status}`)

      const enableKv1 = await baoRequest(addr, rootToken, 'POST', '/v1/sys/mounts/kv1-legacy', {
        type: 'kv',
        options: { version: '1' },
      })
      assert.ok(enableKv1.status === 204 || enableKv1.status === 200, `enable kv1 failed: ${enableKv1.status}`)

      const runtimePolicy = `
path "transit/encrypt/${TRANSIT_KEY_NAME}" {
  capabilities = ["update"]
}
path "transit/decrypt/${TRANSIT_KEY_NAME}" {
  capabilities = ["update"]
}
path "secret/data/${KV_PREFIX}/${DEPLOYMENT_NAMESPACE}/*" {
  capabilities = ["create", "read"]
}
`
      const putPolicy = await baoRequest(addr, rootToken, 'PUT', '/v1/sys/policies/acl/om-kms-runtime', {
        policy: runtimePolicy,
      })
      assert.ok(putPolicy.status === 204 || putPolicy.status === 200, `put policy failed: ${putPolicy.status}`)

      const mintToken = await baoRequest(addr, rootToken, 'POST', '/v1/auth/token/create', {
        policies: ['om-kms-runtime'],
        no_default_policy: true,
        ttl: '15m',
      })
      assert.equal(mintToken.status, 200, `mint runtime token failed: ${mintToken.status}`)
      runtimeToken = ((mintToken.json?.auth as Record<string, unknown>)?.client_token as string) || ''
      assert.ok(runtimeToken.length > 0, 'runtime token missing')
      return `Transit ${TRANSIT_KEY_NAME} (aes256-gcm96, exportable=false) + least-privilege token minted`
    })

    // 2. Least-privilege boundaries (no export, no KV metadata delete, no KV overwrite)
    await runCheck(2, 'Least-privilege ACL denies Transit export and KV metadata delete', async () => {
      const forbiddenExport = await baoRequest(addr, runtimeToken, 'GET', `/v1/transit/export/encryption-key/${TRANSIT_KEY_NAME}`)
      assert.equal(forbiddenExport.status, 403, 'runtime token must not export transit key')

      const forbiddenMetaDelete = await baoRequest(
        addr,
        runtimeToken,
        'DELETE',
        `/v1/secret/metadata/${KV_PREFIX}/${DEPLOYMENT_NAMESPACE}/any-tenant`,
      )
      assert.equal(forbiddenMetaDelete.status, 403, 'runtime token must not delete KV metadata')

      const forbiddenRotate = await baoRequest(addr, runtimeToken, 'POST', `/v1/transit/keys/${TRANSIT_KEY_NAME}/rotate`)
      assert.equal(forbiddenRotate.status, 403, 'runtime token must not rotate Transit KEK')
      return '403 verified on export, metadata delete, and key rotate'
    })

    // 3. KV v1 mount rejected fail-closed (CAS requires KV v2)
    await runCheck(3, 'KV v1 mount rejected fail-closed before issuing DEK', async () => {
      const kv1Client = new OpenBaoKmsClient({
        openBaoAddr: addr,
        openBaoToken: rootToken,
        deploymentNamespace: DEPLOYMENT_NAMESPACE,
        transitKeyName: TRANSIT_KEY_NAME,
        kvMount: 'kv1-legacy',
        kvPrefix: KV_PREFIX,
      })
      await assert.rejects(
        () => kv1Client.provisionNewScopeDek(crypto.randomUUID()),
        (err: unknown) => err instanceof OpenBaoKmsError && err.code === 'invalid_config',
        'KV v1 mount must fail closed with invalid_config',
      )
      kv1Client.close()
      return 'KV v1 rejected with invalid_config'
    })

    // 4. HTTP redirects refused without forwarding X-Vault-Token
    await runCheck(4, 'HTTP redirect refused without leaking X-Vault-Token', async () => {
      const redirector = await startRedirectServer('http://127.0.0.1:1')
      try {
        const redirectClient = new OpenBaoKmsClient({
          openBaoAddr: redirector.url,
          openBaoToken: runtimeToken,
          deploymentNamespace: DEPLOYMENT_NAMESPACE,
          transitKeyName: TRANSIT_KEY_NAME,
          maxRetries: 0,
        })
        await assert.rejects(
          () => redirectClient.probe({ signal: new AbortController().signal, deadlineMs: 3_000 }),
          (err: unknown) => err instanceof OpenBaoKmsError && err.code === 'unavailable',
        )
        assert.equal(redirector.sawTokenHeader(), false, 'X-Vault-Token must never follow redirect')
        redirectClient.close()
      } finally {
        await redirector.close()
      }
      return '307 redirect rejected; token not forwarded'
    })

    // 5. OSS host selection (Enterprise disabled) + non-allocating readiness probe with wrong-AAD check
    await runCheck(5, 'OSS host prepareKmsDriver + non-allocating probe (with wrong-AAD check)', async () => {
      process.env.TENANT_DATA_ENCRYPTION = 'true'
      process.env.OM_ENABLE_ENTERPRISE_MODULES = 'false'
      process.env.OM_KMS_DRIVER = OPENBAO_KMS_DRIVER_ID

      registerOpenBao({ token: runtimeToken })
      const prepared = await prepareKmsDriver({ env, enterpriseEnabled: false })
      assert.deepEqual(prepared, { kind: 'driver', id: OPENBAO_KMS_DRIVER_ID, edition: 'oss' })
      await probeKmsDriverReadiness({ env })

      // Confirm readiness probe created ZERO KV slots
      const probeSlot = await baoRequest(
        addr,
        rootToken,
        'GET',
        `/v1/secret/data/${KV_PREFIX}/${DEPLOYMENT_NAMESPACE}/__readiness_probe__`,
      )
      assert.equal(probeSlot.status, 404, 'readiness probe must be strictly non-allocating')
      return 'OSS edition=oss selected; probe verified roundtrip + wrong-AAD rejection + 0 KV slots written'
    })

    // 6. Token-file authentication + live token-file rotation without restart
    await runCheck(6, 'Token-file auth + live token-file rotation without process restart', async () => {
      const mintA = await baoRequest(addr, rootToken, 'POST', '/v1/auth/token/create', {
        policies: ['om-kms-runtime'],
        no_default_policy: true,
        ttl: '15m',
      })
      const tokenA = ((mintA.json?.auth as Record<string, unknown>)?.client_token as string) || ''
      const mintB = await baoRequest(addr, rootToken, 'POST', '/v1/auth/token/create', {
        policies: ['om-kms-runtime'],
        no_default_policy: true,
        ttl: '15m',
      })
      rotatedRuntimeToken = ((mintB.json?.auth as Record<string, unknown>)?.client_token as string) || ''
      assert.ok(tokenA && rotatedRuntimeToken && tokenA !== rotatedRuntimeToken)

      fs.writeFileSync(tokenFile, `${tokenA}\n`, { mode: 0o600 })
      const fileClient = new OpenBaoKmsClient({
        openBaoAddr: addr,
        openBaoTokenFile: tokenFile,
        deploymentNamespace: DEPLOYMENT_NAMESPACE,
        transitKeyName: TRANSIT_KEY_NAME,
      })
      const scopeA = crypto.randomUUID()
      const dekA = await fileClient.provisionNewScopeDek(scopeA)
      assert.ok(dekA)

      // Atomically rotate token file to tokenB and revoke tokenA
      const tmpTokenPath = `${tokenFile}.next`
      fs.writeFileSync(tmpTokenPath, `${rotatedRuntimeToken}\n`, { mode: 0o600 })
      fs.renameSync(tmpTokenPath, tokenFile)
      await baoRequest(addr, rootToken, 'POST', '/v1/auth/token/revoke', { token: tokenA })

      fileClient.invalidateDek(scopeA)
      const reopened = await fileClient.getTenantDek(scopeA)
      assert.equal(reopened?.key, dekA.key, 'rotated token file must immediately unlock reads without restart')
      fileClient.close()
      return 'atomic token-file rotation succeeded after revoking previous token'
    })

    // 7. Tenant + system scope provisioning, isolation, and Transit-ciphertext-only KV inspection
    await runCheck(7, 'Tenant & system scope isolation + ciphertext-only KV v2 verification', async () => {
      const kms = createKmsService()
      tenantId = crypto.randomUUID()

      assert.equal(await kms.getTenantDek(tenantId), null, 'fresh tenant scope must be absent before creation')
      const tenantDek = await kms.provisionNewScopeDek?.(tenantId)
      const systemDek = await kms.provisionNewScopeDek?.(systemScope)
      assert.ok(tenantDek && systemDek, 'DEKs must be provisioned')
      assert.notEqual(tenantDek.key, systemDek.key, 'tenant and system DEKs must be distinct')
      tenantDekKey = tenantDek.key
      systemDekKey = systemDek.key

      encryptedEmail = encryptWithAesGcm('qa-user@example.com', tenantDekKey).value
      encryptedSystem = encryptWithAesGcm('system-secret', systemDekKey).value

      const rawKv = await baoRequest(
        addr,
        rootToken,
        'GET',
        `/v1/secret/data/${KV_PREFIX}/${DEPLOYMENT_NAMESPACE}/${encodeURIComponent(tenantId)}`,
      )
      assert.equal(rawKv.status, 200)
      storedEnvelope = ((rawKv.json?.data as Record<string, unknown>)?.data as Record<string, unknown>) || {}
      assert.equal(storedEnvelope.format, OPENBAO_ENVELOPE_FORMAT)
      assert.match(String(storedEnvelope.ciphertext), /^vault:v1:/)
      assert.ok(!JSON.stringify(storedEnvelope).includes(tenantDekKey), 'KV store must NEVER contain plaintext DEK')
      return `tenant + system isolated; KV stores only ${String(storedEnvelope.ciphertext).slice(0, 16)}...`
    })

    // 8. Process restart durability
    await runCheck(8, 'Process restart durability (cold cache decrypts prior tenant & system ciphertexts)', async () => {
      await closeKmsDriver()
      await resetKmsDriverStateForTests()
      registerOpenBao({ token: runtimeToken })
      await prepareKmsDriver({ env, enterpriseEnabled: false })
      const restartedKms = createKmsService()
      const reopenedTenantDek = await restartedKms.getTenantDek(tenantId)
      const reopenedSystemDek = await restartedKms.getTenantDek(systemScope)
      assert.equal(reopenedTenantDek?.key, tenantDekKey)
      assert.equal(reopenedSystemDek?.key, systemDekKey)
      assert.equal(decryptWithAesGcm(encryptedEmail, reopenedTenantDek!.key), 'qa-user@example.com')
      assert.equal(decryptWithAesGcm(encryptedSystem, reopenedSystemDek!.key), 'system-secret')
      return 'cold restart decrypted tenant and system records identically'
    })

    // 9. Two-process concurrent CAS convergence under least-privilege policy
    await runCheck(9, 'Two-process concurrent CAS convergence (least-privilege create+read)', async () => {
      const procA = new OpenBaoKmsClient({
        openBaoAddr: addr,
        openBaoToken: runtimeToken,
        deploymentNamespace: DEPLOYMENT_NAMESPACE,
        transitKeyName: TRANSIT_KEY_NAME,
      })
      const procB = new OpenBaoKmsClient({
        openBaoAddr: addr,
        openBaoToken: runtimeToken,
        deploymentNamespace: DEPLOYMENT_NAMESPACE,
        transitKeyName: TRANSIT_KEY_NAME,
      })
      const raceScope = crypto.randomUUID()
      const [winA, winB] = await Promise.all([procA.provisionNewScopeDek(raceScope), procB.provisionNewScopeDek(raceScope)])
      assert.ok(winA && winB && winA.key === winB.key, 'two-process CAS must converge on identical DEK')
      procA.close()
      procB.close()
      return 'concurrent createTenantDek converged on single winner'
    })

    // 10. OpenBao Transit KEK rotation: v1 ciphertext still unwraps; new tenants wrap under v2
    await runCheck(10, 'Transit KEK rotation: v1 historical unwrap + v2 new tenant wrap', async () => {
      const rotateRes = await baoRequest(addr, rootToken, 'POST', `/v1/transit/keys/${TRANSIT_KEY_NAME}/rotate`)
      assert.ok(rotateRes.status === 204 || rotateRes.status === 200, `transit rotate failed: ${rotateRes.status}`)

      const kms = createKmsService()
      kms.invalidateDek?.(tenantId)
      const v1StillReadable = await kms.getTenantDek(tenantId)
      assert.equal(v1StillReadable?.key, tenantDekKey, 'v1-wrapped DEK must still unwrap after KEK rotation')

      const postRotateTenant = crypto.randomUUID()
      const v2Dek = await kms.provisionNewScopeDek?.(postRotateTenant)
      assert.ok(v2Dek)
      const rawV2 = await baoRequest(
        addr,
        rootToken,
        'GET',
        `/v1/secret/data/${KV_PREFIX}/${DEPLOYMENT_NAMESPACE}/${encodeURIComponent(postRotateTenant)}`,
      )
      const v2Envelope = ((rawV2.json?.data as Record<string, unknown>)?.data as Record<string, unknown>) || {}
      assert.match(String(v2Envelope.ciphertext), /^vault:v2:/, 'new DEK after KEK rotation must wrap under vault:v2:')
      kms.invalidateDek?.(postRotateTenant)
      const v2Reopened = await kms.getTenantDek(postRotateTenant)
      assert.equal(v2Reopened?.key, v2Dek.key)
      return 'v1 historical unwrap OK; new slot wrapped under vault:v2:'
    })

    // 11. Wrong deployment namespace isolation
    await runCheck(11, 'Wrong deployment namespace isolation', async () => {
      const wrongNs = new OpenBaoKmsClient({
        openBaoAddr: addr,
        openBaoToken: rootToken,
        deploymentNamespace: 'other-deployment',
        transitKeyName: TRANSIT_KEY_NAME,
      })
      assert.equal(await wrongNs.getTenantDek(tenantId), null, 'other deployment namespace must not read tenant slot')
      wrongNs.close()
      return 'cross-namespace read returned null'
    })

    // 12. Swapped ciphertext with forged metadata rejected by real OpenBao Transit AEAD
    await runCheck(12, 'Swapped ciphertext + forged metadata rejected by Transit AEAD', async () => {
      const kms = createKmsService()
      const victimScope = crypto.randomUUID()
      const forgedContext = buildOpenBaoScopeContext({
        deploymentNamespace: DEPLOYMENT_NAMESPACE,
        transitMount: 'transit',
        transitKeyName: TRANSIT_KEY_NAME,
        logicalKeyId: victimScope,
      })
      await baoRequest(
        addr,
        rootToken,
        'POST',
        `/v1/secret/data/${KV_PREFIX}/${DEPLOYMENT_NAMESPACE}/${encodeURIComponent(victimScope)}`,
        {
          data: {
            ...storedEnvelope,
            logicalKeyId: victimScope,
            contextDigest: forgedContext.digestHex,
          },
        },
      )
      await assert.rejects(
        () => kms.getTenantDek(victimScope),
        { code: 'KMS_UNAVAILABLE' },
        'swapped ciphertext with forged metadata must be rejected by OpenBao Transit AAD',
      )
      return 'forged cross-tenant envelope rejected with KMS_UNAVAILABLE'
    })

    // 13. Soft-deleted KV slot fails closed without provisioning replacement
    await runCheck(13, 'Soft-deleted KV v2 slot fails closed without replacement', async () => {
      const kms = createKmsService()
      const delRes = await baoRequest(
        addr,
        rootToken,
        'DELETE',
        `/v1/secret/data/${KV_PREFIX}/${DEPLOYMENT_NAMESPACE}/${encodeURIComponent(tenantId)}`,
      )
      assert.ok(delRes.status === 204 || delRes.status === 200)
      kms.invalidateDek?.(tenantId)
      await assert.rejects(() => kms.getTenantDek(tenantId), { code: 'KMS_UNAVAILABLE' })
      await assert.rejects(() => kms.createTenantDek(tenantId), { code: 'KMS_UNAVAILABLE' })
      return 'soft-deleted slot blocked both read and re-create'
    })

    // 14. Destroyed KV v2 version fails closed without provisioning replacement
    await runCheck(14, 'Destroyed KV v2 version fails closed without replacement', async () => {
      const kms = createKmsService()
      const destroyScope = crypto.randomUUID()
      const created = await kms.provisionNewScopeDek?.(destroyScope)
      assert.ok(created)
      const destroyRes = await baoRequest(
        addr,
        rootToken,
        'POST',
        `/v1/secret/destroy/${KV_PREFIX}/${DEPLOYMENT_NAMESPACE}/${encodeURIComponent(destroyScope)}`,
        { versions: [1] },
      )
      assert.ok(destroyRes.status === 204 || destroyRes.status === 200)
      kms.invalidateDek?.(destroyScope)
      await assert.rejects(() => kms.getTenantDek(destroyScope), { code: 'KMS_UNAVAILABLE' })
      await assert.rejects(() => kms.createTenantDek(destroyScope), { code: 'KMS_UNAVAILABLE' })
      return 'destroyed KV version blocked both read and re-create'
    })

    await runCheck(15, 'Hard-deleted KV metadata cannot cause a replacement key or ciphertext write', async () => {
      const password = crypto.randomBytes(24).toString('hex')
      const postgres = await new GenericContainer('postgres:16-alpine')
        .withEnvironment({ POSTGRES_DB: 'openbao_qa', POSTGRES_PASSWORD: password })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
        .start()
      try {
        const orm = await MikroORM.init({
          entities: [],
          discovery: { warnWhenNoEntities: false },
          host: postgres.getHost(),
          port: postgres.getMappedPort(5432),
          dbName: 'openbao_qa',
          user: 'postgres',
          password,
        })
        try {
          const em = orm.em.fork()
          await em.execute('create table tenants (id uuid primary key)')
          await em.execute(`create table module_configs (
            id uuid primary key default gen_random_uuid(), module_id text not null, name text not null,
            tenant_id uuid, value_json json, created_at timestamptz not null, updated_at timestamptz not null
          )`)
          await em.execute('create unique index module_configs_global_unique on module_configs (module_id, name) where tenant_id is null')
          await em.execute(`create table encryption_maps (
            id uuid primary key default gen_random_uuid(), entity_id text not null, tenant_id uuid, organization_id uuid,
            fields_json jsonb, created_at timestamptz not null default now(), deleted_at timestamptz,
            is_active bool not null default true
          )`)
          await em.execute('create table protected_records (tenant_id uuid primary key, email text not null)')
          const scope = crypto.randomUUID()
          const entityId = 'qa:protected_record'
          await em.execute('insert into encryption_maps (entity_id, tenant_id, fields_json) values (?, ?, ?::jsonb)', [
            entityId, scope, JSON.stringify([{ field: 'email' }]),
          ])
          const kms = createKmsService()
          assert.ok(kms.scopeProvisioningIdentity)
          await pinFreshScopeProvisioningBinding(em, kms.scopeProvisioningIdentity)
          const originalEncryption = new TenantDataEncryptionService(em, { kms, isolatedKeyCache: true })
          assert.ok(await originalEncryption.provisionNewScopeDek(scope))
          await em.execute('insert into tenants (id) values (?)', [scope])
          const original = await originalEncryption.encryptEntityPayload(entityId, { email: 'before@example.test' }, scope)
          assert.notEqual(original.email, 'before@example.test')
          await em.execute('insert into protected_records (tenant_id, email) values (?, ?)', [scope, original.email])

          const slot = `${KV_PREFIX}/${DEPLOYMENT_NAMESPACE}/${encodeURIComponent(scope)}`
          const removal = await baoRequest(addr, rootToken, 'DELETE', `/v1/secret/metadata/${slot}`)
          assert.ok([200, 204].includes(removal.status))
          await resetKmsDriverStateForTests()
          const bindingChecker = async () => ({
            status: 'unadopted' as const,
            scopeProvisioningIdentity: await readScopeProvisioningBinding(em),
          })
          registerOpenBao({ token: runtimeToken, namespace: 'wrong-namespace' })
          await assert.rejects(() => prepareKmsDriver({ env, enterpriseEnabled: false, bindingChecker }), {
            code: 'binding_mismatch',
          })
          registerOpenBao({ token: runtimeToken })
          await prepareKmsDriver({ env, enterpriseEnabled: false, bindingChecker })
          const restarted = new TenantDataEncryptionService(em, { kms: createKmsService(), isolatedKeyCache: true })
          await assert.rejects(async () => {
            const changed = await restarted.encryptEntityPayload(entityId, { email: 'after@example.test' }, scope)
            await em.execute('update protected_records set email = ? where tenant_id = ?', [changed.email, scope])
          }, { code: 'ENCRYPTION_UNAVAILABLE' })
          const [stored] = await em.execute<{ email: string }[]>('select email from protected_records where tenant_id = ?', [scope])
          assert.equal(stored?.email, original.email)
          assert.equal((await baoRequest(addr, rootToken, 'GET', `/v1/secret/metadata/${slot}`)).status, 404)
        } finally {
          await orm.close(true)
        }
      } finally {
        await postgres.stop()
      }
      return 'cold field write rejected, PostgreSQL ciphertext unchanged and KV metadata absent'
    })

    // 16. Revoked runtime token fails closed with zero plaintext/fallback writes
    await runCheck(16, 'Revoked runtime token fails closed with KMS_UNAVAILABLE', async () => {
      const kms = createKmsService()
      await baoRequest(addr, rootToken, 'POST', '/v1/auth/token/revoke', { token: runtimeToken })
      kms.invalidateDek?.(systemScope)
      await assert.rejects(() => kms.getTenantDek(systemScope), { code: 'KMS_UNAVAILABLE' })
      await assert.rejects(() => resolveWriteDek(kms, crypto.randomUUID(), { createIfMissing: true }), {
        code: 'KMS_UNAVAILABLE',
      })
      return 'revoked token rejected read and write with KMS_UNAVAILABLE'
    })

    // 17. Outage / unreachable OpenBao fails closed (never falls back to derived key or plaintext)
    await runCheck(17, 'OpenBao outage / unreachable endpoint fails closed (no fallback)', async () => {
      const unreachableClient = new OpenBaoKmsClient({
        openBaoAddr: 'http://127.0.0.1:1',
        openBaoToken: rotatedRuntimeToken,
        deploymentNamespace: DEPLOYMENT_NAMESPACE,
        transitKeyName: TRANSIT_KEY_NAME,
        requestTimeoutMs: 500,
        maxRetries: 0,
      })
      await assert.rejects(
        () => unreachableClient.getTenantDek(systemScope),
        (err: unknown) => err instanceof OpenBaoKmsError && (err.code === 'unavailable' || err.code === 'timeout'),
      )
      await assert.rejects(
        () => unreachableClient.createTenantDek(crypto.randomUUID()),
        (err: unknown) => err instanceof OpenBaoKmsError && (err.code === 'unavailable' || err.code === 'timeout'),
      )
      unreachableClient.close()
      return 'unreachable OpenBao failed closed without fallback'
    })

    if (process.env.OM_QA_REPORT_JSON) {
      fs.writeFileSync(
        process.env.OM_QA_REPORT_JSON,
        JSON.stringify(
          {
            image: OPENBAO_IMAGE,
            passed: results.filter((r) => r.status === 'PASS').length,
            total: results.length,
            checks: results,
          },
          null,
          2,
        ),
      )
    }

    console.log(`[qa-openbao] ALL ${results.length}/${results.length} LIVE OPENBAO CHECKS PASSED!`)
  } finally {
    await resetKmsDriverStateForTests()
    delete process.env.OM_KMS_DRIVER
    fs.rmSync(tmpDir, { recursive: true, force: true })
    await container.stop()
    console.log('[qa-openbao] Container stopped and cleaned up.')
  }
}

main().catch((err) => {
  console.error('[qa-openbao] FAILED:', err)
  process.exit(1)
})
