import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { GenericContainer, Wait } from 'testcontainers'
import openBaoPackageMetadata from '../package.json'
import {
  OPENBAO_ENVELOPE_FORMAT,
  OPENBAO_KMS_DRIVER_ID,
  OpenBaoKmsClient,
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
import { createKmsService } from '../../shared/src/lib/encryption/kms'
import { decryptWithAesGcm, encryptWithAesGcm } from '../../shared/src/lib/encryption/aes'

const OPENBAO_IMAGE = process.env.OM_QA_OPENBAO_IMAGE || 'openbao/openbao:2.2.2'
const DEPLOYMENT_NAMESPACE = 'qa-openbao-ns'
const TRANSIT_KEY_NAME = 'open-mercato-qa-kek'
const KV_PREFIX = 'open-mercato/deks'

async function baoRequest(
  addr: string,
  token: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const res = await fetch(`${addr}${path}`, {
    method,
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

async function main(): Promise<void> {
  const rootToken = `qa-root-${crypto.randomBytes(16).toString('hex')}`
  console.log(`[qa-openbao] Starting pinned OpenBao container (${OPENBAO_IMAGE})...`)
  const container = await new GenericContainer(OPENBAO_IMAGE)
    .withCommand(['server', '-dev', `-dev-root-token-id=${rootToken}`, '-dev-listen-address=0.0.0.0:8200'])
    .withExposedPorts(8200)
    .withWaitStrategy(Wait.forHttp('/v1/sys/health', 8200).forStatusCode(200))
    .start()

  const addr = `http://${container.getHost()}:${container.getMappedPort(8200)}`

  try {
    // 1. Setup-only provisioning: enable Transit mount, create non-exportable AES-256-GCM key, ensure KV v2 mount
    const enableTransit = await baoRequest(addr, rootToken, 'POST', '/v1/sys/mounts/transit', { type: 'transit' })
    assert.ok(enableTransit.status === 204 || enableTransit.status === 200, `enable transit failed: ${enableTransit.status}`)

    const createKey = await baoRequest(addr, rootToken, 'POST', `/v1/transit/keys/${TRANSIT_KEY_NAME}`, {
      type: 'aes256-gcm96',
      exportable: false,
      allow_plaintext_backup: false,
    })
    assert.ok(createKey.status === 204 || createKey.status === 200, `create transit key failed: ${createKey.status}`)

    // 2. Create least-privilege runtime policy and mint runtime token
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
      ttl: '10m',
    })
    assert.equal(mintToken.status, 200, `mint runtime token failed: ${mintToken.status}`)
    const runtimeToken = ((mintToken.json?.auth as Record<string, unknown>)?.client_token as string) || ''
    assert.ok(runtimeToken.length > 0, 'runtime token missing')

    // Confirm least-privilege runtime token CANNOT export or create Transit keys
    const forbiddenExport = await baoRequest(addr, runtimeToken, 'GET', `/v1/transit/export/encryption-key/${TRANSIT_KEY_NAME}`)
    assert.equal(forbiddenExport.status, 403, 'runtime token must not be allowed to export transit key')

    // 3. Register OpenBao driver on OSS host with Enterprise DISABLED
    const registerOpenBao = (token: string, namespace = DEPLOYMENT_NAMESPACE) => {
      setKmsDriverRegistrations([
        defineKmsDriverRegistration({
          packageMetadata: openBaoPackageMetadata,
          load: async () => kmsDriver,
          settings: () => ({
            openBaoAddr: addr,
            openBaoToken: token,
            deploymentNamespace: namespace,
            transitMount: 'transit',
            transitKeyName: TRANSIT_KEY_NAME,
            kvMount: 'secret',
            kvPrefix: KV_PREFIX,
          }),
        }),
      ])
    }

    const env = {
      TENANT_DATA_ENCRYPTION: 'true',
      OM_ENABLE_ENTERPRISE_MODULES: 'false',
      OM_KMS_DRIVER: OPENBAO_KMS_DRIVER_ID,
    }
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'false'
    process.env.OM_KMS_DRIVER = OPENBAO_KMS_DRIVER_ID

    registerOpenBao(runtimeToken)
    const prepared = await prepareKmsDriver({ env, enterpriseEnabled: false })
    assert.deepEqual(prepared, { kind: 'driver', id: OPENBAO_KMS_DRIVER_ID, edition: 'oss' })
    await probeKmsDriverReadiness({ env })

    // 4. Encrypt & decrypt tenant + system scopes, verify ONLY Transit ciphertext is stored in OpenBao KV
    const kms = createKmsService()
    const tenantId = crypto.randomUUID()
    const systemScope = 'system:auth:user'

    assert.equal(await kms.getTenantDek(tenantId), null, 'fresh tenant scope must be absent before creation')
    const tenantDek = await kms.createTenantDek(tenantId)
    const systemDek = await kms.createTenantDek(systemScope)
    assert.ok(tenantDek && systemDek, 'DEKs must be provisioned')
    assert.notEqual(tenantDek.key, systemDek.key, 'tenant and system DEKs must be isolated')

    const encryptedEmail = encryptWithAesGcm('qa-user@example.com', tenantDek.key).value
    const encryptedSystem = encryptWithAesGcm('system-secret', systemDek.key).value

    // Inspect raw KV entry using setup root token
    const rawKv = await baoRequest(
      addr,
      rootToken,
      'GET',
      `/v1/secret/data/${KV_PREFIX}/${DEPLOYMENT_NAMESPACE}/${encodeURIComponent(tenantId)}`,
    )
    assert.equal(rawKv.status, 200)
    const stored = ((rawKv.json?.data as Record<string, unknown>)?.data as Record<string, unknown>) || {}
    assert.equal(stored.format, OPENBAO_ENVELOPE_FORMAT)
    assert.match(String(stored.ciphertext), /^vault:v1:/)
    assert.ok(!JSON.stringify(stored).includes(tenantDek.key), 'KV store must NEVER contain plaintext DEK')

    // 5. Restart process and verify identical DEKs decrypt committed ciphertext
    await closeKmsDriver()
    await resetKmsDriverStateForTests()
    registerOpenBao(runtimeToken)
    await prepareKmsDriver({ env, enterpriseEnabled: false })
    const restartedKms = createKmsService()
    const reopenedTenantDek = await restartedKms.getTenantDek(tenantId)
    const reopenedSystemDek = await restartedKms.getTenantDek(systemScope)
    assert.equal(reopenedTenantDek?.key, tenantDek.key)
    assert.equal(reopenedSystemDek?.key, systemDek.key)
    assert.equal(decryptWithAesGcm(encryptedEmail, reopenedTenantDek!.key), 'qa-user@example.com')
    assert.equal(decryptWithAesGcm(encryptedSystem, reopenedSystemDek!.key), 'system-secret')

    // 6. Two-process concurrent CAS convergence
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
    const [winA, winB] = await Promise.all([procA.createTenantDek(raceScope), procB.createTenantDek(raceScope)])
    assert.ok(winA && winB && winA.key === winB.key, 'two-process CAS must converge on identical DEK')

    // 7. Wrong namespace isolation & tampered envelope swap rejected by real OpenBao Transit AAD
    const wrongNs = new OpenBaoKmsClient({
      openBaoAddr: addr,
      openBaoToken: rootToken,
      deploymentNamespace: 'other-deployment',
      transitKeyName: TRANSIT_KEY_NAME,
    })
    assert.equal(await wrongNs.getTenantDek(tenantId), null, 'other deployment namespace must not read tenant slot')

    const victimScope = crypto.randomUUID()
    const forgedContext = buildOpenBaoScopeContext({
      deploymentNamespace: DEPLOYMENT_NAMESPACE,
      transitMount: 'transit',
      transitKeyName: TRANSIT_KEY_NAME,
      logicalKeyId: victimScope,
    })
    // Plant tenantId's ciphertext into victimScope with forged metadata: OpenBao Transit AEAD MUST reject it!
    await baoRequest(
      addr,
      rootToken,
      'POST',
      `/v1/secret/data/${KV_PREFIX}/${DEPLOYMENT_NAMESPACE}/${encodeURIComponent(victimScope)}`,
      {
        data: {
          ...stored,
          logicalKeyId: victimScope,
          contextDigest: forgedContext.digestHex,
        },
      },
    )
    await assert.rejects(
      () => restartedKms.getTenantDek(victimScope),
      { code: 'KMS_UNAVAILABLE' },
      'swapped ciphertext with forged metadata must be rejected by OpenBao Transit AAD',
    )

    // 8. Soft-deleted slot fails closed without provisioning a replacement
    const delRes = await baoRequest(
      addr,
      rootToken,
      'DELETE',
      `/v1/secret/data/${KV_PREFIX}/${DEPLOYMENT_NAMESPACE}/${encodeURIComponent(tenantId)}`,
    )
    assert.ok(delRes.status === 204 || delRes.status === 200)
    restartedKms.invalidateDek?.(tenantId)
    await assert.rejects(() => restartedKms.getTenantDek(tenantId), { code: 'KMS_UNAVAILABLE' })
    await assert.rejects(() => restartedKms.createTenantDek(tenantId), { code: 'KMS_UNAVAILABLE' })

    // 9. Revoked token fails closed
    await baoRequest(addr, rootToken, 'POST', '/v1/auth/token/revoke', { token: runtimeToken })
    restartedKms.invalidateDek?.(systemScope)
    await assert.rejects(() => restartedKms.getTenantDek(systemScope), { code: 'KMS_UNAVAILABLE' })

    console.log('[qa-openbao] ALL 9 LIVE OPENBAO CHECKS PASSED!')
  } finally {
    await resetKmsDriverStateForTests()
    delete process.env.OM_KMS_DRIVER
    await container.stop()
    console.log('[qa-openbao] Container stopped and cleaned up.')
  }
}

main().catch((err) => {
  console.error('[qa-openbao] FAILED:', err)
  process.exit(1)
})
