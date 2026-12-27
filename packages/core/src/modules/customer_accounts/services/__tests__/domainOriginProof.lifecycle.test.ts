/** @jest-environment node */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import type { RequestOptions } from 'node:https'
import type { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lookup } from 'node:dns/promises'
import type { LookupAddress, LookupAllOptions } from 'node:dns'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob } from '@open-mercato/queue'
import { emitCustomerAccountsEvent } from '@open-mercato/core/modules/customer_accounts/events'
import { GET as domainCheckGet } from '../../api/domain-check'
import { domainOwnershipRecord } from '../../lib/domainMappingLifecycle'
import {
  computeDomainOriginProof,
  DOMAIN_CHECK_NONCE_HEADER,
} from '../../lib/domainOriginProof'
import { DomainMappingService, __testing__ } from '../domainMappingService'
import verifyWorker from '../../workers/domainVerificationWorker'
import tlsRetryWorker, { __testing__ as tlsRetryTesting } from '../../workers/domainTlsRetryWorker'
import { runCustomerMaintenanceTenant } from '../../database'

jest.mock('node:dns/promises', () => ({ lookup: jest.fn() }))
jest.mock('node:timers/promises', () => ({ setTimeout: jest.fn(async () => undefined) }))
jest.mock('node:https', () => {
  const actual = jest.requireActual<typeof import('node:https')>('node:https')
  return {
    ...actual,
    request: jest.fn((...args: Parameters<typeof actual.request>) => actual.request(...args)),
  }
})
jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: jest.fn(async () => undefined),
}))
jest.mock('../../database', () => ({
  runCustomerMaintenanceTenant: jest.fn(),
}))

const mockIsAllowedForTls = jest.fn()
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (key: string) => {
      if (key === 'domainMappingService') return { isAllowedForTls: mockIsAllowedForTls }
      throw new Error(`[internal] Unexpected DI key: ${key}`)
    },
  })),
}))

const realHttps = jest.requireActual<typeof import('node:https')>('node:https')
const mockedHttps = jest.requireMock<typeof import('node:https')>('node:https')
const lookupMock = jest.mocked(lookup as (hostname: string, options: LookupAllOptions) => Promise<LookupAddress[]>)
const requestSpy = jest.mocked(mockedHttps.request)

const TEST_SECRET = 'test-controlled-tls-domain-check-secret'
const EXPECTED_CNAME = 'edge.openmercato.test'
const PRIMARY_HOST = 'shop.example.test'
const TENANT_A_HOST = 'tenant-a.example.test'
const TENANT_B_HOST = 'tenant-b.example.test'
const WRONG_CERT_HOST = 'wrong-cert.example.test'
const PUBLIC_IPV4 = '93.184.216.34'
const PUBLIC_IPV6 = '2606:4700:4700::1111'

const FORBIDDEN_OUTBOUND_HEADERS = [
  'x-domain-check-secret',
  'x-domain-resolve-secret',
  'authorization',
  'cookie',
] as const

type ServerMode =
  | 'valid-proof'
  | 'http-200-empty'
  | 'http-200-origin-only'
  | 'http-302-no-proof'
  | 'http-302-origin-only'
  | 'invalid-proof-forged'
  | 'invalid-proof-wrong-secret'
  | 'invalid-proof-wrong-host'
  | 'invalid-proof-wrong-nonce'
  | 'invalid-proof-missing-origin'
  | 'invalid-proof-duplicate-array'
  | 'cross-host-relay'
  | 'http-503'
  | 'stall-past-deadline'

type RecordedTlsRequest = {
  method: string | undefined
  url: string | undefined
  headers: IncomingHttpHeaders
}

type CapturedClientOptions = {
  host: RequestOptions['host']
  port: RequestOptions['port']
  servername: string | undefined
  rejectUnauthorized: boolean | undefined
  agent: RequestOptions['agent']
  path: RequestOptions['path']
  headers: RequestOptions['headers']
}

type DomainRecord = {
  id: string
  hostname: string
  tenantId: string
  organizationId: string
  status: 'pending' | 'verified' | 'active' | 'dns_failed' | 'tls_failed'
  verifiedAt: Date | null
  lastDnsCheckAt: Date | null
  dnsFailureReason: string | null
  tlsFailureReason: string | null
  tlsRetryCount: number
  replacesDomain: { id: string } | null
  createdAt: Date
  updatedAt: Date
  deletedAt: Date | null
  reservedUntil: Date | null
}

type TestPki = {
  caPem: string
  validCertPem: string
  validKeyPem: string
  wrongCertPem: string
  wrongKeyPem: string
}

function generateTestPki(workDir: string): TestPki {
  const runOpenSsl = (args: string[]) => {
    execFileSync('openssl', args, { cwd: workDir, stdio: 'ignore' })
  }
  const readPem = (filename: string) => readFileSync(join(workDir, filename), 'utf8')

  writeFileSync(
    join(workDir, 'ext.cnf'),
    [
      '[ca]',
      'basicConstraints = critical, CA:TRUE',
      'keyUsage = critical, keyCertSign, cRLSign',
      '[valid_leaf]',
      'basicConstraints = critical, CA:FALSE',
      'keyUsage = critical, digitalSignature, keyEncipherment',
      'extendedKeyUsage = serverAuth',
      `subjectAltName = DNS:${PRIMARY_HOST},DNS:${TENANT_A_HOST},DNS:${TENANT_B_HOST}`,
      '[wrong_leaf]',
      'basicConstraints = critical, CA:FALSE',
      'keyUsage = critical, digitalSignature, keyEncipherment',
      'extendedKeyUsage = serverAuth',
      `subjectAltName = DNS:${WRONG_CERT_HOST}`,
      '',
    ].join('\n'),
  )

  runOpenSsl(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.csr', '-subj', '/O=OpenMercatoTest/CN=DomainProofTestCA'])
  runOpenSsl(['x509', '-req', '-in', 'ca.csr', '-signkey', 'ca.key', '-set_serial', '1001', '-days', '30', '-extfile', 'ext.cnf', '-extensions', 'ca', '-sha256', '-out', 'ca.pem'])

  runOpenSsl(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'valid.key', '-out', 'valid.csr', '-subj', `/O=OpenMercatoTest/CN=${PRIMARY_HOST}`])
  runOpenSsl(['x509', '-req', '-in', 'valid.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-set_serial', '1002', '-days', '30', '-extfile', 'ext.cnf', '-extensions', 'valid_leaf', '-sha256', '-out', 'valid.pem'])

  runOpenSsl(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'wrong.key', '-out', 'wrong.csr', '-subj', `/O=OpenMercatoTest/CN=${WRONG_CERT_HOST}`])
  runOpenSsl(['x509', '-req', '-in', 'wrong.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-set_serial', '1003', '-days', '30', '-extfile', 'ext.cnf', '-extensions', 'wrong_leaf', '-sha256', '-out', 'wrong.pem'])

  return {
    caPem: readPem('ca.pem'),
    validCertPem: readPem('valid.pem'),
    validKeyPem: readPem('valid.key'),
    wrongCertPem: readPem('wrong.pem'),
    wrongKeyPem: readPem('wrong.key'),
  }
}

function createRecord(overrides: Partial<DomainRecord> = {}): DomainRecord {
  const now = new Date()
  return {
    id: overrides.id ?? 'domain-mapping-lifecycle-1',
    hostname: overrides.hostname ?? PRIMARY_HOST,
    tenantId: overrides.tenantId ?? '11111111-1111-4111-8111-111111111111',
    organizationId: overrides.organizationId ?? '22222222-2222-4222-8222-222222222222',
    status: overrides.status ?? 'verified',
    verifiedAt: overrides.verifiedAt ?? now,
    lastDnsCheckAt: overrides.lastDnsCheckAt ?? null,
    dnsFailureReason: overrides.dnsFailureReason ?? null,
    tlsFailureReason: overrides.tlsFailureReason ?? null,
    tlsRetryCount: overrides.tlsRetryCount ?? 0,
    replacesDomain: overrides.replacesDomain ?? null,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
    deletedAt: overrides.deletedAt ?? null,
    reservedUntil: overrides.reservedUntil ?? null,
  }
}

function createSerializedEm(records: DomainRecord[]) {
  const store = new Map(records.map((record) => [record.id, record]))
  let txQueue = Promise.resolve()

  const matches = (record: DomainRecord, where: Record<string, unknown>): boolean => {
    for (const [key, expected] of Object.entries(where)) {
      if (key === '$or') {
        if (!Array.isArray(expected) || !expected.some((branch) => matches(record, branch as Record<string, unknown>))) {
          return false
        }
        continue
      }
      if (key === '$and') {
        if (!Array.isArray(expected) || !expected.every((branch) => matches(record, branch as Record<string, unknown>))) {
          return false
        }
        continue
      }
      const actual = (record as Record<string, unknown>)[key]
      if (expected === null) {
        if (actual !== null && actual !== undefined) return false
      } else if (expected && typeof expected === 'object' && '$in' in expected) {
        if (!Array.isArray(expected.$in) || !expected.$in.includes(actual)) return false
      } else if (expected && typeof expected === 'object' && '$nin' in expected) {
        if (!Array.isArray(expected.$nin) || expected.$nin.includes(actual)) return false
      } else if (expected && typeof expected === 'object' && '$lt' in expected) {
        const expectedValue = expected.$lt
        if (actual instanceof Date && expectedValue instanceof Date) {
          if (!(actual.getTime() < expectedValue.getTime())) return false
        } else if (typeof actual !== 'number' || typeof expectedValue !== 'number' || !(actual < expectedValue)) {
          return false
        }
      } else if (expected && typeof expected === 'object' && '$gt' in expected) {
        const expectedValue = expected.$gt
        if (actual instanceof Date && expectedValue instanceof Date) {
          if (!(actual.getTime() > expectedValue.getTime())) return false
        } else if (typeof actual !== 'number' || typeof expectedValue !== 'number' || !(actual > expectedValue)) {
          return false
        }
      } else if (actual !== expected) {
        return false
      }
    }
    return true
  }

  const em = {
    findOne: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
      for (const record of store.values()) {
        if (matches(record, where)) return record
      }
      return null
    }),
    find: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
      const results: DomainRecord[] = []
      for (const record of store.values()) {
        if (matches(record, where)) results.push(record)
      }
      return results
    }),
    transactional: async <T,>(work: (tx: EntityManager) => Promise<T>): Promise<T> => {
      const previous = txQueue
      let releaseLock: () => void = () => undefined
      txQueue = new Promise<void>((resolve) => {
        releaseLock = resolve
      })
      await previous
      try {
        return await work(em as unknown as EntityManager)
      } finally {
        releaseLock()
      }
    },
  }
  return { em: em as unknown as EntityManager, store }
}

function assertNoOutboundCredentials(requests: RecordedTlsRequest[]): void {
  for (const recorded of requests) {
    for (const forbidden of FORBIDDEN_OUTBOUND_HEADERS) {
      expect(recorded.headers[forbidden]).toBeUndefined()
    }
    expect(recorded.headers[DOMAIN_CHECK_NONCE_HEADER]).toMatch(/^[0-9a-f]{64}$/)
  }
}

describe('controlled local TLS & DNS fixture for domain origin-proof lifecycle (#8843)', () => {
  const originalSecret = process.env.DOMAIN_CHECK_SECRET
  const originalCname = process.env.CUSTOM_DOMAIN_CNAME_TARGET
  let certWorkDir = ''
  let pki: TestPki
  let primaryServer: ReturnType<typeof realHttps.createServer>
  let wrongCertServer: ReturnType<typeof realHttps.createServer>
  let primaryPort = 0
  let wrongCertPort = 0
  let routeTargetServer: 'primary' | 'wrong-cert' = 'primary'
  let modeResolver: (hostname: string, req: IncomingMessage) => ServerMode = () => 'valid-proof'
  const recordedRequests: RecordedTlsRequest[] = []
  const capturedClientOptions: CapturedClientOptions[] = []
  const activeSockets = new Set<Socket>()
  let serverSocketClosedCount = 0

  async function handleControlledTlsRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    recordedRequests.push({
      method: req.method,
      url: req.url,
      headers: { ...req.headers },
    })

    const rawHost = typeof req.headers.host === 'string' ? req.headers.host : PRIMARY_HOST
    const hostname = rawHost.replace(/:\d+$/, '').toLowerCase()
    const nonceHeader = req.headers[DOMAIN_CHECK_NONCE_HEADER]
    const nonce = typeof nonceHeader === 'string' ? nonceHeader : ''
    const mode = modeResolver(hostname, req)

    if (mode === 'stall-past-deadline') {
      return
    }

    if (mode === 'http-200-empty') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    if (mode === 'http-200-origin-only') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-open-mercato-origin': '1',
      })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    if (mode === 'http-302-no-proof') {
      res.writeHead(302, { location: `https://${hostname}/login` })
      res.end()
      return
    }

    if (mode === 'http-302-origin-only') {
      res.writeHead(302, {
        location: `https://${hostname}/login`,
        'x-open-mercato-origin': '1',
      })
      res.end()
      return
    }

    if (mode === 'invalid-proof-forged') {
      res.writeHead(200, {
        'x-open-mercato-origin': '1',
        'x-open-mercato-origin-proof': '0'.repeat(64),
      })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    if (mode === 'invalid-proof-wrong-secret') {
      res.writeHead(200, {
        'x-open-mercato-origin': '1',
        'x-open-mercato-origin-proof': computeDomainOriginProof('wrong-secret-value', hostname, nonce),
      })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    if (mode === 'invalid-proof-wrong-host') {
      res.writeHead(200, {
        'x-open-mercato-origin': '1',
        'x-open-mercato-origin-proof': computeDomainOriginProof(TEST_SECRET, 'other.example.test', nonce),
      })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    if (mode === 'invalid-proof-wrong-nonce') {
      res.writeHead(200, {
        'x-open-mercato-origin': '1',
        'x-open-mercato-origin-proof': computeDomainOriginProof(TEST_SECRET, hostname, 'a'.repeat(64)),
      })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    if (mode === 'invalid-proof-missing-origin') {
      res.writeHead(200, {
        'x-open-mercato-origin-proof': computeDomainOriginProof(TEST_SECRET, hostname, nonce),
      })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    if (mode === 'invalid-proof-duplicate-array') {
      const validProof = computeDomainOriginProof(TEST_SECRET, hostname, nonce)
      res.setHeader('x-open-mercato-origin', '1')
      res.setHeader('x-open-mercato-origin-proof', [validProof, validProof])
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    if (mode === 'http-503') {
      res.writeHead(503, { 'x-open-mercato-origin': '1' })
      res.end(JSON.stringify({ ok: false }))
      return
    }

    // Forward through the real GET /api/customer_accounts/domain-check handler,
    // simulating Traefik edge injection of X-Domain-Check-Secret.
    const requestPath = mode === 'cross-host-relay'
      ? `${req.url ?? '/api/customer_accounts/domain-check'}?host=${encodeURIComponent(hostname)}`
      : (req.url ?? '/api/customer_accounts/domain-check')
    const forwardedHost = mode === 'cross-host-relay' ? 'relay.example.test' : hostname
    const routeHeaders: Record<string, string> = {
      'x-domain-check-secret': TEST_SECRET,
      'x-forwarded-host': forwardedHost,
    }
    if (nonce) routeHeaders[DOMAIN_CHECK_NONCE_HEADER] = nonce

    const routeRes = await domainCheckGet(
      new Request(`https://app:3000${requestPath}`, { headers: routeHeaders }),
    )
    const responseHeaders: Record<string, string> = {}
    routeRes.headers.forEach((value, key) => {
      responseHeaders[key] = value
    })
    const body = await routeRes.text()
    res.writeHead(routeRes.status, responseHeaders)
    res.end(body)
  }

  beforeAll(async () => {
    certWorkDir = mkdtempSync(join(tmpdir(), 'om-domain-proof-tls-'))
    pki = generateTestPki(certWorkDir)

    const trackConnections = (server: ReturnType<typeof realHttps.createServer>) => {
      server.on('connection', (socket: Socket) => {
        activeSockets.add(socket)
        socket.on('close', () => {
          activeSockets.delete(socket)
          serverSocketClosedCount += 1
        })
      })
    }

    primaryServer = realHttps.createServer(
      { key: pki.validKeyPem, cert: pki.validCertPem },
      (req, res) => {
        void handleControlledTlsRequest(req, res)
      },
    )
    trackConnections(primaryServer)
    await new Promise<void>((resolve) => {
      primaryServer.listen(0, '127.0.0.1', () => resolve())
    })
    const primaryAddr = primaryServer.address()
    if (!primaryAddr || typeof primaryAddr === 'string') {
      throw new Error('[internal] Failed to bind controlled primary HTTPS server')
    }
    primaryPort = primaryAddr.port

    wrongCertServer = realHttps.createServer(
      { key: pki.wrongKeyPem, cert: pki.wrongCertPem },
      (req, res) => {
        void handleControlledTlsRequest(req, res)
      },
    )
    trackConnections(wrongCertServer)
    await new Promise<void>((resolve) => {
      wrongCertServer.listen(0, '127.0.0.1', () => resolve())
    })
    const wrongAddr = wrongCertServer.address()
    if (!wrongAddr || typeof wrongAddr === 'string') {
      throw new Error('[internal] Failed to bind controlled wrong-cert HTTPS server')
    }
    wrongCertPort = wrongAddr.port
  })

  afterAll(async () => {
    for (const socket of activeSockets) {
      socket.destroy()
    }
    activeSockets.clear()
    await Promise.all([
      new Promise<void>((resolve) => primaryServer?.close(() => resolve()) ?? resolve()),
      new Promise<void>((resolve) => wrongCertServer?.close(() => resolve()) ?? resolve()),
    ])
    if (certWorkDir) rmSync(certWorkDir, { recursive: true, force: true })
  })

  beforeEach(() => {
    jest.clearAllMocks()
    tlsRetryTesting.reset()
    process.env.DOMAIN_CHECK_SECRET = TEST_SECRET
    process.env.CUSTOM_DOMAIN_CNAME_TARGET = EXPECTED_CNAME
    routeTargetServer = 'primary'
    modeResolver = () => 'valid-proof'
    recordedRequests.length = 0
    capturedClientOptions.length = 0
    serverSocketClosedCount = 0

    lookupMock.mockResolvedValue([{ address: PUBLIC_IPV4, family: 4 }])
    mockIsAllowedForTls.mockResolvedValue({ organizationId: '22222222-2222-4222-8222-222222222222', status: 'verified' })

    requestSpy.mockImplementation(((options: RequestOptions, callback?: (res: IncomingMessage) => void) => {
      const tlsOpts = options as RequestOptions & { servername?: string; rejectUnauthorized?: boolean }
      capturedClientOptions.push({
        host: options.host,
        port: options.port,
        servername: tlsOpts.servername,
        rejectUnauthorized: tlsOpts.rejectUnauthorized,
        agent: options.agent,
        path: options.path,
        headers: options.headers,
      })
      const targetPort = routeTargetServer === 'wrong-cert' ? wrongCertPort : primaryPort
      return realHttps.request(
        {
          ...options,
          host: '127.0.0.1',
          port: targetPort,
          ca: [pki.caPem],
        },
        callback,
      )
    }) as typeof mockedHttps.request)
  })

  afterEach(() => {
    if (originalSecret === undefined) delete process.env.DOMAIN_CHECK_SECRET
    else process.env.DOMAIN_CHECK_SECRET = originalSecret
    if (originalCname === undefined) delete process.env.CUSTOM_DOMAIN_CNAME_TARGET
    else process.env.CUSTOM_DOMAIN_CNAME_TARGET = originalCname
  })

  it('activates a verified mapping over real TLS with valid HMAC origin proof and exports no reusable credential', async () => {
    const record = createRecord({ status: 'verified' })
    const { em } = createSerializedEm([record])
    const service = new DomainMappingService(em)

    const result = await service.healthCheck(record.id)

    expect(result.status).toBe('active')
    expect(result.tlsRetryCount).toBe(0)
    expect(result.tlsFailureReason).toBeNull()
    expect(recordedRequests).toHaveLength(1)
    assertNoOutboundCredentials(recordedRequests)
    expect(recordedRequests[0].url).toBe('/api/customer_accounts/domain-check')
    expect(recordedRequests[0].headers.host).toBe(PRIMARY_HOST)
    expect(capturedClientOptions).toEqual([
      expect.objectContaining({
        host: PUBLIC_IPV4,
        port: 443,
        servername: PRIMARY_HOST,
        rejectUnauthorized: true,
        agent: false,
        path: '/api/customer_accounts/domain-check',
      }),
    ])
    expect(emitCustomerAccountsEvent).toHaveBeenCalledWith(
      'customer_accounts.domain_mapping.activated',
      expect.objectContaining({ id: record.id, hostname: PRIMARY_HOST }),
    )
  })

  it.each<[string, ServerMode]>([
    ['HTTP 200 without headers', 'http-200-empty'],
    ['HTTP 200 with static origin marker only', 'http-200-origin-only'],
    ['HTTP 302 without proof', 'http-302-no-proof'],
    ['HTTP 302 with static origin marker only', 'http-302-origin-only'],
    ['forged HMAC proof', 'invalid-proof-forged'],
    ['proof signed with wrong secret', 'invalid-proof-wrong-secret'],
    ['proof signed for another hostname', 'invalid-proof-wrong-host'],
    ['proof signed for another nonce', 'invalid-proof-wrong-nonce'],
    ['valid proof without origin marker', 'invalid-proof-missing-origin'],
    ['duplicate proof header values', 'invalid-proof-duplicate-array'],
    ['cross-host relay via mismatched X-Forwarded-Host', 'cross-host-relay'],
  ])('keeps mapping inactive and transitions to tls_failed on %s', async (_label, mode) => {
    modeResolver = () => mode
    const record = createRecord({ status: 'verified' })
    const { em } = createSerializedEm([record])
    const service = new DomainMappingService(em)

    const result = await service.healthCheck(record.id)

    expect(result.status).toBe('tls_failed')
    expect(result.tlsRetryCount).toBe(1)
    expect(result.tlsFailureReason).toBe('Missing valid origin-proof header')
    expect(recordedRequests).toHaveLength(3)
    assertNoOutboundCredentials(recordedRequests)
    const uniqueNonces = new Set(recordedRequests.map((entry) => entry.headers[DOMAIN_CHECK_NONCE_HEADER]))
    expect(uniqueNonces.size).toBe(3)
    expect(emitCustomerAccountsEvent).not.toHaveBeenCalledWith(
      'customer_accounts.domain_mapping.activated',
      expect.anything(),
    )
    expect(emitCustomerAccountsEvent).toHaveBeenCalledWith(
      'customer_accounts.domain_mapping.tls_failed',
      expect.objectContaining({ id: record.id, retryCount: 1 }),
    )
  })

  it('rejects a real TLS certificate hostname mismatch when rejectUnauthorized is enforced', async () => {
    routeTargetServer = 'wrong-cert'
    const record = createRecord({ status: 'verified' })
    const { em } = createSerializedEm([record])
    const service = new DomainMappingService(em)

    const result = await service.healthCheck(record.id)

    expect(result.status).toBe('tls_failed')
    expect(result.tlsRetryCount).toBe(1)
    expect(result.tlsFailureReason).toBe('TLS health check failed')
    expect(recordedRequests).toHaveLength(0)
  })

  it.each<[string, LookupAddress[]]>([
    ['loopback IPv4 127.0.0.1', [{ address: '127.0.0.1', family: 4 }]],
    ['private RFC1918 10.0.0.1', [{ address: '10.0.0.1', family: 4 }]],
    ['cloud metadata 169.254.169.254', [{ address: '169.254.169.254', family: 4 }]],
    ['IPv6 loopback ::1', [{ address: '::1', family: 6 }]],
    ['IPv4-mapped loopback ::ffff:127.0.0.1', [{ address: '::ffff:127.0.0.1', family: 6 }]],
    ['mixed public + private IPv4', [{ address: PUBLIC_IPV4, family: 4 }, { address: '10.0.0.1', family: 4 }]],
    ['mixed public IPv6 + IPv4-mapped private', [{ address: PUBLIC_IPV6, family: 6 }, { address: '::ffff:127.0.0.1', family: 6 }]],
  ])('blocks %s before opening any TLS socket', async (_label, answers) => {
    lookupMock.mockResolvedValue(answers)
    const record = createRecord({ status: 'verified' })
    const { em } = createSerializedEm([record])
    const service = new DomainMappingService(em)

    const result = await service.healthCheck(record.id)

    expect(result.status).toBe('tls_failed')
    expect(result.tlsRetryCount).toBe(1)
    expect(lookupMock).toHaveBeenCalledTimes(3)
    expect(capturedClientOptions).toHaveLength(0)
    expect(recordedRequests).toHaveLength(0)
  })

  it('revalidates DNS on retries and blocks a rebind to a private IP before opening a second socket', async () => {
    modeResolver = () => 'http-503'
    lookupMock
      .mockResolvedValueOnce([{ address: PUBLIC_IPV4, family: 4 }])
      .mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }])
      .mockResolvedValueOnce([{ address: '169.254.169.254', family: 4 }])

    const record = createRecord({ status: 'verified' })
    const { em } = createSerializedEm([record])
    const service = new DomainMappingService(em)

    const result = await service.healthCheck(record.id)

    expect(result.status).toBe('tls_failed')
    expect(result.tlsRetryCount).toBe(1)
    expect(lookupMock).toHaveBeenCalledTimes(3)
    expect(capturedClientOptions).toHaveLength(1)
    expect(recordedRequests).toHaveLength(1)
    assertNoOutboundCredentials(recordedRequests)
  })

  it('aborts a stalled real TLS response at the deadline and tears down the underlying socket', async () => {
    modeResolver = () => 'stall-past-deadline'

    const startedAt = Date.now()
    const result = await __testing__.defaultHealthCheck(PRIMARY_HOST, 150)
    const elapsedMs = Date.now() - startedAt

    expect(result).toEqual({
      ok: false,
      originHeaderPresent: false,
      reason: 'TLS health check failed',
    })
    expect(elapsedMs).toBeGreaterThanOrEqual(120)
    expect(elapsedMs).toBeLessThan(3_000)
    expect(recordedRequests).toHaveLength(1)
    assertNoOutboundCredentials(recordedRequests)

    // Allow the destroyed TCP FIN/RST to settle on the server side.
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    expect(serverSocketClosedCount).toBeGreaterThanOrEqual(1)
    expect(activeSockets.size).toBe(0)
  })

  it('remains stable across ten sequential retry cycles with fresh nonces and zero credential leakage', async () => {
    const allSeenNonces = new Set<string>()
    const modes: ServerMode[] = [
      'http-200-origin-only',
      'http-302-no-proof',
      'invalid-proof-forged',
      'cross-host-relay',
      'http-503',
      'valid-proof',
      'http-200-empty',
      'invalid-proof-wrong-host',
      'invalid-proof-duplicate-array',
      'valid-proof',
    ]

    for (let cycle = 0; cycle < modes.length; cycle += 1) {
      const mode = modes[cycle]
      modeResolver = () => mode
      const record = createRecord({
        id: `sequential-cycle-${cycle}`,
        status: 'verified',
        tlsRetryCount: 0,
      })
      const { em } = createSerializedEm([record])
      const service = new DomainMappingService(em)

      const startCount = recordedRequests.length
      const result = await service.healthCheck(record.id)
      const cycleRequests = recordedRequests.slice(startCount)

      assertNoOutboundCredentials(cycleRequests)
      for (const req of cycleRequests) {
        const nonce = String(req.headers[DOMAIN_CHECK_NONCE_HEADER])
        expect(allSeenNonces.has(nonce)).toBe(false)
        allSeenNonces.add(nonce)
      }

      if (mode === 'valid-proof') {
        expect(result.status).toBe('active')
        expect(cycleRequests).toHaveLength(1)
      } else {
        expect(result.status).toBe('tls_failed')
        expect(result.tlsRetryCount).toBe(1)
        expect(cycleRequests).toHaveLength(3)
      }
    }

    expect(allSeenNonces.size).toBe(recordedRequests.length)
  })

  it('handles ten concurrent health-check race repetitions with single activation per mapping', async () => {
    modeResolver = () => 'valid-proof'
    const allSeenNonces = new Set<string>()

    for (let repetition = 0; repetition < 10; repetition += 1) {
      jest.mocked(emitCustomerAccountsEvent).mockClear()
      const record = createRecord({
        id: `race-repetition-${repetition}`,
        status: 'verified',
      })
      const { em } = createSerializedEm([record])
      const service = new DomainMappingService(em)

      const startCount = recordedRequests.length
      const outcomes = await Promise.all([
        service.healthCheck(record.id),
        service.healthCheck(record.id),
        service.healthCheck(record.id),
      ])

      for (const outcome of outcomes) {
        expect(outcome.status).toBe('active')
      }
      const activatedEvents = jest
        .mocked(emitCustomerAccountsEvent)
        .mock.calls.filter(([eventName]) => eventName === 'customer_accounts.domain_mapping.activated')
      expect(activatedEvents).toHaveLength(1)

      const repRequests = recordedRequests.slice(startCount)
      expect(repRequests.length).toBeGreaterThanOrEqual(1)
      assertNoOutboundCredentials(repRequests)
      for (const req of repRequests) {
        const nonce = String(req.headers[DOMAIN_CHECK_NONCE_HEADER])
        expect(allSeenNonces.has(nonce)).toBe(false)
        allSeenNonces.add(nonce)
      }
    }
  })

  it('drives domainVerificationWorker across isolated tenants: valid proof activates, missing proof transitions to tls_failed', async () => {
    const mappingA = createRecord({
      id: 'worker-verify-a',
      hostname: TENANT_A_HOST,
      tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      organizationId: '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      status: 'pending',
      verifiedAt: null,
    })
    const mappingB = createRecord({
      id: 'worker-verify-b',
      hostname: TENANT_B_HOST,
      tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      organizationId: '22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      status: 'pending',
      verifiedAt: null,
    })
    const { em: emA } = createSerializedEm([mappingA])
    const { em: emB } = createSerializedEm([mappingB])
    const makeDns = (record: DomainRecord) => ({
      resolveTxt: jest.fn(async () => [[domainOwnershipRecord(record).value]]),
      resolveCname: jest.fn(async () => [EXPECTED_CNAME]),
      resolve4: jest.fn(async () => []),
    })
    const serviceA = new DomainMappingService(emA, { dnsResolver: makeDns(mappingA) })
    const serviceB = new DomainMappingService(emB, { dnsResolver: makeDns(mappingB) })
    const prunedScopes: Array<{ tenantId: string; organizationId: string }> = []

    const servicesByTenant = new Map<string, DomainMappingService>([
      [mappingA.tenantId, serviceA],
      [mappingB.tenantId, serviceB],
    ])

    modeResolver = (hostname) => (hostname === TENANT_A_HOST ? 'valid-proof' : 'http-200-origin-only')
    mockIsAllowedForTls.mockImplementation(async (hostname: string) => {
      if (hostname === TENANT_A_HOST) return { organizationId: mappingA.organizationId, status: mappingA.status }
      if (hostname === TENANT_B_HOST) return { organizationId: mappingB.organizationId, status: mappingB.status }
      return null
    })

    const maintenanceService = {
      findExpiredMappingScopes: jest.fn(async () => [
        { tenantId: mappingA.tenantId, organizationId: mappingA.organizationId },
      ]),
      pruneExpiredMappings: jest.fn(async (scope: { tenantId: string; organizationId: string }) => {
        prunedScopes.push(scope)
      }),
      findPendingVerification: jest.fn(async () => [mappingA, mappingB]),
    }

    jest.mocked(runCustomerMaintenanceTenant).mockImplementation(async (scope, _fallback, callback) => {
      const tenantService = servicesByTenant.get(scope.tenantId)
      if (!tenantService) throw new Error(`[internal] Unknown tenant ${scope.tenantId}`)
      const containerProxy = {
        resolve: () => ({
          verify: (id: string) => tenantService.verify(id),
          healthCheck: (id: string) => tenantService.healthCheck(id),
          pruneExpiredMappings: (target: { tenantId: string; organizationId: string }) => {
            prunedScopes.push(target)
            return Promise.resolve()
          },
        }),
      }
      return callback(containerProxy as never)
    })

    const ctx = { resolve: () => maintenanceService } as unknown as JobContext & { resolve: <T = unknown>(name: string) => T }
    await verifyWorker({ payload: {} } as QueuedJob, ctx)

    expect(prunedScopes).toEqual([{ tenantId: mappingA.tenantId, organizationId: mappingA.organizationId }])
    expect(mappingA.status).toBe('active')
    expect(mappingB.status).toBe('tls_failed')
    expect(mappingB.tlsRetryCount).toBe(1)
    expect(mappingB.tlsFailureReason).toBe('Missing valid origin-proof header')
    assertNoOutboundCredentials(recordedRequests)
  })

  it('drives domainTlsRetryWorker adaptive backoff on origin-proof failure and resets on valid-proof activation', async () => {
    const failingMapping = createRecord({
      id: 'worker-tls-failing',
      hostname: TENANT_B_HOST,
      tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      organizationId: '22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      status: 'verified',
      tlsRetryCount: 0,
    })
    const succeedingMapping = createRecord({
      id: 'worker-tls-succeeding',
      hostname: TENANT_A_HOST,
      tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      organizationId: '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      status: 'verified',
      tlsRetryCount: 0,
    })
    const { em: emFailing } = createSerializedEm([failingMapping])
    const { em: emSucceeding } = createSerializedEm([succeedingMapping])
    const failingService = new DomainMappingService(emFailing)
    const succeedingService = new DomainMappingService(emSucceeding)

    const servicesByTenant = new Map<string, DomainMappingService>([
      [failingMapping.tenantId, failingService],
      [succeedingMapping.tenantId, succeedingService],
    ])

    jest.mocked(runCustomerMaintenanceTenant).mockImplementation(async (scope, _fallback, callback) => {
      const tenantService = servicesByTenant.get(scope.tenantId)
      if (!tenantService) throw new Error(`[internal] Unknown tenant ${scope.tenantId}`)
      return callback({ resolve: () => tenantService } as never)
    })

    // Tick 1: 100% failure (HTTP 302 without proof) -> escalates adaptive backoff.
    modeResolver = () => 'http-302-no-proof'
    const findPendingTls = jest.fn(async () => [failingMapping])
    const ctx = { resolve: () => ({ findPendingTls }) } as unknown as JobContext & { resolve: <T = unknown>(name: string) => T }

    await tlsRetryWorker({ payload: {} } as QueuedJob, ctx)

    expect(failingMapping.status).toBe('tls_failed')
    expect(failingMapping.tlsRetryCount).toBe(1)
    expect(tlsRetryTesting.getState().backoffMultiplier).toBe(2)
    expect(tlsRetryTesting.getState().nextEligibleAt).toBeGreaterThan(Date.now())

    // Tick 2 while inside backoff window: skips work completely.
    findPendingTls.mockClear()
    await tlsRetryWorker({ payload: {} } as QueuedJob, ctx)
    expect(findPendingTls).not.toHaveBeenCalled()

    // Tick 3 after backoff window resets: valid proof activates verified mapping and clears backoff.
    tlsRetryTesting.reset()
    modeResolver = () => 'valid-proof'
    mockIsAllowedForTls.mockResolvedValue({ organizationId: succeedingMapping.organizationId, status: 'verified' })
    findPendingTls.mockResolvedValueOnce([succeedingMapping])

    await tlsRetryWorker({ payload: {} } as QueuedJob, ctx)

    expect(succeedingMapping.status).toBe('active')
    expect(succeedingMapping.tlsRetryCount).toBe(0)
    expect(tlsRetryTesting.getState()).toEqual({ backoffMultiplier: 1, nextEligibleAt: 0 })
    assertNoOutboundCredentials(recordedRequests)
  })

  it('excludes exhausted tls_failed mappings at maxRetries from findPendingTls and keeps tls_failed inactive on 404 domain-check', async () => {
    const eligibleTlsFailed = createRecord({
      id: 'worker-tls-eligible',
      hostname: TENANT_B_HOST,
      status: 'tls_failed',
      tlsRetryCount: 5,
    })
    const exhaustedTlsFailed = createRecord({
      id: 'worker-tls-exhausted',
      hostname: TENANT_A_HOST,
      status: 'tls_failed',
      tlsRetryCount: 6,
    })
    const { em } = createSerializedEm([eligibleTlsFailed, exhaustedTlsFailed])
    const service = new DomainMappingService(em)

    // Query shape includes verified + tls_failed strictly below maxRetries (6), excluding exhausted rows.
    const candidates = await service.findPendingTls({ maxRetries: 6, batchSize: 10 })
    expect(em.find).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        deletedAt: null,
        $or: [
          { status: 'verified' },
          { status: 'tls_failed', tlsRetryCount: { $lt: 6 } },
        ],
      }),
      { orderBy: { updatedAt: 'asc' }, limit: 10 },
    )
    expect(candidates.map((row) => row.id)).toEqual([eligibleTlsFailed.id])

    // Per the merged contract, isAllowedForTls returns null for tls_failed so domain-check returns 404.
    mockIsAllowedForTls.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    modeResolver = () => 'valid-proof'

    const retried = await service.healthCheck(eligibleTlsFailed.id)
    expect(retried.status).toBe('tls_failed')
    expect(retried.tlsRetryCount).toBe(6)
    expect(retried.tlsFailureReason).toBe('HTTP 404')
    assertNoOutboundCredentials(recordedRequests)
  })
})
