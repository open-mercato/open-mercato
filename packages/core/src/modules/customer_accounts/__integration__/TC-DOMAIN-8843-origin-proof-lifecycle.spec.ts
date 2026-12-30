import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import https from 'node:https'
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  isolatedAppInstanceUnavailableReason,
  startIsolatedAppInstance,
  type IsolatedAppInstance,
} from '@open-mercato/core/helpers/integration/appInstance'
import {
  createDomainCheckNonce,
  DOMAIN_CHECK_NONCE_HEADER,
  verifyDomainOriginProof,
} from '@open-mercato/core/modules/customer_accounts/lib/domainOriginProof'

/**
 * TC-DOMAIN-8843: Domain origin-proof lifecycle through settings UI and guarded APIs (#8843).
 *
 * Validates the merged PR #13583 origin-proof contract alongside tenant/org/feature
 * authorization boundaries, live /api/customer_accounts/domain-check & domain-resolve
 * behavior through a controlled local HTTPS proxy fixture, health-check refusal without
 * valid origin proof, and settings UI EN/PL + narrow-viewport + loading/empty/error/lifecycle states.
 */

const MAPPINGS_PATH = '/api/customer_accounts/admin/domain-mappings'
const DOMAIN_CHECK_PATH = '/api/customer_accounts/domain-check'
const DOMAIN_RESOLVE_PATH = '/api/customer_accounts/domain-resolve'
const DOMAIN_SETTINGS_URL = '/backend/customer_accounts/settings/domain'
const DOMAIN_MANAGE_FEATURE = 'customer_accounts.domain.manage'
const VIEW_ONLY_FEATURE = 'customer_accounts.view'

type DomainMappingResponseRow = {
  id: string
  hostname: string
  organizationId: string
  tenantId: string
  status: 'pending' | 'verified' | 'active' | 'dns_failed' | 'tls_failed'
  tlsRetryCount: number
  tlsFailureReason: string | null
  dnsFailureReason: string | null
  ownershipRecord?: { name: string; value: string } | null
  verificationExpiresAt?: string | null
  updatedAt: string | null
}

type ProxyResponseMode = 'forward-valid' | 'spoof-200-origin-only' | 'spoof-302-no-proof' | 'spoof-invalid-proof'

type ControlledHttpsProxy = {
  port: number
  caPem: string
  setMode: (mode: ProxyResponseMode) => void
  receivedRequests: Array<{ url: string | undefined; headers: IncomingHttpHeaders }>
  close: () => Promise<void>
}

async function startControlledHttpsProxy(options: {
  hostname: string
  upstreamBaseUrl: string
  domainCheckSecret: string
}): Promise<ControlledHttpsProxy> {
  const workDir = mkdtempSync(join(tmpdir(), 'om-tc8843-tls-'))
  let server: ReturnType<typeof https.createServer> | null = null
  const sockets = new Set<Socket>()

  try {
    const runOpenSsl = (args: string[]) => {
      execFileSync('openssl', args, { cwd: workDir, stdio: 'ignore' })
    }

    writeFileSync(
      join(workDir, 'ext.cnf'),
      [
        '[ca]',
        'basicConstraints = critical, CA:TRUE',
        'keyUsage = critical, keyCertSign, cRLSign',
        '[leaf]',
        'basicConstraints = critical, CA:FALSE',
        'keyUsage = critical, digitalSignature, keyEncipherment',
        'extendedKeyUsage = serverAuth',
        `subjectAltName = DNS:${options.hostname},IP:127.0.0.1`,
        '',
      ].join('\n'),
    )

    runOpenSsl(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.csr', '-subj', '/O=OpenMercatoQA/CN=TC8843CA'])
    runOpenSsl(['x509', '-req', '-in', 'ca.csr', '-signkey', 'ca.key', '-set_serial', '2001', '-days', '7', '-extfile', 'ext.cnf', '-extensions', 'ca', '-sha256', '-out', 'ca.pem'])
    runOpenSsl(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', `/O=OpenMercatoQA/CN=${options.hostname}`])
    runOpenSsl(['x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-set_serial', '2002', '-days', '7', '-extfile', 'ext.cnf', '-extensions', 'leaf', '-sha256', '-out', 'leaf.pem'])

    const caPem = readFileSync(join(workDir, 'ca.pem'), 'utf8')
    const certPem = readFileSync(join(workDir, 'leaf.pem'), 'utf8')
    const keyPem = readFileSync(join(workDir, 'leaf.key'), 'utf8')

    let mode: ProxyResponseMode = 'forward-valid'
    const receivedRequests: Array<{ url: string | undefined; headers: IncomingHttpHeaders }> = []

    server = https.createServer(
      { key: keyPem, cert: certPem },
      (req: IncomingMessage, res: ServerResponse) => {
        receivedRequests.push({ url: req.url, headers: { ...req.headers } })
        void (async () => {
          if (mode === 'spoof-200-origin-only') {
            res.writeHead(200, { 'content-type': 'application/json', 'x-open-mercato-origin': '1' })
            res.end(JSON.stringify({ ok: true }))
            return
          }
          if (mode === 'spoof-302-no-proof') {
            res.writeHead(302, { location: `https://${options.hostname}/login`, 'x-open-mercato-origin': '1' })
            res.end()
            return
          }
          if (mode === 'spoof-invalid-proof') {
            res.writeHead(200, {
              'content-type': 'application/json',
              'x-open-mercato-origin': '1',
              'x-open-mercato-origin-proof': 'deadbeef'.repeat(8),
            })
            res.end(JSON.stringify({ ok: true }))
            return
          }

          // Simulate Traefik edge injecting X-Domain-Check-Secret and X-Forwarded-Host.
          const nonceHeader = req.headers[DOMAIN_CHECK_NONCE_HEADER]
          const upstreamHeaders: Record<string, string> = {
            'x-domain-check-secret': options.domainCheckSecret,
            'x-forwarded-host': typeof req.headers.host === 'string' ? req.headers.host : options.hostname,
          }
          if (typeof nonceHeader === 'string') {
            upstreamHeaders[DOMAIN_CHECK_NONCE_HEADER] = nonceHeader
          }
          const upstreamRes = await fetch(`${options.upstreamBaseUrl}${req.url ?? DOMAIN_CHECK_PATH}`, {
            method: 'GET',
            headers: upstreamHeaders,
          })
          const forwardHeaders: Record<string, string> = {}
          upstreamRes.headers.forEach((value, key) => {
            if (key.toLowerCase() !== 'transfer-encoding' && key.toLowerCase() !== 'content-encoding') {
              forwardHeaders[key] = value
            }
          })
          const body = await upstreamRes.text()
          res.writeHead(upstreamRes.status, forwardHeaders)
          res.end(body)
        })().catch(() => {
          if (!res.headersSent) {
            res.writeHead(502, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: false }))
          }
        })
      },
    )

    server.on('connection', (socket: Socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
    })

    const boundServer = server
    await new Promise<void>((resolve, reject) => {
      boundServer.once('error', reject)
      boundServer.listen(0, '127.0.0.1', () => {
        boundServer.off('error', reject)
        resolve()
      })
    })
    const address = boundServer.address()
    if (!address || typeof address === 'string') {
      throw new Error('[internal] Failed to bind controlled local HTTPS proxy')
    }

    return {
      port: address.port,
      caPem,
      setMode: (nextMode: ProxyResponseMode) => {
        mode = nextMode
      },
      receivedRequests,
      close: async () => {
        for (const socket of sockets) socket.destroy()
        sockets.clear()
        await new Promise<void>((resolve) => boundServer.close(() => resolve()))
        rmSync(workDir, { recursive: true, force: true })
      },
    }
  } catch (error) {
    for (const socket of sockets) socket.destroy()
    sockets.clear()
    if (server?.listening) {
      await new Promise<void>((resolve) => server?.close(() => resolve()))
    }
    rmSync(workDir, { recursive: true, force: true })
    throw error
  }
}

async function httpsGetOverTls(options: {
  port: number
  servername: string
  caPem: string
  path: string
  headers: Record<string, string>
}): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port: options.port,
        servername: options.servername,
        ca: [options.caPem],
        rejectUnauthorized: true,
        agent: false,
        method: 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', reject)
    req.end()
  })
}

async function hardDeleteDomainMappings(ids: string[]): Promise<void> {
  const validIds = ids.filter((value) => value.length > 0)
  if (validIds.length === 0) return
  await withClient(async (client) => {
    await client.query('delete from domain_mappings where id = any($1::uuid[])', [validIds])
  }).catch(() => undefined)
}

test.describe('TC-DOMAIN-8843: domain origin-proof lifecycle through UI and guarded APIs', () => {
  test('enforces tenant, organization, and missing-feature boundaries on guarded domain APIs and settings UI', async ({ page, request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId: tenantAId } = getTokenContext(adminToken)
    const stamp = randomUUID().replaceAll('-', '').slice(0, 12)
    const password = `QaDomain!${stamp}`

    let orgA1Id: string | null = null
    let orgA2Id: string | null = null
    let roleA1OnlyId: string | null = null
    let roleMultiOrgId: string | null = null
    let roleNoFeatureId: string | null = null
    let userA1OnlyId: string | null = null
    let userMultiOrgId: string | null = null
    let userNoFeatureId: string | null = null

    let tenantBId: string | null = null
    let orgBId: string | null = null
    let roleBId: string | null = null
    let userBId: string | null = null

    const createdMappingIds: string[] = []

    try {
      // Isolated Tenant A organizations & scoped roles/actors.
      orgA1Id = await createOrganizationFixture(request, superadminToken, {
        name: `Domain Scope A1 ${stamp}`,
        tenantId: tenantAId,
      })
      orgA2Id = await createOrganizationFixture(request, superadminToken, {
        name: `Domain Scope A2 ${stamp}`,
        tenantId: tenantAId,
      })

      roleA1OnlyId = await createRoleFixture(request, superadminToken, {
        name: `qa-domain-a1-${stamp}`,
        tenantId: tenantAId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: roleA1OnlyId,
        features: [DOMAIN_MANAGE_FEATURE],
        organizations: [orgA1Id],
      })

      roleMultiOrgId = await createRoleFixture(request, superadminToken, {
        name: `qa-domain-multi-${stamp}`,
        tenantId: tenantAId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: roleMultiOrgId,
        features: [DOMAIN_MANAGE_FEATURE],
        organizations: [orgA1Id, orgA2Id],
      })

      roleNoFeatureId = await createRoleFixture(request, superadminToken, {
        name: `qa-domain-view-only-${stamp}`,
        tenantId: tenantAId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: roleNoFeatureId,
        features: [VIEW_ONLY_FEATURE],
        organizations: [orgA1Id],
      })

      const emailA1Only = `qa-domain-a1-${stamp}@acme.com`
      const emailMultiOrg = `qa-domain-multi-${stamp}@acme.com`
      const emailNoFeature = `qa-domain-nofeat-${stamp}@acme.com`

      userA1OnlyId = await createUserFixture(request, superadminToken, {
        email: emailA1Only,
        password,
        organizationId: orgA1Id,
        roles: [roleA1OnlyId],
        name: `Domain A1 ${stamp}`,
      })
      userMultiOrgId = await createUserFixture(request, superadminToken, {
        email: emailMultiOrg,
        password,
        organizationId: orgA1Id,
        roles: [roleMultiOrgId],
        name: `Domain Multi ${stamp}`,
      })
      userNoFeatureId = await createUserFixture(request, superadminToken, {
        email: emailNoFeature,
        password,
        organizationId: orgA1Id,
        roles: [roleNoFeatureId],
        name: `Domain ViewOnly ${stamp}`,
      })

      // Isolated foreign Tenant B + Org B + Role B + Actor B.
      const tenantBRes = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadminToken,
        data: { name: `Domain Tenant B ${stamp}` },
      })
      expect(tenantBRes.status(), 'POST /api/directory/tenants should return 201').toBe(201)
      tenantBId = expectId((await readJsonSafe<{ id?: string }>(tenantBRes))?.id, 'Tenant B id')
      expect(tenantBId).not.toBe(tenantAId)

      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `Domain Scope B ${stamp}`,
        tenantId: tenantBId,
      })
      roleBId = await createRoleFixture(request, superadminToken, {
        name: `qa-domain-tenant-b-${stamp}`,
        tenantId: tenantBId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: roleBId,
        features: [DOMAIN_MANAGE_FEATURE],
        organizations: [orgBId],
      })
      const emailB = `qa-domain-b-${stamp}@tenantb.example.test`
      userBId = await createUserFixture(request, superadminToken, {
        email: emailB,
        password,
        organizationId: orgBId,
        roles: [roleBId],
        name: `Domain Tenant B ${stamp}`,
      })

      const tokenA1 = await getAuthToken(request, emailA1Only, password)
      const tokenMulti = await getAuthToken(request, emailMultiOrg, password)
      const tokenNoFeature = await getAuthToken(request, emailNoFeature, password)
      const tokenB = await getAuthToken(request, emailB, password)

      // 1. Register isolated mappings in Org A1, Org A2, and foreign Tenant B Org B.
      const hostA1 = `a1-${stamp}.example.invalid`
      const hostA2 = `a2-${stamp}.example.invalid`
      const hostB = `b-${stamp}.example.invalid`

      const createA1 = await apiRequest(request, 'POST', MAPPINGS_PATH, {
        token: tokenA1,
        data: { hostname: hostA1, organizationId: orgA1Id },
      })
      expect(createA1.status()).toBe(201)
      const rowA1 = (await readJsonSafe<{ domainMapping: DomainMappingResponseRow }>(createA1))?.domainMapping
      const idA1 = expectId(rowA1?.id, 'mapping A1 id')
      createdMappingIds.push(idA1)
      expect(rowA1?.ownershipRecord).toEqual({
        name: `_om-verify.${hostA1}`,
        value: `open-mercato-verification=${idA1}`,
      })

      const createA2 = await apiRequest(request, 'POST', MAPPINGS_PATH, {
        token: tokenMulti,
        data: { hostname: hostA2, organizationId: orgA2Id },
      })
      expect(createA2.status()).toBe(201)
      const idA2 = expectId(
        (await readJsonSafe<{ domainMapping?: { id?: string } }>(createA2))?.domainMapping?.id,
        'mapping A2 id',
      )
      createdMappingIds.push(idA2)

      const createB = await apiRequest(request, 'POST', MAPPINGS_PATH, {
        token: tokenB,
        data: { hostname: hostB, organizationId: orgBId },
      })
      expect(createB.status()).toBe(201)
      const idB = expectId(
        (await readJsonSafe<{ domainMapping?: { id?: string } }>(createB))?.domainMapping?.id,
        'mapping B id',
      )
      createdMappingIds.push(idB)

      // 2. Same-tenant org boundary: the A1-only actor cannot access A2.
      const listA1 = await apiRequest(request, 'GET', MAPPINGS_PATH, { token: tokenA1 })
      expect(listA1.status()).toBe(200)
      const listA1Body = await readJsonSafe<{ domainMappings: DomainMappingResponseRow[] }>(listA1)
      expect(listA1Body?.domainMappings.map((row) => row.id)).toEqual([idA1])

      expect((await apiRequest(request, 'GET', `${MAPPINGS_PATH}?organizationId=${orgA2Id}`, { token: tokenA1 })).status()).toBe(403)
      expect((await apiRequest(request, 'POST', MAPPINGS_PATH, {
        token: tokenA1,
        data: { hostname: `blocked-a2-${stamp}.example.invalid`, organizationId: orgA2Id },
      })).status()).toBe(403)
      expect((await apiRequest(request, 'POST', `${MAPPINGS_PATH}/${idA2}/verify`, { token: tokenA1 })).status()).toBe(403)
      expect((await apiRequest(request, 'POST', `${MAPPINGS_PATH}/${idA2}/health-check`, { token: tokenA1 })).status()).toBe(403)
      // DELETE hides mappings outside the allowed organizations just like a missing ID.
      expect((await apiRequest(request, 'DELETE', `${MAPPINGS_PATH}?id=${idA2}`, { token: tokenA1 })).status()).toBe(404)
      const afterDeniedDelete = await apiRequest(request, 'GET', `${MAPPINGS_PATH}?organizationId=${orgA2Id}`, { token: tokenMulti })
      expect(afterDeniedDelete.status()).toBe(200)
      const preservedA2 = (await readJsonSafe<{ domainMappings: DomainMappingResponseRow[] }>(afterDeniedDelete))?.domainMappings
      expect(preservedA2).toContainEqual(expect.objectContaining({ id: idA2, hostname: hostA2, status: 'pending' }))

      // 3. Missing-feature refusal on all guarded APIs + settings UI route.
      expect((await apiRequest(request, 'GET', MAPPINGS_PATH, { token: tokenNoFeature })).status()).toBe(403)
      expect((await apiRequest(request, 'GET', `${MAPPINGS_PATH}?organizationId=${orgA1Id}`, { token: tokenNoFeature })).status()).toBe(403)
      expect((await apiRequest(request, 'POST', MAPPINGS_PATH, {
        token: tokenNoFeature,
        data: { hostname: `blocked-nofeat-${stamp}.example.invalid`, organizationId: orgA1Id },
      })).status()).toBe(403)
      expect((await apiRequest(request, 'POST', `${MAPPINGS_PATH}/${idA1}/verify`, { token: tokenNoFeature })).status()).toBe(403)
      expect((await apiRequest(request, 'POST', `${MAPPINGS_PATH}/${idA1}/health-check`, { token: tokenNoFeature })).status()).toBe(403)
      expect((await apiRequest(request, 'DELETE', `${MAPPINGS_PATH}?id=${idA1}`, { token: tokenNoFeature })).status()).toBe(403)

      await setAuthSessionCookies(page, tokenNoFeature, { locale: 'en' })
      await page.goto(`${DOMAIN_SETTINGS_URL}?org=${orgA1Id}`)
      await expect(page.getByText(hostA1, { exact: true })).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Register Domain', exact: true })).toHaveCount(0)

      // 4. Foreign-tenant isolation: Tenant B actor cannot view, mutate, or claim Tenant A's mappings.
      const listB = await apiRequest(request, 'GET', MAPPINGS_PATH, { token: tokenB })
      expect(listB.status()).toBe(200)
      const listBBody = await readJsonSafe<{ domainMappings: DomainMappingResponseRow[] }>(listB)
      expect(listBBody?.domainMappings.map((row) => row.id)).toEqual([idB])

      expect((await apiRequest(request, 'GET', `${MAPPINGS_PATH}?organizationId=${orgA1Id}`, { token: tokenB })).status()).toBe(403)
      const crossTenantCreate = await apiRequest(request, 'POST', MAPPINGS_PATH, {
        token: tokenB,
        data: { hostname: `cross-tenant-${stamp}.example.invalid`, organizationId: orgA1Id },
      })
      expect([400, 403]).toContain(crossTenantCreate.status())
      expect((await apiRequest(request, 'POST', `${MAPPINGS_PATH}/${idA1}/verify`, { token: tokenB })).status()).toBe(404)
      expect((await apiRequest(request, 'POST', `${MAPPINGS_PATH}/${idA1}/health-check`, { token: tokenB })).status()).toBe(404)
      expect((await apiRequest(request, 'DELETE', `${MAPPINGS_PATH}?id=${idA1}`, { token: tokenB })).status()).toBe(404)

      // Cross-tenant duplicate hostname claim returns 409 without exposing Tenant A ownership.
      const duplicateHostByB = await apiRequest(request, 'POST', MAPPINGS_PATH, {
        token: tokenB,
        data: { hostname: hostA1, organizationId: orgBId },
      })
      expect(duplicateHostByB.status()).toBe(409)

      // Confirm Tenant A mapping A1 is completely untouched.
      const afterAttacksA1 = await apiRequest(request, 'GET', `${MAPPINGS_PATH}?organizationId=${orgA1Id}`, { token: tokenA1 })
      expect(afterAttacksA1.status()).toBe(200)
      const preservedA1 = (await readJsonSafe<{ domainMappings: DomainMappingResponseRow[] }>(afterAttacksA1))?.domainMappings
      expect(preservedA1).toHaveLength(1)
      expect(preservedA1?.[0]).toMatchObject({ id: idA1, hostname: hostA1, status: 'pending' })

      // 5. Shared instance fail-closed check on GET /api/customer_accounts/domain-check when secret is unset.
      if (!process.env.DOMAIN_CHECK_SECRET) {
        const sharedBaseUrl = process.env.BASE_URL?.trim() || 'http://localhost:3000'
        const failClosed = await request.get(`${sharedBaseUrl}${DOMAIN_CHECK_PATH}?host=${encodeURIComponent(hostA1)}`, {
          headers: { [DOMAIN_CHECK_NONCE_HEADER]: createDomainCheckNonce() },
        })
        expect(failClosed.status()).toBe(503)
        expect(failClosed.headers()['x-open-mercato-origin']).toBe('1')
        expect(failClosed.headers()['x-open-mercato-origin-proof']).toBeUndefined()
      }
    } finally {
      await hardDeleteDomainMappings(createdMappingIds)
      await deleteUserIfExists(request, superadminToken, userBId)
      await deleteRoleIfExists(request, superadminToken, roleBId)
      await deleteOrganizationIfExists(request, superadminToken, orgBId)
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', tenantBId)
      await deleteUserIfExists(request, superadminToken, userNoFeatureId)
      await deleteUserIfExists(request, superadminToken, userMultiOrgId)
      await deleteUserIfExists(request, superadminToken, userA1OnlyId)
      await deleteRoleIfExists(request, superadminToken, roleNoFeatureId)
      await deleteRoleIfExists(request, superadminToken, roleMultiOrgId)
      await deleteRoleIfExists(request, superadminToken, roleA1OnlyId)
      await deleteOrganizationIfExists(request, superadminToken, orgA2Id)
      await deleteOrganizationIfExists(request, superadminToken, orgA1Id)
    }
  })

  test('exercises EN domain settings UI across loading, empty, error recovery, pending, dns_failed, tls_failed, active, and org switcher', async ({ page, request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)
    const stamp = randomUUID().replaceAll('-', '').slice(0, 12)
    const password = `QaDomainEn!${stamp}`

    let orgPrimaryId: string | null = null
    let orgSecondaryId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    const createdMappingIds: string[] = []

    try {
      orgPrimaryId = await createOrganizationFixture(request, superadminToken, {
        name: `Domain UI Primary ${stamp}`,
        tenantId,
      })
      orgSecondaryId = await createOrganizationFixture(request, superadminToken, {
        name: `Domain UI Secondary ${stamp}`,
        tenantId,
      })
      roleId = await createRoleFixture(request, superadminToken, {
        name: `qa-domain-ui-en-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: [DOMAIN_MANAGE_FEATURE],
        organizations: [orgPrimaryId, orgSecondaryId],
      })
      const email = `qa-domain-ui-en-${stamp}@acme.com`
      userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: orgPrimaryId,
        roles: [roleId],
        name: `Domain UI EN ${stamp}`,
      })
      const actorToken = await getAuthToken(request, email, password)
      await setAuthSessionCookies(page, actorToken, { locale: 'en' })

      // 1. Loading state captured deterministically via delayed GET interception.
      let releaseInitialGet: () => void = () => undefined
      const initialGetGate = new Promise<void>((resolve) => {
        releaseInitialGet = resolve
      })
      let interceptedOnce = false
      await page.route(`**${MAPPINGS_PATH}*`, async (route) => {
        if (!interceptedOnce && route.request().method() === 'GET') {
          interceptedOnce = true
          await initialGetGate
        }
        await route.continue()
      })

      const navigation = page.goto(`${DOMAIN_SETTINGS_URL}?org=${orgPrimaryId}`)
      await expect(page.getByText('Loading domain configuration…', { exact: true })).toBeVisible()
      releaseInitialGet()
      await navigation
      await page.unroute(`**${MAPPINGS_PATH}*`)

      // 2. Empty state.
      await expect(page.getByText('No custom domain yet', { exact: true })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Register Domain', exact: true })).toBeVisible()

      // 3. Error state and recovery via retry action.
      let failOnce = true
      await page.route(`**${MAPPINGS_PATH}*`, async (route) => {
        if (failOnce && route.request().method() === 'GET') {
          failOnce = false
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ ok: false, error: 'Injected failure' }),
          })
          return
        }
        await route.continue()
      })
      await page.reload()
      await expect(page.getByText('Could not load custom-domain configuration', { exact: true })).toBeVisible()
      await page.unroute(`**${MAPPINGS_PATH}*`)
      await page.getByRole('button', { name: 'Check Now', exact: true }).click()
      await expect(page.getByText('No custom domain yet', { exact: true })).toBeVisible()

      // 4. Register via UI dialog -> pending -> Check Now -> dns_failed.
      const hostname = `ui-en-${stamp}.example.invalid`
      await page.getByRole('button', { name: 'Register Domain', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'Register custom domain' })
      await expect(dialog).toBeVisible()
      await dialog.getByLabel('Domain', { exact: true }).fill(hostname)
      const createWait = page.waitForResponse(
        (response) => response.request().method() === 'POST' && response.url().endsWith(MAPPINGS_PATH),
      )
      await dialog.getByRole('button', { name: 'Register', exact: true }).click()
      const createRes = await createWait
      expect(createRes.status()).toBe(201)
      const createdBody = await createRes.json() as { domainMapping: DomainMappingResponseRow }
      const mappingId = createdBody.domainMapping.id
      createdMappingIds.push(mappingId)

      await expect(page.getByRole('heading', { name: hostname, exact: true })).toBeVisible()
      await expect(page.getByText('Checking DNS...', { exact: true })).toBeVisible()
      await expect(page.getByText(`_om-verify.${hostname}`, { exact: true })).toBeVisible()

      const verifyWait = page.waitForResponse(
        (response) => response.request().method() === 'POST' && response.url().endsWith(`${MAPPINGS_PATH}/${mappingId}/verify`),
      )
      await page.getByRole('button', { name: 'Check Now', exact: true }).click()
      expect((await verifyWait).status()).toBe(200)
      await expect(page.getByText('DNS configuration issue', { exact: true })).toBeVisible()

      // 5. tls_failed state displays origin-proof diagnostics & Retry SSL button.
      await withClient(async (client) => {
        await client.query(
          `update domain_mappings
             set status = 'tls_failed',
                 verified_at = now(),
                 dns_failure_reason = null,
                 tls_retry_count = 2,
                 tls_failure_reason = 'Missing valid origin-proof header',
                 updated_at = now()
           where id = $1`,
          [mappingId],
        )
      })
      await page.reload()
      await expect(page.getByText('SSL certificate issue', { exact: true })).toBeVisible()
      await expect(page.getByText('Missing valid origin-proof header', { exact: true })).toBeVisible()
      await expect(page.getByText('Retry attempts: 2', { exact: true })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Retry SSL', exact: true })).toBeVisible()

      // 6. Active state displays Live controls and hides DNS setup card; OrgSwitcher isolates orgSecondaryId.
      await withClient(async (client) => {
        await client.query(
          `update domain_mappings
             set status = 'active',
                 tls_retry_count = 0,
                 tls_failure_reason = null,
                 updated_at = now()
           where id = $1`,
          [mappingId],
        )
      })
      await page.reload()
      await expect(page.getByText('Active', { exact: true })).toBeVisible()
      await expect(page.getByRole('link', { name: 'Test Domain', exact: true })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Change Domain', exact: true })).toBeVisible()
      await expect(page.getByText(`_om-verify.${hostname}`, { exact: true })).toHaveCount(0)

      await page.getByRole('combobox', { name: 'Organization' }).selectOption(orgSecondaryId)
      await expect(page.getByText('No custom domain yet', { exact: true })).toBeVisible()
    } finally {
      await hardDeleteDomainMappings(createdMappingIds)
      await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, roleId)
      await deleteOrganizationIfExists(request, superadminToken, orgSecondaryId)
      await deleteOrganizationIfExists(request, superadminToken, orgPrimaryId)
    }
  })

  test('exercises PL locale and narrow 390px layout across empty, error, tls_failed, and UI removal', async ({ page, request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)
    const stamp = randomUUID().replaceAll('-', '').slice(0, 12)
    const password = `QaDomainPl!${stamp}`

    let orgId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    const createdMappingIds: string[] = []

    try {
      orgId = await createOrganizationFixture(request, superadminToken, {
        name: `Domena PL ${stamp}`,
        tenantId,
      })
      roleId = await createRoleFixture(request, superadminToken, {
        name: `qa-domain-ui-pl-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: [DOMAIN_MANAGE_FEATURE],
        organizations: [orgId],
      })
      const email = `qa-domain-ui-pl-${stamp}@acme.com`
      userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: orgId,
        roles: [roleId],
        name: `Domena PL ${stamp}`,
      })
      const actorToken = await getAuthToken(request, email, password)
      await page.setViewportSize({ width: 390, height: 844 })
      await setAuthSessionCookies(page, actorToken, { locale: 'pl' })

      // 1. PL empty state on narrow viewport (390px, zero horizontal overflow).
      await page.goto(`${DOMAIN_SETTINGS_URL}?org=${orgId}`)
      await expect(page.getByText('Brak domeny własnej', { exact: true })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Zarejestruj domenę', exact: true })).toBeVisible()
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)

      // 2. PL error state on narrow viewport.
      let failOnce = true
      await page.route(`**${MAPPINGS_PATH}*`, async (route) => {
        if (failOnce && route.request().method() === 'GET') {
          failOnce = false
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ ok: false, error: 'Injected failure' }),
          })
          return
        }
        await route.continue()
      })
      await page.reload()
      await expect(page.getByText('Nie udało się załadować konfiguracji domeny własnej', { exact: true })).toBeVisible()
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
      await page.unroute(`**${MAPPINGS_PATH}*`)

      // 3. Seed tls_failed mapping, verify PL diagnostics + zero overflow + UI removal back to empty state.
      const hostname = `pl-mobile-${stamp}.example.invalid`
      const createRes = await apiRequest(request, 'POST', MAPPINGS_PATH, {
        token: actorToken,
        data: { hostname, organizationId: orgId },
      })
      expect(createRes.status()).toBe(201)
      const mappingId = expectId(
        (await readJsonSafe<{ domainMapping?: { id?: string } }>(createRes))?.domainMapping?.id,
        'PL mapping id',
      )
      createdMappingIds.push(mappingId)

      await withClient(async (client) => {
        await client.query(
          `update domain_mappings
             set status = 'tls_failed',
                 verified_at = now(),
                 tls_retry_count = 3,
                 tls_failure_reason = 'Missing valid origin-proof header',
                 updated_at = now()
           where id = $1`,
          [mappingId],
        )
      })

      await page.reload()
      await expect(page.getByRole('heading', { name: hostname, exact: true })).toBeVisible()
      await expect(page.getByText('Problem z certyfikatem SSL', { exact: true })).toBeVisible()
      await expect(page.getByText('Liczba prób: 3', { exact: true })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Ponów SSL', exact: true })).toBeVisible()
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)

      const gdprBannerDismiss = page
        .getByRole('region', { name: 'Informacja o Enterprise i RODO' })
        .getByRole('button', { name: 'Rozumiem', exact: true })
      if (await gdprBannerDismiss.isVisible()) {
        await gdprBannerDismiss.click()
        await expect(gdprBannerDismiss).toBeHidden()
      }

      const removeButton = page.getByRole('button', { name: 'Usuń domenę', exact: true })
      await removeButton.scrollIntoViewIfNeeded()
      await removeButton.click()
      const confirmDialog = page.getByRole('alertdialog', { name: 'Usunąć domenę własną?' })
      await expect(confirmDialog).toBeVisible()
      const deleteWait = page.waitForResponse(
        (response) => response.request().method() === 'DELETE' && response.url().includes(MAPPINGS_PATH),
      )
      await confirmDialog.getByRole('button', { name: 'Usuń domenę', exact: true }).click()
      expect((await deleteWait).status()).toBe(200)
      await expect(page.getByText('Brak domeny własnej', { exact: true })).toBeVisible()
    } finally {
      await hardDeleteDomainMappings(createdMappingIds)
      await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, roleId)
      await deleteOrganizationIfExists(request, superadminToken, orgId)
    }
  })

  test.describe('live domain-check & domain-resolve HMAC origin-proof contract', () => {
    const unavailableReason = isolatedAppInstanceUnavailableReason()
    test.skip(unavailableReason !== null, unavailableReason ?? '')

    const disposableCheckSecret = `qa-domain-check-${randomUUID()}`
    const disposableResolveSecret = `qa-domain-resolve-${randomUUID()}`
    let isolatedApp: IsolatedAppInstance | null = null

    test.beforeAll(async () => {
      isolatedApp = await startIsolatedAppInstance({
        env: {
          DOMAIN_CHECK_SECRET: disposableCheckSecret,
          DOMAIN_RESOLVE_SECRET: disposableResolveSecret,
          CUSTOM_DOMAIN_CNAME_TARGET: 'edge.openmercato.test',
        },
      })
    })

    test.afterAll(async () => {
      await isolatedApp?.stop()
    })

    test('verifies live HMAC origin proof through controlled local TLS proxy and refuses activation without valid proof', async ({ request }) => {
      if (!isolatedApp) throw new Error('[internal] isolated app instance unavailable')
      const appBaseUrl = isolatedApp.baseUrl
      const superadminToken = await getAuthToken(request, 'superadmin')
      const adminToken = await getAuthToken(request, 'admin')
      const { tenantId } = getTokenContext(adminToken)
      const stamp = randomUUID().replaceAll('-', '').slice(0, 12)
      const hostname = `proof-${stamp}.example.invalid`
      const password = `QaProof!${stamp}`

      let orgId: string | null = null
      let roleId: string | null = null
      let userId: string | null = null
      let mappingId: string | null = null
      let proxy: ControlledHttpsProxy | null = null

      try {
        orgId = await createOrganizationFixture(request, superadminToken, {
          name: `Domain Proof Live ${stamp}`,
          tenantId,
        })
        roleId = await createRoleFixture(request, superadminToken, {
          name: `qa-domain-proof-${stamp}`,
          tenantId,
        })
        await setRoleAclFeatures(request, superadminToken, {
          roleId,
          features: [DOMAIN_MANAGE_FEATURE],
          organizations: [orgId],
        })
        const email = `qa-domain-proof-${stamp}@acme.com`
        userId = await createUserFixture(request, superadminToken, {
          email,
          password,
          organizationId: orgId,
          roles: [roleId],
          name: `Domain Proof ${stamp}`,
        })
        const actorToken = await getAuthToken(request, email, password)

        proxy = await startControlledHttpsProxy({
          hostname,
          upstreamBaseUrl: appBaseUrl,
          domainCheckSecret: disposableCheckSecret,
        })

        // 1. Register pending mapping via live isolated app.
        const registerRes = await request.post(`${appBaseUrl}${MAPPINGS_PATH}`, {
          headers: { Authorization: `Bearer ${actorToken}`, 'content-type': 'application/json' },
          data: { hostname, organizationId: orgId },
        })
        expect(registerRes.status()).toBe(201)
        const registered = await readJsonSafe<{ domainMapping: DomainMappingResponseRow }>(registerRes)
        mappingId = expectId(registered?.domainMapping?.id, 'registered mapping id')

        // While pending: health-check returns 409, domain-check returns 404 without proof, domain-resolve returns 404.
        const pendingHealthRes = await request.post(`${appBaseUrl}${MAPPINGS_PATH}/${mappingId}/health-check`, {
          headers: { Authorization: `Bearer ${actorToken}` },
        })
        expect(pendingHealthRes.status()).toBe(409)
        expect(await readJsonSafe<{ code?: string }>(pendingHealthRes)).toMatchObject({
          code: 'domain_mapping_not_verified',
        })

        const pendingCheckRes = await request.get(`${appBaseUrl}${DOMAIN_CHECK_PATH}`, {
          headers: {
            'x-domain-check-secret': disposableCheckSecret,
            'x-forwarded-host': hostname,
            [DOMAIN_CHECK_NONCE_HEADER]: createDomainCheckNonce(),
          },
        })
        expect(pendingCheckRes.status()).toBe(404)
        expect(pendingCheckRes.headers()['x-open-mercato-origin']).toBe('1')
        expect(pendingCheckRes.headers()['x-open-mercato-origin-proof']).toBeUndefined()

        const pendingResolveRes = await request.get(
          `${appBaseUrl}${DOMAIN_RESOLVE_PATH}?host=${encodeURIComponent(hostname)}`,
          { headers: { 'x-domain-resolve-secret': disposableResolveSecret } },
        )
        expect(pendingResolveRes.status()).toBe(404)

        // 2. Advance mapping to verified (DNS ownership verified).
        await withClient(async (client) => {
          await client.query(
            `update domain_mappings set status = 'verified', verified_at = now(), updated_at = now() where id = $1`,
            [mappingId],
          )
        })

        // 2a. Missing/wrong secret -> 403, no proof header.
        const forbiddenCheck = await request.get(`${appBaseUrl}${DOMAIN_CHECK_PATH}`, {
          headers: {
            'x-domain-check-secret': 'wrong-secret',
            'x-forwarded-host': hostname,
            [DOMAIN_CHECK_NONCE_HEADER]: createDomainCheckNonce(),
          },
        })
        expect(forbiddenCheck.status()).toBe(403)
        expect(forbiddenCheck.headers()['x-open-mercato-origin']).toBe('1')
        expect(forbiddenCheck.headers()['x-open-mercato-origin-proof']).toBeUndefined()

        // 2b. Valid secret without nonce -> 200 ForwardAuth compat without proof.
        const forwardAuthCompat = await request.get(`${appBaseUrl}${DOMAIN_CHECK_PATH}`, {
          headers: {
            'x-domain-check-secret': disposableCheckSecret,
            'x-forwarded-host': hostname,
          },
        })
        expect(forwardAuthCompat.status()).toBe(200)
        expect(forwardAuthCompat.headers()['x-open-mercato-origin']).toBe('1')
        expect(forwardAuthCompat.headers()['x-open-mercato-origin-proof']).toBeUndefined()

        // 2c. Valid secret + valid nonce + mismatched X-Forwarded-Host -> 200 without proof (blocks cross-host relay).
        const relayAttempt = await request.get(
          `${appBaseUrl}${DOMAIN_CHECK_PATH}?host=${encodeURIComponent(hostname)}`,
          {
            headers: {
              'x-domain-check-secret': disposableCheckSecret,
              'x-forwarded-host': 'relay-attacker.example.invalid',
              [DOMAIN_CHECK_NONCE_HEADER]: createDomainCheckNonce(),
            },
          },
        )
        expect(relayAttempt.status()).toBe(200)
        expect(relayAttempt.headers()['x-open-mercato-origin']).toBe('1')
        expect(relayAttempt.headers()['x-open-mercato-origin-proof']).toBeUndefined()

        // 2d. Controlled local HTTPS TLS proxy forwards caller nonce (with NO outbound secret) to live /domain-check.
        const validNonce = createDomainCheckNonce()
        const tlsValid = await httpsGetOverTls({
          port: proxy.port,
          servername: hostname,
          caPem: proxy.caPem,
          path: DOMAIN_CHECK_PATH,
          headers: {
            Host: hostname,
            [DOMAIN_CHECK_NONCE_HEADER]: validNonce,
          },
        })
        expect(tlsValid.status).toBe(200)
        expect(tlsValid.headers['x-open-mercato-origin']).toBe('1')
        expect(tlsValid.headers['cache-control']).toBe('no-store')
        const returnedProof = typeof tlsValid.headers['x-open-mercato-origin-proof'] === 'string'
          ? tlsValid.headers['x-open-mercato-origin-proof']
          : null
        expect(verifyDomainOriginProof(disposableCheckSecret, hostname, validNonce, returnedProof)).toBe(true)
        expect(verifyDomainOriginProof(disposableCheckSecret, 'other.example.invalid', validNonce, returnedProof)).toBe(false)
        expect(verifyDomainOriginProof(disposableCheckSecret, hostname, createDomainCheckNonce(), returnedProof)).toBe(false)
        expect(proxy.receivedRequests[0]?.headers['x-domain-check-secret']).toBeUndefined()

        // 2e. Controlled local TLS proxy spoofed HTTP 200 / 302 without proof and invalid proof fail verification.
        for (const spoofMode of ['spoof-200-origin-only', 'spoof-302-no-proof', 'spoof-invalid-proof'] as const) {
          proxy.setMode(spoofMode)
          const spoofNonce = createDomainCheckNonce()
          const spoofRes = await httpsGetOverTls({
            port: proxy.port,
            servername: hostname,
            caPem: proxy.caPem,
            path: DOMAIN_CHECK_PATH,
            headers: {
              Host: hostname,
              [DOMAIN_CHECK_NONCE_HEADER]: spoofNonce,
            },
          })
          const spoofProof = typeof spoofRes.headers['x-open-mercato-origin-proof'] === 'string'
            ? spoofRes.headers['x-open-mercato-origin-proof']
            : null
          expect(verifyDomainOriginProof(disposableCheckSecret, hostname, spoofNonce, spoofProof)).toBe(false)
        }
        proxy.setMode('forward-valid')

        // Still not active -> domain-resolve returns 404.
        const verifiedResolveRes = await request.get(
          `${appBaseUrl}${DOMAIN_RESOLVE_PATH}?host=${encodeURIComponent(hostname)}`,
          { headers: { 'x-domain-resolve-secret': disposableResolveSecret } },
        )
        expect(verifiedResolveRes.status()).toBe(404)

        // 3. Live POST .../health-check against unresolvable .invalid host fails closed -> tls_failed, retryCount=1.
        const failedHealthRes = await request.post(`${appBaseUrl}${MAPPINGS_PATH}/${mappingId}/health-check`, {
          headers: { Authorization: `Bearer ${actorToken}` },
        })
        expect(failedHealthRes.status()).toBe(200)
        const failedHealthBody = await readJsonSafe<{
          ok: boolean
          domainMapping: { status: string; tlsRetryCount: number; tlsFailureReason: string | null }
        }>(failedHealthRes)
        expect(failedHealthBody).toMatchObject({
          ok: true,
          domainMapping: {
            status: 'tls_failed',
            tlsRetryCount: 1,
            tlsFailureReason: 'TLS health check failed',
          },
        })

        // 4. Once activated, domain-resolve returns 200 with tenant/org tuple and domain-check issues valid proof.
        await withClient(async (client) => {
          await client.query(
            `update domain_mappings set status = 'active', tls_retry_count = 0, tls_failure_reason = null, updated_at = now() where id = $1`,
            [mappingId],
          )
        })
        const activeResolveRes = await request.get(
          `${appBaseUrl}${DOMAIN_RESOLVE_PATH}?host=${encodeURIComponent(hostname)}`,
          { headers: { 'x-domain-resolve-secret': disposableResolveSecret } },
        )
        expect(activeResolveRes.status()).toBe(200)
        expect(await readJsonSafe<Record<string, unknown>>(activeResolveRes)).toMatchObject({
          ok: true,
          tenantId,
          organizationId: orgId,
          status: 'active',
        })

        const activeNonce = createDomainCheckNonce()
        const activeTls = await httpsGetOverTls({
          port: proxy.port,
          servername: hostname,
          caPem: proxy.caPem,
          path: DOMAIN_CHECK_PATH,
          headers: {
            Host: hostname,
            [DOMAIN_CHECK_NONCE_HEADER]: activeNonce,
          },
        })
        expect(activeTls.status).toBe(200)
        expect(activeTls.headers['cache-control']).toBe('no-store')
        expect(
          verifyDomainOriginProof(
            disposableCheckSecret,
            hostname,
            activeNonce,
            typeof activeTls.headers['x-open-mercato-origin-proof'] === 'string'
              ? activeTls.headers['x-open-mercato-origin-proof']
              : null,
          ),
        ).toBe(true)

        // 5. Guarded DELETE removes mapping -> both domain-check and domain-resolve return 404.
        const deleteRes = await request.delete(`${appBaseUrl}${MAPPINGS_PATH}?id=${encodeURIComponent(mappingId)}`, {
          headers: { Authorization: `Bearer ${actorToken}` },
        })
        expect(deleteRes.status()).toBe(200)
        mappingId = null

        const deletedCheck = await request.get(`${appBaseUrl}${DOMAIN_CHECK_PATH}`, {
          headers: {
            'x-domain-check-secret': disposableCheckSecret,
            'x-forwarded-host': hostname,
            [DOMAIN_CHECK_NONCE_HEADER]: createDomainCheckNonce(),
          },
        })
        expect(deletedCheck.status()).toBe(404)
      } finally {
        await proxy?.close()
        if (mappingId) await hardDeleteDomainMappings([mappingId])
        await deleteUserIfExists(request, superadminToken, userId)
        await deleteRoleIfExists(request, superadminToken, roleId)
        await deleteOrganizationIfExists(request, superadminToken, orgId)
      }
    })
  })
})
