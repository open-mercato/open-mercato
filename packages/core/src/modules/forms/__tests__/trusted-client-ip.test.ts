/** @jest-environment node */

import { NextRequest } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { setRateLimiterResolver } from '@open-mercato/shared/lib/ratelimit/helpers'
import {
  registerTelemetryRuntime,
  resetTelemetryRuntime,
  type TelemetryRuntime,
} from '@open-mercato/shared/lib/telemetry/runtime'
import {
  buildSubmitMetadata,
  resolveTrustedFormsClientIp,
} from '../api/runtime-helpers'
import { GET as exportSubmission } from '../api/submissions/[submissionId]/export/route'
import { GET as downloadPdf } from '../api/submissions/[submissionId]/pdf/route'
import { GET as downloadAttachment } from '../api/submissions/[submissionId]/attachments/[attachmentId]/route'
import { POST as anonymize } from '../api/submissions/[submissionId]/anonymize/route'
import { GET as exportSubject } from '../api/subjects/[subjectType]/[subjectId]/export/route'

const SUBMISSION_ID = 'bc24adf9-c445-4f07-8c4f-079bab6b3950'
const ATTACHMENT_ID = '0b9c1f4e-3a57-4a53-9d0e-6a2f6c0f4b11'
const SUBJECT_ID = '5d8f0c2a-7a4b-4f1e-9a53-2c1d9e8b7a60'
const USER_ID = '8a1f3c52-1b7e-4c36-8f0d-5e9a2b4c6d71'

const mockAuditLog = jest.fn(async () => {})
let mockTrustProxyDepth: number | undefined

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('../events', () => ({
  emitFormsEvent: jest.fn(async () => {}),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => {
    const services: Record<string, unknown> = {
      formsAccessAuditLogger: { log: mockAuditLog },
      em: { findOne: async () => ({ status: 'submitted', erasedAt: null }) },
      formsExportService: {
        exportSubmission: async () => ({ document: {}, submissionIds: [SUBMISSION_ID] }),
        exportSubject: async () => ({ document: {}, submissionIds: [SUBMISSION_ID] }),
      },
      formsPdfSnapshotService: {
        ensureSnapshot: async () => ({
          bytes: Buffer.from('%PDF-1.4'),
          contentType: 'application/pdf',
          filename: 'snapshot.pdf',
        }),
      },
      formsAttachmentService: {
        readUpload: async () => ({
          bytes: Buffer.from('attachment'),
          contentType: 'text/plain',
          filename: 'attachment.txt',
        }),
      },
      formsAnonymizeService: {
        anonymize: async () => ({
          revisionsAnonymized: 1,
          submissionAnonymizedAt: new Date(0),
        }),
      },
    }
    if (mockTrustProxyDepth !== undefined) {
      services.rateLimiterService = { trustProxyDepth: mockTrustProxyDepth }
    }
    return {
      hasRegistration: (name: string) => Object.prototype.hasOwnProperty.call(services, name),
      resolve: (name: string) => services[name],
    }
  }),
}))

const originalTrustProxyDepthEnv = process.env.RATE_LIMIT_TRUST_PROXY_DEPTH

function resetGlobalRateLimiter() {
  const globals = globalThis as Record<string, unknown>
  delete globals.__openMercatoRateLimiterService__
  setRateLimiterResolver(null)
}

describe('resolveTrustedFormsClientIp', () => {
  beforeEach(() => {
    resetGlobalRateLimiter()
    delete process.env.RATE_LIMIT_TRUST_PROXY_DEPTH
  })

  afterAll(() => {
    resetGlobalRateLimiter()
    if (originalTrustProxyDepthEnv !== undefined) {
      process.env.RATE_LIMIT_TRUST_PROXY_DEPTH = originalTrustProxyDepthEnv
    } else {
      delete process.env.RATE_LIMIT_TRUST_PROXY_DEPTH
    }
  })

  it('returns null for forged X-Forwarded-For and X-Real-IP under default direct mode (depth=0)', () => {
    const xffReq = new NextRequest('https://app.example.test/api/forms/public/submissions/1/submit', {
      headers: { 'x-forwarded-for': '203.0.113.9' },
    })
    const multiHopReq = new NextRequest('https://app.example.test/api/forms/public/submissions/1/submit', {
      headers: { 'x-forwarded-for': '203.0.113.9, 198.51.100.8' },
    })
    const realIpReq = new NextRequest('https://app.example.test/api/forms/public/submissions/1/submit', {
      headers: { 'x-real-ip': '203.0.113.9' },
    })

    expect(resolveTrustedFormsClientIp(xffReq)).toBeNull()
    expect(resolveTrustedFormsClientIp(multiHopReq)).toBeNull()
    expect(resolveTrustedFormsClientIp(realIpReq)).toBeNull()
  })

  it('extracts the right-hand trusted proxy entry instead of a spoofed leftmost entry at depth=1', () => {
    const req = new NextRequest('https://app.example.test/api/forms/public/submissions/1/submit', {
      headers: { 'x-forwarded-for': '203.0.113.9, 198.51.100.8' },
    })

    expect(resolveTrustedFormsClientIp(req, { trustProxyDepth: 1 })).toBe('198.51.100.8')
  })

  it('extracts the Nth-from-last entry at depth=2 and returns null when the chain is too short', () => {
    const validReq = new NextRequest('https://app.example.test/api/forms/public/submissions/1/submit', {
      headers: { 'x-forwarded-for': '203.0.113.9, 198.51.100.8, 192.0.2.10' },
    })
    const shortReq = new NextRequest('https://app.example.test/api/forms/public/submissions/1/submit', {
      headers: { 'x-forwarded-for': '203.0.113.9' },
    })
    const realIpOnlyReq = new NextRequest('https://app.example.test/api/forms/public/submissions/1/submit', {
      headers: { 'x-real-ip': '198.51.100.8' },
    })

    expect(resolveTrustedFormsClientIp(validReq, { trustProxyDepth: 2 })).toBe('198.51.100.8')
    expect(resolveTrustedFormsClientIp(shortReq, { trustProxyDepth: 2 })).toBeNull()
    expect(resolveTrustedFormsClientIp(realIpOnlyReq, { trustProxyDepth: 2 })).toBeNull()
  })

  it('uses X-Real-IP only at depth=1 when X-Forwarded-For is absent, and returns null when absent', () => {
    const realIpReq = new NextRequest('https://app.example.test/api/forms/public/submissions/1/submit', {
      headers: { 'x-real-ip': '198.51.100.7' },
    })
    const noHeaderReq = new NextRequest('https://app.example.test/api/forms/public/submissions/1/submit')

    expect(resolveTrustedFormsClientIp(realIpReq, { trustProxyDepth: 1 })).toBe('198.51.100.7')
    expect(resolveTrustedFormsClientIp(noHeaderReq, { trustProxyDepth: 1 })).toBeNull()
  })

  it('returns null for unknown or invalid IP header tokens rather than storing non-IP strings', () => {
    for (const headerValue of [
      'unknown',
      '203.0.113.9, unknown',
      'not-an-ip',
      '203.0.113.8:99999',
      '[2001:db8::1]:99999',
      '[203.0.113.8]:443',
      'fe80::1%',
      'fe80::1%bad zone',
      '   ',
    ]) {
      const req = new NextRequest('https://app.example.test/api/forms/public/submissions/1/submit', {
        headers: { 'x-forwarded-for': headerValue },
      })
      expect(resolveTrustedFormsClientIp(req, { trustProxyDepth: 1 })).toBeNull()
    }

    const unknownRealIp = new NextRequest('https://app.example.test/api/forms/public/submissions/1/submit', {
      headers: { 'x-real-ip': 'unknown' },
    })
    expect(resolveTrustedFormsClientIp(unknownRealIp, { trustProxyDepth: 1 })).toBeNull()
  })

  it('preserves full IPv6 host addresses and normalizes optional proxy ports and zone IDs', () => {
    const ipv6Req = new NextRequest('https://app.example.test/api/forms/public/submissions/1/submit', {
      headers: { 'x-forwarded-for': '203.0.113.9, 2001:db8:1:2::cafe:1234' },
    })
    const bracketedIpv6Req = new NextRequest('https://app.example.test/api/forms/public/submissions/1/submit', {
      headers: { 'x-forwarded-for': '[2001:db8:1:2::cafe:1234]:443' },
    })
    const ipv4PortReq = new NextRequest('https://app.example.test/api/forms/public/submissions/1/submit', {
      headers: { 'x-forwarded-for': '198.51.100.8:54321' },
    })
    const zonedIpv6Req = new NextRequest('https://app.example.test/api/forms/public/submissions/1/submit', {
      headers: { 'x-forwarded-for': 'fe80::1%eth0' },
    })

    expect(resolveTrustedFormsClientIp(ipv6Req, { trustProxyDepth: 1 })).toBe('2001:db8:1:2::cafe:1234')
    expect(resolveTrustedFormsClientIp(bracketedIpv6Req, { trustProxyDepth: 1 })).toBe('2001:db8:1:2::cafe:1234')
    expect(resolveTrustedFormsClientIp(ipv4PortReq, { trustProxyDepth: 1 })).toBe('198.51.100.8')
    expect(resolveTrustedFormsClientIp(zonedIpv6Req, { trustProxyDepth: 1 })).toBe('fe80::1')
  })

  it('reads trustProxyDepth from the container rateLimiterService and falls back to RATE_LIMIT_TRUST_PROXY_DEPTH', () => {
    const req = new NextRequest('https://app.example.test/api/forms/public/submissions/1/submit', {
      headers: { 'x-forwarded-for': '203.0.113.9, 198.51.100.8' },
    })

    const containerWithDepth1 = {
      hasRegistration: (name: string) => name === 'rateLimiterService',
      resolve: () => ({ trustProxyDepth: 1 }),
    }
    expect(resolveTrustedFormsClientIp(req, { container: containerWithDepth1 })).toBe('198.51.100.8')

    process.env.RATE_LIMIT_TRUST_PROXY_DEPTH = '1'
    const containerWithoutLimiter = {
      hasRegistration: () => false,
      resolve: () => undefined,
    }
    expect(resolveTrustedFormsClientIp(req, { container: containerWithoutLimiter })).toBe('198.51.100.8')

    process.env.RATE_LIMIT_TRUST_PROXY_DEPTH = 'invalid'
    expect(resolveTrustedFormsClientIp(req, { container: containerWithoutLimiter })).toBeNull()
  })

  it('reports rate limiter resolver errors to telemetry and falls back safely', () => {
    const reportError = jest.fn()
    const runtime: TelemetryRuntime = {
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordHttpDuration: () => {},
      reportError,
      shutdown: async () => {},
    }
    registerTelemetryRuntime(runtime)
    const failure = new Error('rate limiter init failed')
    setRateLimiterResolver(() => {
      throw failure
    })

    try {
      const req = new NextRequest('https://app.example.test/api/forms/public/submissions/1/submit', {
        headers: { 'x-forwarded-for': '203.0.113.9' },
      })
      expect(resolveTrustedFormsClientIp(req)).toBeNull()
      expect(reportError).toHaveBeenCalledWith(failure, {
        module: 'forms',
        code: 'forms.trusted_client_ip_resolve_failed',
      })
    } finally {
      resetTelemetryRuntime()
      setRateLimiterResolver(null)
    }
  })
})

describe('buildSubmitMetadata', () => {
  beforeEach(() => {
    resetGlobalRateLimiter()
    delete process.env.RATE_LIMIT_TRUST_PROXY_DEPTH
  })

  afterAll(() => {
    resetGlobalRateLimiter()
    if (originalTrustProxyDepthEnv !== undefined) {
      process.env.RATE_LIMIT_TRUST_PROXY_DEPTH = originalTrustProxyDepthEnv
    } else {
      delete process.env.RATE_LIMIT_TRUST_PROXY_DEPTH
    }
  })

  it('stores ip: null in direct mode even when client sends X-Forwarded-For and body ip', () => {
    const req = new NextRequest('https://app.example.test/api/forms/public/submissions/1/submit', {
      headers: {
        'x-forwarded-for': '203.0.113.9',
        'user-agent': 'FormsTest/1.0',
      },
    })

    const metadata = buildSubmitMetadata(req, { ip: '198.51.100.1', locale: 'en' })

    expect(metadata.ip).toBeNull()
    expect(metadata.locale).toBe('en')
    expect(metadata.userAgent).toBe('FormsTest/1.0')
    expect(typeof metadata.serverSubmittedAt).toBe('string')
  })

  it('records the trusted proxy-appended IP at depth=1 and overrides forged leftmost and body values', () => {
    const req = new NextRequest('https://app.example.test/api/forms/public/submissions/1/submit', {
      headers: {
        'x-forwarded-for': '203.0.113.9, 198.51.100.8',
        'user-agent': 'FormsTest/1.0',
      },
    })

    const metadata = buildSubmitMetadata(
      req,
      { ip: '203.0.113.99', locale: 'de' },
      { trustProxyDepth: 1 },
    )

    expect(metadata.ip).toBe('198.51.100.8')
    expect(metadata.locale).toBe('de')
  })

  it('stores ip: null when the trusted proxy entry is unknown', () => {
    const req = new NextRequest('https://app.example.test/api/forms/public/submissions/1/submit', {
      headers: { 'x-forwarded-for': '203.0.113.9, unknown' },
    })

    const metadata = buildSubmitMetadata(req, null, { trustProxyDepth: 1 })
    expect(metadata.ip).toBeNull()
  })
})

const auditRoutes: Array<[string, (headers?: Record<string, string>) => Promise<Response>]> = [
  [
    'submission export',
    (headers) => exportSubmission(
      new NextRequest('https://app.example.test/api/forms/submissions/export', { headers }),
      { params: { submissionId: SUBMISSION_ID } },
    ),
  ],
  [
    'subject export',
    (headers) => exportSubject(
      new NextRequest('https://app.example.test/api/forms/subjects/customer/export', { headers }),
      { params: { subjectType: 'customer', subjectId: SUBJECT_ID } },
    ),
  ],
  [
    'submission PDF download',
    (headers) => downloadPdf(
      new NextRequest('https://app.example.test/api/forms/submissions/pdf', { headers }),
      { params: { submissionId: SUBMISSION_ID } },
    ),
  ],
  [
    'staff attachment download',
    (headers) => downloadAttachment(
      new NextRequest('https://app.example.test/api/forms/submissions/attachments', { headers }),
      { params: { submissionId: SUBMISSION_ID, attachmentId: ATTACHMENT_ID } },
    ),
  ],
  [
    'submission anonymize',
    (headers) => anonymize(
      new NextRequest('https://app.example.test/api/forms/submissions/anonymize', {
        method: 'POST',
        headers,
        body: JSON.stringify({ confirm: 'DELETE' }),
      }),
      { params: { submissionId: SUBMISSION_ID } },
    ),
  ],
]

describe.each(auditRoutes)('forms access-audit trusted IP on %s', (_routeName, callRoute) => {
  beforeEach(() => {
    jest.clearAllMocks()
    resetGlobalRateLimiter()
    delete process.env.RATE_LIMIT_TRUST_PROXY_DEPTH
    mockTrustProxyDepth = undefined
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
  })

  afterAll(() => {
    resetGlobalRateLimiter()
    if (originalTrustProxyDepthEnv !== undefined) {
      process.env.RATE_LIMIT_TRUST_PROXY_DEPTH = originalTrustProxyDepthEnv
    } else {
      delete process.env.RATE_LIMIT_TRUST_PROXY_DEPTH
    }
  })

  it('stores ip: null when X-Forwarded-For is spoofed under default depth=0', async () => {
    mockTrustProxyDepth = 0

    const response = await callRoute({ 'x-forwarded-for': '203.0.113.9' })

    expect(response.status).toBe(200)
    expect(mockAuditLog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ ip: null }),
    )
  })

  it('stores only the trusted right-hand IP at depth=1 instead of the spoofed leftmost entry', async () => {
    mockTrustProxyDepth = 1

    const response = await callRoute({ 'x-forwarded-for': '203.0.113.9, 198.51.100.8' })

    expect(response.status).toBe(200)
    expect(mockAuditLog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ ip: '198.51.100.8' }),
    )
  })

  it('stores ip: null when the trusted proxy entry is unknown or forwarding headers are absent', async () => {
    mockTrustProxyDepth = 1

    const unknownRes = await callRoute({ 'x-forwarded-for': '203.0.113.9, unknown' })
    expect(unknownRes.status).toBe(200)
    expect(mockAuditLog).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ ip: null }),
    )

    mockAuditLog.mockClear()

    const absentRes = await callRoute()
    expect(absentRes.status).toBe(200)
    expect(mockAuditLog).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ ip: null }),
    )
  })
})
