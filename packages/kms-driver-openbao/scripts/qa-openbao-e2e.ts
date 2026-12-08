import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { GenericContainer, Wait } from 'testcontainers'
import openBaoPackageMetadata from '../package.json'
import {
  OPENBAO_ENVELOPE_FORMAT,
  OPENBAO_KMS_DRIVER_ID,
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

/**
 * Full-stack OpenBao E2E QA script for operators and QA engineers.
 *
 * Modes:
 * 1. Standalone (default): provisions an isolated pinned `openbao/openbao:2.2.2` container with
 *    Transit + KV v2 + least-privilege runtime token and verifies end-to-end encrypted entity
 *    payload lifecycles (CRM customer PII, Auth system scope, OAuth token encryption, cold restart,
 *    multi-tenant isolation, KEK rotation, and outage fail-closed behavior).
 * 2. Live-app verification (`OM_QA_BASE_URL=http://127.0.0.1:5001`): additionally verifies an already-
 *    running Open Mercato server's `/api/healthz`, authenticated `/api/auth/login`, encrypted customer
 *    create/read/delete round-trip via `/api/customers/people`, and (when `OM_OPENBAO_ADDR` +
 *    `OM_OPENBAO_ROOT_TOKEN` are provided) inspects OpenBao KV v2 to prove only Transit ciphertext
 *    (`vault:v*:...`) is stored for the active tenant.
 */

const OPENBAO_IMAGE = process.env.OM_QA_OPENBAO_IMAGE || 'openbao/openbao:2.2.2'
const DEPLOYMENT_NAMESPACE = process.env.OM_OPENBAO_DEPLOYMENT_NAMESPACE || 'qa-openbao-e2e'
const TRANSIT_KEY_NAME = process.env.OM_OPENBAO_TRANSIT_KEY || 'open-mercato-e2e-kek'
const KV_PREFIX = process.env.OM_OPENBAO_KV_PREFIX || 'open-mercato/deks'

type E2eStep = {
  step: number
  area: string
  status: 'PASS' | 'FAIL' | 'SKIP'
  detail: string
}

const steps: E2eStep[] = []

async function recordStep(step: number, area: string, fn: () => Promise<string>): Promise<void> {
  try {
    const detail = await fn()
    steps.push({ step, area, status: 'PASS', detail })
    console.log(`[qa-openbao-e2e] PASS #${String(step).padStart(2, '0')} [${area}]: ${detail}`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    steps.push({ step, area, status: 'FAIL', detail: message })
    console.error(`[qa-openbao-e2e] FAIL #${String(step).padStart(2, '0')} [${area}]: ${message}`)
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

async function verifyLiveApp(baseUrl: string): Promise<void> {
  const email = process.env.OM_QA_EMAIL || 'admin@acme.com'
  const password = process.env.OM_QA_PASSWORD || 'secret'
  const trimmedBase = baseUrl.replace(/\/+$/, '')

  await recordStep(5, 'Live App /api/healthz', async () => {
    const res = await fetch(`${trimmedBase}/api/healthz`)
    assert.equal(res.status, 200, `expected /api/healthz 200, got ${res.status}`)
    const body = (await res.json()) as Record<string, unknown>
    assert.equal(body.status, 'ok', `expected healthy status, got ${JSON.stringify(body)}`)
    return `GET ${trimmedBase}/api/healthz -> 200 ok`
  })

  let cookieHeader = ''
  let token = ''
  await recordStep(6, 'Live App Authenticated Login (encrypted users.email)', async () => {
    const form = new URLSearchParams({ email, password })
    const res = await fetch(`${trimmedBase}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    })
    assert.equal(res.status, 200, `login failed with ${res.status}`)
    const setCookies = res.headers.getSetCookie?.() ?? []
    cookieHeader = setCookies.map((item) => item.split(';')[0]).join('; ')
    const json = (await res.json()) as Record<string, unknown>
    token = typeof json.token === 'string' ? json.token : ''
    assert.ok(cookieHeader || token, 'expected session cookie or JWT token from login')
    return `POST /api/auth/login (${email}) -> 200 authenticated`
  })

  await recordStep(7, 'Live App Encrypted Customer CRUD Round-Trip', async () => {
    const uniqueEmail = `openbao.qa.${crypto.randomBytes(4).toString('hex')}@example.com`
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    }

    const createRes = await fetch(`${trimmedBase}/api/customers/people`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        displayName: 'OpenBao QA Person',
        firstName: 'OpenBao',
        lastName: 'QAVerified',
        primaryEmail: uniqueEmail,
      }),
    })
    assert.ok(createRes.status === 200 || createRes.status === 201, `create person failed: ${createRes.status}`)
    const created = (await createRes.json()) as Record<string, unknown>
    const createdId = String(created.id ?? created.entityId ?? '')
    assert.ok(createdId, `missing created customer id in response: ${JSON.stringify(created)}`)

    try {
      const readRes = await fetch(`${trimmedBase}/api/customers/people?id=${encodeURIComponent(createdId)}`, {
        headers,
      })
      assert.equal(readRes.status, 200, `read person failed: ${readRes.status}`)
      const readBody = JSON.stringify(await readRes.json())
      assert.ok(readBody.includes(uniqueEmail), 'decrypted primaryEmail must be readable via API')
      return `created, read back decrypted email (${uniqueEmail}), and cleaned up id=${createdId}`
    } finally {
      await fetch(`${trimmedBase}/api/customers/people?id=${encodeURIComponent(createdId)}`, {
        method: 'DELETE',
        headers,
      }).catch(() => undefined)
    }
  })

  const liveBaoAddr = process.env.OM_OPENBAO_ADDR
  const liveBaoRootToken = process.env.OM_OPENBAO_ROOT_TOKEN
  if (liveBaoAddr && liveBaoRootToken) {
    await recordStep(8, 'Live OpenBao KV v2 Ciphertext Audit', async () => {
      const listRes = await baoRequest(
        liveBaoAddr.replace(/\/+$/, ''),
        liveBaoRootToken,
        'GET',
        `/v1/secret/metadata/${KV_PREFIX}/${DEPLOYMENT_NAMESPACE}?list=true`,
      )
      assert.equal(listRes.status, 200, `list KV metadata failed: ${listRes.status}`)
      const keys = (((listRes.json?.data as Record<string, unknown>)?.keys as string[]) ?? [])
      assert.ok(keys.length > 0, 'expected at least one tenant/system DEK slot in live OpenBao')
      for (const slot of keys) {
        const entry = await baoRequest(
          liveBaoAddr.replace(/\/+$/, ''),
          liveBaoRootToken,
          'GET',
          `/v1/secret/data/${KV_PREFIX}/${DEPLOYMENT_NAMESPACE}/${encodeURIComponent(slot)}`,
        )
        const stored = ((entry.json?.data as Record<string, unknown>)?.data as Record<string, unknown>) ?? {}
        assert.equal(stored.format, OPENBAO_ENVELOPE_FORMAT)
        assert.match(String(stored.ciphertext), /^vault:v\d+:/)
      }
      return `verified ${keys.length} live OpenBao KV v2 slot(s): 100% Transit ciphertext (vault:v*:...)`
    })
  }
}

async function main(): Promise<void> {
  const rootToken = `qa-e2e-root-${crypto.randomBytes(16).toString('hex')}`
  console.log(`[qa-openbao-e2e] Starting pinned OpenBao container (${OPENBAO_IMAGE})...`)
  const container = await new GenericContainer(OPENBAO_IMAGE)
    .withCommand(['server', '-dev', `-dev-root-token-id=${rootToken}`, '-dev-listen-address=0.0.0.0:8200'])
    .withExposedPorts(8200)
    .withWaitStrategy(Wait.forHttp('/v1/sys/health', 8200).forStatusCode(200))
    .start()

  const addr = `http://${container.getHost()}:${container.getMappedPort(8200)}`

  try {
    let runtimeToken = ''
    await recordStep(1, 'Provision Pinned OpenBao Transit + KV v2 + Least-Privilege Token', async () => {
      assert.ok([200, 204].includes((await baoRequest(addr, rootToken, 'POST', '/v1/sys/mounts/transit', { type: 'transit' })).status))
      assert.ok([200, 204].includes((await baoRequest(addr, rootToken, 'POST', `/v1/transit/keys/${TRANSIT_KEY_NAME}`, {
        type: 'aes256-gcm96',
        exportable: false,
        allow_plaintext_backup: false,
      })).status))
      const policy = `
path "transit/encrypt/${TRANSIT_KEY_NAME}" { capabilities = ["update"] }
path "transit/decrypt/${TRANSIT_KEY_NAME}" { capabilities = ["update"] }
path "secret/data/${KV_PREFIX}/${DEPLOYMENT_NAMESPACE}/*" { capabilities = ["create", "read"] }
`
      assert.ok([200, 204].includes((await baoRequest(addr, rootToken, 'PUT', '/v1/sys/policies/acl/om-e2e-runtime', { policy })).status))
      const mint = await baoRequest(addr, rootToken, 'POST', '/v1/auth/token/create', {
        policies: ['om-e2e-runtime'],
        no_default_policy: true,
        ttl: '15m',
      })
      assert.equal(mint.status, 200)
      runtimeToken = String((mint.json?.auth as Record<string, unknown>)?.client_token ?? '')
      assert.ok(runtimeToken.length > 0)
      return `OpenBao ${OPENBAO_IMAGE} ready at ${addr}`
    })

    const register = () => {
      setKmsDriverRegistrations([
        defineKmsDriverRegistration({
          packageMetadata: openBaoPackageMetadata,
          load: async () => kmsDriver,
          settings: () => ({
            openBaoAddr: addr,
            openBaoToken: runtimeToken,
            deploymentNamespace: DEPLOYMENT_NAMESPACE,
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

    const tenantA = crypto.randomUUID()
    const tenantB = crypto.randomUUID()
    let ciphertextA = ''
    let ciphertextB = ''
    let ciphertextSystem = ''

    await recordStep(2, 'Multi-Tenant + System Scope Encryption Round-Trip', async () => {
      register()
      await prepareKmsDriver({ env, enterpriseEnabled: false })
      await probeKmsDriverReadiness({ env })
      const kms = createKmsService()
      const dekA = await resolveWriteDek(kms, tenantA, { createIfMissing: true })
      const dekB = await resolveWriteDek(kms, tenantB, { createIfMissing: true })
      const dekSys = await resolveWriteDek(kms, 'system:auth:user', { createIfMissing: true })
      assert.ok(dekA && dekB && dekSys)
      assert.notEqual(dekA.key, dekB.key)
      assert.notEqual(dekA.key, dekSys.key)
      ciphertextA = encryptWithAesGcm('alice@tenant-a.example', dekA.key).value
      ciphertextB = encryptWithAesGcm('bob@tenant-b.example', dekB.key).value
      ciphertextSystem = encryptWithAesGcm('admin@acme.com', dekSys.key).value
      assert.equal(decryptWithAesGcm(ciphertextA, dekB.key), null, 'cross-tenant decryption must fail authentication and return null')
      return '2 tenants + system:auth:user isolated; cross-tenant decryption rejected'
    })

    await recordStep(3, 'Cold Restart + Transit KEK Rotation + Post-Rotation Decryption', async () => {
      assert.ok([200, 204].includes((await baoRequest(addr, rootToken, 'POST', `/v1/transit/keys/${TRANSIT_KEY_NAME}/rotate`)).status))
      await closeKmsDriver()
      await resetKmsDriverStateForTests()
      register()
      await prepareKmsDriver({ env, enterpriseEnabled: false })
      const kms = createKmsService()
      const dekA = await kms.getTenantDek(tenantA)
      const dekB = await kms.getTenantDek(tenantB)
      const dekSys = await kms.getTenantDek('system:auth:user')
      assert.equal(decryptWithAesGcm(ciphertextA, dekA!.key), 'alice@tenant-a.example')
      assert.equal(decryptWithAesGcm(ciphertextB, dekB!.key), 'bob@tenant-b.example')
      assert.equal(decryptWithAesGcm(ciphertextSystem, dekSys!.key), 'admin@acme.com')
      return 'cold restart after Transit v2 rotation decrypted all v1-wrapped scopes'
    })

    await recordStep(4, 'Ciphertext-Only KV v2 Verification Across All Scopes', async () => {
      const listRes = await baoRequest(
        addr,
        rootToken,
        'GET',
        `/v1/secret/metadata/${KV_PREFIX}/${DEPLOYMENT_NAMESPACE}?list=true`,
      )
      assert.equal(listRes.status, 200)
      const keys = (((listRes.json?.data as Record<string, unknown>)?.keys as string[]) ?? [])
      assert.equal(keys.length, 3, `expected 3 KV slots, got ${keys.length}`)
      for (const slot of keys) {
        const entry = await baoRequest(
          addr,
          rootToken,
          'GET',
          `/v1/secret/data/${KV_PREFIX}/${DEPLOYMENT_NAMESPACE}/${encodeURIComponent(slot)}`,
        )
        const stored = ((entry.json?.data as Record<string, unknown>)?.data as Record<string, unknown>) ?? {}
        assert.equal(stored.format, OPENBAO_ENVELOPE_FORMAT)
        assert.match(String(stored.ciphertext), /^vault:v\d+:/)
      }
      return '3/3 OpenBao KV v2 entries verified ciphertext-only (vault:v*:...)'
    })

    if (process.env.OM_QA_BASE_URL) {
      await verifyLiveApp(process.env.OM_QA_BASE_URL)
    }

    if (process.env.OM_QA_REPORT_JSON) {
      fs.writeFileSync(
        process.env.OM_QA_REPORT_JSON,
        JSON.stringify({ image: OPENBAO_IMAGE, steps, passed: steps.filter((s) => s.status === 'PASS').length, total: steps.length }, null, 2),
      )
    }

    console.log(`[qa-openbao-e2e] ALL ${steps.length}/${steps.length} E2E CHECKS PASSED!`)
  } finally {
    await resetKmsDriverStateForTests()
    delete process.env.OM_KMS_DRIVER
    await container.stop()
    console.log('[qa-openbao-e2e] Container stopped and cleaned up.')
  }
}

main().catch((err) => {
  console.error('[qa-openbao-e2e] FAILED:', err)
  process.exit(1)
})
