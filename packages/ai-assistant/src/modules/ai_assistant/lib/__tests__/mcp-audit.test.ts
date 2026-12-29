jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: () => mocked }
})

const reportErrorMock = jest.fn()
const recordTelemetryMetricMock = jest.fn().mockReturnValue(true)
const reportTelemetryErrorMock = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: reportErrorMock }),
  recordTelemetryMetric: (...args: unknown[]) => recordTelemetryMetricMock(...args),
  reportTelemetryError: (...args: unknown[]) => reportTelemetryErrorMock(...args),
}))

import {
  MCP_AUDIT_RESOURCE_KIND,
  MCP_AUDIT_WRITE_TIMEOUT_MS,
  MCP_TRANSPORT_AUTH_AUDIT_ACCESS_TYPE,
  MCP_TRANSPORT_AUTH_AUDIT_MAX_ATTEMPTS_PER_WINDOW,
  MCP_TRANSPORT_AUTH_AUDIT_RESOURCE_KIND,
  MCP_TRANSPORT_AUTH_AUDIT_RETRY_DELAY_MS,
  MCP_TRANSPORT_AUTH_REJECTION_METRIC_NAME,
  MCP_TRANSPORT_AUTH_REJECTION_METRIC_UNIT,
  buildMcpAuditAccessLogInput,
  buildMcpTransportAuthAuditAccessLogInput,
  createTransportAuthFailureRecorder,
  createTransportAuthRejectionLogger,
  MAX_AUDIT_ARG_KEYS,
  MAX_AUDIT_ARG_KEY_LENGTH,
  extractArgKeys,
  extractSafeApiKeyPrefix,
  logTransportAuthRejection,
  mapToolResultToAuditOutcome,
  recordMcpToolCall,
  recordMcpTransportAuthFailure,
  resetTransportAuthAuditStateForTests,
  resetTransportAuthRejectionLogStateForTests,
  resolveCorrelationId,
  type McpToolCallAuditEntry,
  type McpTransportAuthAuditEntry,
} from '../mcp-audit'

const loggerMock = jest
  .requireMock('@open-mercato/shared/lib/logger')
  .createLogger('test') as Record<'debug' | 'info' | 'warn' | 'error', jest.Mock>

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function makeEntry(overrides: Partial<McpToolCallAuditEntry> = {}): McpToolCallAuditEntry {
  return {
    toolName: 'customers.list_people',
    tenantId: '11111111-1111-4111-8111-111111111111',
    organizationId: '22222222-2222-4222-8222-222222222222',
    sessionUserId: null,
    apiKeySessionUserId: null,
    apiKeyCreatedBy: '33333333-3333-4333-8333-333333333333',
    channel: 'mcp',
    mcpServer: 'http',
    apiKeyId: 'key-1',
    sessionKeyId: null,
    principal: 'api_key',
    outcome: 'ok',
    durationMs: 42,
    isMutation: false,
    correlationId: 'corr-1',
    args: {
      query: 'secret-search-term',
      email: 'person@example.com',
      _sessionToken: 'sess_abcdef0123456789abcdef0123456789',
    },
    ...overrides,
  }
}

function makeContainer(service: unknown) {
  return {
    resolve<T>(name: string): T {
      if (name !== 'accessLogService') throw new Error(`[internal] unexpected ${name}`)
      if (service === undefined) throw new Error('[internal] not registered')
      return service as T
    },
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  resetTransportAuthRejectionLogStateForTests()
})

describe('extractArgKeys', () => {
  it('returns top-level keys without _sessionToken', () => {
    expect(extractArgKeys({ alpha: 1, beta: { nested: 2 }, _sessionToken: 'sess_x' })).toEqual(['alpha', 'beta'])
  })

  it('returns an empty list for non-object input', () => {
    expect(extractArgKeys(null)).toEqual([])
    expect(extractArgKeys('text')).toEqual([])
    expect(extractArgKeys([1, 2])).toEqual([])
  })

  it('caps the number and length of recorded keys', () => {
    const manyKeys = Object.fromEntries(Array.from({ length: 1000 }, (_, index) => [`key${index}`, index]))
    expect(extractArgKeys(manyKeys)).toHaveLength(MAX_AUDIT_ARG_KEYS)
    expect(extractArgKeys({ [`k${'x'.repeat(5000)}`]: 1 })[0]).toHaveLength(MAX_AUDIT_ARG_KEY_LENGTH)
  })
})

describe('resolveCorrelationId', () => {
  it('accepts a safe header value', () => {
    expect(resolveCorrelationId('req-abc_1.2:3')).toBe('req-abc_1.2:3')
  })

  it('generates a uuid for missing, empty, oversized, or unsafe values', () => {
    expect(resolveCorrelationId(undefined)).toMatch(UUID_PATTERN)
    expect(resolveCorrelationId(null)).toMatch(UUID_PATTERN)
    expect(resolveCorrelationId('   ')).toMatch(UUID_PATTERN)
    expect(resolveCorrelationId('a'.repeat(129))).toMatch(UUID_PATTERN)
    expect(resolveCorrelationId('bad value\n')).toMatch(UUID_PATTERN)
    expect(resolveCorrelationId('<script>')).toMatch(UUID_PATTERN)
  })

  it('accepts a value at the 128 character limit', () => {
    const value = 'b'.repeat(128)
    expect(resolveCorrelationId(value)).toBe(value)
  })
})

describe('mapToolResultToAuditOutcome', () => {
  it('maps success to ok', () => {
    expect(mapToolResultToAuditOutcome({ success: true, result: {} })).toBe('ok')
  })

  it('maps known error codes', () => {
    expect(mapToolResultToAuditOutcome({ success: false, errorCode: 'UNAUTHORIZED' })).toBe('denied')
    expect(mapToolResultToAuditOutcome({ success: false, errorCode: 'NOT_FOUND' })).toBe('denied')
    expect(mapToolResultToAuditOutcome({ success: false, errorCode: 'VALIDATION_ERROR' })).toBe('invalid_input')
    expect(mapToolResultToAuditOutcome({ success: false, errorCode: 'EXECUTION_ERROR' })).toBe('error')
  })

  it('maps the external-runtime refusal codes', () => {
    expect(mapToolResultToAuditOutcome({ success: false, errorCode: 'NOT_EXPOSED' })).toBe('denied')
    expect(mapToolResultToAuditOutcome({ success: false, errorCode: 'SUBJECT_MISMATCH' })).toBe('denied')
    expect(mapToolResultToAuditOutcome({ success: false, errorCode: 'MUTATION_NOT_ALLOWED' })).toBe('mutation_denied')
  })

  it('falls back to error when no code is present', () => {
    expect(mapToolResultToAuditOutcome({ success: false })).toBe('error')
  })

  it('maps a pending approval result', () => {
    expect(mapToolResultToAuditOutcome({ success: false, pendingApproval: { pendingActionId: 'pa-1', expiresAt: '2030-01-01T00:00:00Z' } })).toBe('pending_approval')
  })
})

describe('buildMcpAuditAccessLogInput', () => {
  it('never includes argument values', () => {
    const input = buildMcpAuditAccessLogInput(makeEntry())
    const serialized = JSON.stringify(input)
    expect(serialized).not.toContain('secret-search-term')
    expect(serialized).not.toContain('person@example.com')
    expect(serialized).not.toContain('sess_abcdef')
    expect(serialized).not.toContain('_sessionToken')
    expect(input.context.argKeys).toEqual(['query', 'email'])
  })

  it('builds the access log row shape', () => {
    const input = buildMcpAuditAccessLogInput(makeEntry())
    expect(input).toMatchObject({
      resourceKind: MCP_AUDIT_RESOURCE_KIND,
      resourceId: 'customers.list_people',
      accessType: 'call',
      actorUserId: '33333333-3333-4333-8333-333333333333',
    })
    expect(input.context).toMatchObject({
      channel: 'mcp',
      mcpServer: 'http',
      principal: 'api_key',
      outcome: 'ok',
      durationMs: 42,
      correlationId: 'corr-1',
    })
  })

  it('prefers the session user, then the api key session user', () => {
    expect(
      buildMcpAuditAccessLogInput(makeEntry({ sessionUserId: 'user-a', apiKeySessionUserId: 'user-b' })).actorUserId,
    ).toBe('user-a')
    expect(buildMcpAuditAccessLogInput(makeEntry({ apiKeySessionUserId: 'user-b' })).actorUserId).toBe('user-b')
  })

  it('records an external-runtime call with its channel, principal and run id', () => {
    const input = buildMcpAuditAccessLogInput(
      makeEntry({
        channel: 'external-runtime',
        principal: 'external_runtime',
        mcpServer: null,
        apiKeyId: null,
        apiKeyCreatedBy: null,
        sessionUserId: 'agent-principal-1',
        agentRunId: 'run-1',
        outcome: 'denied',
        errorCode: 'SUBJECT_MISMATCH',
        args: { personId: 'p-1' },
      }),
    )
    expect(input.actorUserId).toBe('agent-principal-1')
    expect(input.context).toMatchObject({
      channel: 'external-runtime',
      principal: 'external_runtime',
      mcpServer: null,
      agentRunId: 'run-1',
      outcome: 'denied',
      errorCode: 'SUBJECT_MISMATCH',
      argKeys: ['personId'],
    })
    expect(JSON.stringify(input)).not.toContain('p-1')
  })
})

describe('recordMcpToolCall', () => {
  it('writes one row with keys only', async () => {
    const log = jest.fn().mockResolvedValue({ id: 'row-1' })
    await recordMcpToolCall(makeContainer({ log }), makeEntry())
    expect(log).toHaveBeenCalledTimes(1)
    const payload = JSON.stringify(log.mock.calls[0][0])
    expect(payload).not.toContain('secret-search-term')
    expect(payload).not.toContain('sess_abcdef')
    expect(loggerMock.warn).not.toHaveBeenCalled()
  })

  it('does not throw when the service is missing', async () => {
    await expect(recordMcpToolCall(makeContainer(undefined), makeEntry())).resolves.toBeUndefined()
    await expect(recordMcpToolCall(undefined, makeEntry())).resolves.toBeUndefined()
    expect(loggerMock.warn).toHaveBeenCalled()
  })

  it('does not throw and warns when the service throws', async () => {
    const log = jest.fn().mockRejectedValue(new Error('db down'))
    await expect(recordMcpToolCall(makeContainer({ log }), makeEntry())).resolves.toBeUndefined()
    expect(loggerMock.warn).toHaveBeenCalledWith(
      'MCP tool-call audit write failed',
      expect.objectContaining({ correlationId: 'corr-1' }),
    )
    expect(reportErrorMock).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ code: 'ai_assistant.mcp_audit_write_failed' }),
    )
  })

  it('does not throw when the service throws synchronously', async () => {
    const log = jest.fn(() => {
      throw new Error('sync failure')
    })
    await expect(recordMcpToolCall(makeContainer({ log }), makeEntry())).resolves.toBeUndefined()
    expect(loggerMock.warn).toHaveBeenCalled()
  })

  describe('with fake timers', () => {
    beforeEach(() => {
      jest.useFakeTimers()
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    it('abandons a slow write after the bound', async () => {
      const log = jest.fn(() => new Promise<never>(() => undefined))
      const pending = recordMcpToolCall(makeContainer({ log }), makeEntry())
      await jest.advanceTimersByTimeAsync(MCP_AUDIT_WRITE_TIMEOUT_MS)
      await expect(pending).resolves.toBeUndefined()
      expect(loggerMock.warn).toHaveBeenCalledWith(
        'MCP tool-call audit write abandoned after timeout',
        expect.objectContaining({ correlationId: 'corr-1', timeoutMs: MCP_AUDIT_WRITE_TIMEOUT_MS }),
      )
    })
  })
})

function makeTransportAuthEntry(
  overrides: Partial<McpTransportAuthAuditEntry> = {},
): McpTransportAuthAuditEntry {
  return {
    tenantId: '11111111-1111-4111-8111-111111111111',
    organizationId: '22222222-2222-4222-8222-222222222222',
    apiKeyId: 'key-1',
    apiKeySessionUserId: null,
    apiKeyCreatedBy: '33333333-3333-4333-8333-333333333333',
    reason: 'session_token_invalid',
    correlationId: 'corr-transport-1',
    mcpServer: 'http',
    ...overrides,
  }
}

describe('extractSafeApiKeyPrefix', () => {
  it('returns only the stored prefix for a generated-shape secret', () => {
    expect(extractSafeApiKeyPrefix(`omk_a1b2c3d4.${'ab'.repeat(24)}`)).toBe('omk_a1b2c3d4')
  })

  it.each(['a', 'a'.repeat(47), 'a'.repeat(49), 'g'.repeat(48), 'A'.repeat(48)])(
    'omits the prefix for a malformed body (%s)',
    (body) => {
      expect(extractSafeApiKeyPrefix(`omk_a1b2c3d4.${body}`)).toBeNull()
    },
  )

  it('returns null for malformed, uppercase, short, or dot-less values', () => {
    expect(extractSafeApiKeyPrefix(undefined)).toBeNull()
    expect(extractSafeApiKeyPrefix(null)).toBeNull()
    expect(extractSafeApiKeyPrefix('')).toBeNull()
    expect(extractSafeApiKeyPrefix('omk_a1b2c3d4')).toBeNull()
    expect(extractSafeApiKeyPrefix('omk_a1b2c3d4.')).toBeNull()
    expect(extractSafeApiKeyPrefix(`omk_A1B2C3D4.${'a'.repeat(48)}`)).toBeNull()
    expect(extractSafeApiKeyPrefix('omk_test.secret')).toBeNull()
    expect(extractSafeApiKeyPrefix('omk_a1b2c3d4_notadot')).toBeNull()
    expect(extractSafeApiKeyPrefix('arbitrary-secret-value')).toBeNull()
  })
})

describe('recordMcpTransportAuthFailure', () => {
  it('builds a tenant-scoped transport auth audit row with suppressedCount', () => {
    const input = buildMcpTransportAuthAuditAccessLogInput(makeTransportAuthEntry())
    expect(input).toEqual({
      tenantId: '11111111-1111-4111-8111-111111111111',
      organizationId: '22222222-2222-4222-8222-222222222222',
      actorUserId: '33333333-3333-4333-8333-333333333333',
      resourceKind: MCP_TRANSPORT_AUTH_AUDIT_RESOURCE_KIND,
      resourceId: 'key-1',
      accessType: MCP_TRANSPORT_AUTH_AUDIT_ACCESS_TYPE,
      context: {
        channel: 'mcp',
        mcpServer: 'http',
        apiKeyId: 'key-1',
        principal: 'api_key',
        outcome: 'denied',
        reason: 'session_token_invalid',
        correlationId: 'corr-transport-1',
        suppressedCount: 0,
      },
    })

    const inactive = buildMcpTransportAuthAuditAccessLogInput(
      makeTransportAuthEntry({ reason: 'tenant_inactive', suppressedCount: 4 }),
    )
    expect(inactive.context).toMatchObject({
      reason: 'tenant_inactive',
      suppressedCount: 4,
    })
  })

  it('writes one row and increments the telemetry counter without throwing', async () => {
    const log = jest.fn().mockResolvedValue({ id: 'row-1' })
    await recordMcpTransportAuthFailure(makeContainer({ log }), makeTransportAuthEntry())
    expect(log).toHaveBeenCalledTimes(1)
    expect(recordTelemetryMetricMock).toHaveBeenCalledWith({
      kind: 'counter',
      name: MCP_TRANSPORT_AUTH_REJECTION_METRIC_NAME,
      value: 1,
      unit: MCP_TRANSPORT_AUTH_REJECTION_METRIC_UNIT,
      labels: { reason: 'session_token_invalid', server: 'http' },
    })
    expect(loggerMock.warn).not.toHaveBeenCalled()
  })

  it('collapses repeated DB writes within a window while incrementing the metric on every rejection', async () => {
    const log = jest.fn().mockResolvedValue({ id: 'row-1' })
    const container = makeContainer({ log })
    await recordMcpTransportAuthFailure(container, makeTransportAuthEntry({ reason: 'tenant_inactive', correlationId: 'corr-1' }))
    await recordMcpTransportAuthFailure(container, makeTransportAuthEntry({ reason: 'tenant_inactive', correlationId: 'corr-2' }))
    await recordMcpTransportAuthFailure(container, makeTransportAuthEntry({ reason: 'tenant_inactive', correlationId: 'corr-3' }))

    expect(log).toHaveBeenCalledTimes(1)
    expect(log.mock.calls[0][0].context).toMatchObject({
      reason: 'tenant_inactive',
      correlationId: 'corr-1',
      suppressedCount: 0,
    })
    expect(recordTelemetryMetricMock).toHaveBeenCalledTimes(3)

    resetTransportAuthAuditStateForTests()
    await recordMcpTransportAuthFailure(container, makeTransportAuthEntry({ reason: 'tenant_inactive', correlationId: 'corr-4' }))
    expect(log).toHaveBeenCalledTimes(2)
  })

  it('does not throw when accessLogService is unavailable or throws', async () => {
    await expect(
      recordMcpTransportAuthFailure(makeContainer(undefined), makeTransportAuthEntry({ apiKeyId: 'key-missing-svc' })),
    ).resolves.toBeUndefined()
    expect(loggerMock.warn).toHaveBeenCalledWith(
      'MCP transport auth audit row dropped: accessLogService unavailable',
      expect.objectContaining({ correlationId: 'corr-transport-1', reason: 'session_token_invalid', suppressedCount: 0 }),
    )

    const log = jest.fn().mockRejectedValue(new Error('db down'))
    await expect(
      recordMcpTransportAuthFailure(makeContainer({ log }), makeTransportAuthEntry({ apiKeyId: 'key-write-fail' })),
    ).resolves.toBeUndefined()
    expect(loggerMock.warn).toHaveBeenCalledWith(
      'MCP transport auth audit write failed',
      expect.objectContaining({ correlationId: 'corr-transport-1', reason: 'session_token_invalid', suppressedCount: 0 }),
    )
    expect(reportErrorMock).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ code: 'ai_assistant.mcp_transport_auth_audit_write_failed' }),
    )
  })

  describe('createTransportAuthFailureRecorder', () => {
    it('rate-limits DB writes per (mcpServer, reason, apiKeyId) and reports suppressedCount on the next window', async () => {
      let now = 1_000_000
      const log = jest.fn().mockResolvedValue({ id: 'row-1' })
      const container = makeContainer({ log })
      const metricCalls: Array<{ reason: string; mcpServer: string }> = []
      const recorder = createTransportAuthFailureRecorder({
        windowMs: 60_000,
        now: () => now,
        onMetric: (reason, mcpServer) => metricCalls.push({ reason, mcpServer }),
      })

      // First failure writes a DB row
      await expect(
        recorder.record(container, makeTransportAuthEntry({ reason: 'tenant_inactive', apiKeyId: 'key-1', correlationId: 'corr-1' })),
      ).resolves.toBe(true)

      // Burst inside window is suppressed for DB writes, but metric still increments
      now += 5_000
      await expect(
        recorder.record(container, makeTransportAuthEntry({ reason: 'tenant_inactive', apiKeyId: 'key-1', correlationId: 'corr-2' })),
      ).resolves.toBe(false)
      now += 10_000
      await expect(
        recorder.record(container, makeTransportAuthEntry({ reason: 'tenant_inactive', apiKeyId: 'key-1', correlationId: 'corr-3' })),
      ).resolves.toBe(false)

      // Different reason or different apiKeyId gets its own bucket
      await expect(
        recorder.record(container, makeTransportAuthEntry({ reason: 'session_token_invalid', apiKeyId: 'key-1', correlationId: 'corr-4' })),
      ).resolves.toBe(true)
      await expect(
        recorder.record(container, makeTransportAuthEntry({ reason: 'tenant_inactive', apiKeyId: 'key-2', correlationId: 'corr-5' })),
      ).resolves.toBe(true)

      expect(log).toHaveBeenCalledTimes(3)
      expect(log.mock.calls[0][0].context).toMatchObject({
        reason: 'tenant_inactive',
        apiKeyId: 'key-1',
        correlationId: 'corr-1',
        suppressedCount: 0,
      })

      // Next window writes one row carrying suppressedCount = 2
      now += 60_000
      await expect(
        recorder.record(container, makeTransportAuthEntry({ reason: 'tenant_inactive', apiKeyId: 'key-1', correlationId: 'corr-6' })),
      ).resolves.toBe(true)

      expect(log).toHaveBeenCalledTimes(4)
      expect(log.mock.calls[3][0].context).toMatchObject({
        reason: 'tenant_inactive',
        apiKeyId: 'key-1',
        correlationId: 'corr-6',
        suppressedCount: 2,
      })
      expect(metricCalls).toHaveLength(6)
    })

    it('enforces the maxKeys bound on rate-limit buckets', async () => {
      const log = jest.fn().mockResolvedValue({ id: 'row-1' })
      const container = makeContainer({ log })
      const recorder = createTransportAuthFailureRecorder({
        windowMs: 60_000,
        maxKeys: 2,
        now: () => 1_000_000,
        onMetric: () => undefined,
      })

      await recorder.record(container, makeTransportAuthEntry({ apiKeyId: 'key-a' }))
      await recorder.record(container, makeTransportAuthEntry({ apiKeyId: 'key-b' }))
      await recorder.record(container, makeTransportAuthEntry({ apiKeyId: 'key-c' }))

      expect(recorder.size()).toBe(2)
      expect(log).toHaveBeenCalledTimes(3)
    })

    it('recovers within the same window after AccessLogService.log returns null (dropped write) without flooding during cooldown', async () => {
      let now = 1_000_000
      const log = jest
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 'row-recovered' })
      const container = makeContainer({ log })
      const recorder = createTransportAuthFailureRecorder({
        windowMs: 60_000,
        retryDelayMs: MCP_TRANSPORT_AUTH_AUDIT_RETRY_DELAY_MS,
        now: () => now,
        onMetric: () => undefined,
      })

      // First attempt is refused/dropped by AccessLogService pending-write tracker (returns null)
      await expect(
        recorder.record(container, makeTransportAuthEntry({ reason: 'tenant_inactive', correlationId: 'corr-drop-1' })),
      ).resolves.toBe(false)
      expect(log).toHaveBeenCalledTimes(1)
      expect(loggerMock.warn).toHaveBeenCalledWith(
        'MCP transport auth audit row dropped: accessLogService refused write',
        expect.objectContaining({ correlationId: 'corr-drop-1', reason: 'tenant_inactive', suppressedCount: 0 }),
      )

      // Burst inside the retry cooldown stays suppressed (no tight retry loop)
      now += 1_000
      await expect(
        recorder.record(container, makeTransportAuthEntry({ reason: 'tenant_inactive', correlationId: 'corr-drop-2' })),
      ).resolves.toBe(false)
      expect(log).toHaveBeenCalledTimes(1)

      // Capacity returns after retry cooldown, still inside the same 60s window
      now += MCP_TRANSPORT_AUTH_AUDIT_RETRY_DELAY_MS
      await expect(
        recorder.record(container, makeTransportAuthEntry({ reason: 'tenant_inactive', correlationId: 'corr-recover' })),
      ).resolves.toBe(true)
      expect(log).toHaveBeenCalledTimes(2)
      expect(log.mock.calls[1][0].context).toMatchObject({
        reason: 'tenant_inactive',
        correlationId: 'corr-recover',
        // 1 dropped write + 1 rejection suppressed during cooldown
        suppressedCount: 2,
      })

      // Once confirmed, further rejections in the 60s window are suppressed normally
      now += 10_000
      await expect(
        recorder.record(container, makeTransportAuthEntry({ reason: 'tenant_inactive', correlationId: 'corr-after-confirm' })),
      ).resolves.toBe(false)
      expect(log).toHaveBeenCalledTimes(2)
    })

    it('recovers within the same window after a thrown write and bounds retries per window on persistent failure', async () => {
      let now = 2_000_000
      const log = jest
        .fn()
        .mockRejectedValueOnce(new Error('transient db outage'))
        .mockResolvedValueOnce({ id: 'row-after-throw' })
      const container = makeContainer({ log })
      const recorder = createTransportAuthFailureRecorder({
        windowMs: 60_000,
        retryDelayMs: 5_000,
        maxAttemptsPerWindow: MCP_TRANSPORT_AUTH_AUDIT_MAX_ATTEMPTS_PER_WINDOW,
        now: () => now,
        onMetric: () => undefined,
      })

      await expect(
        recorder.record(container, makeTransportAuthEntry({ apiKeyId: 'key-throw', correlationId: 'corr-throw-1' })),
      ).resolves.toBe(false)
      expect(log).toHaveBeenCalledTimes(1)

      now += 5_000
      await expect(
        recorder.record(container, makeTransportAuthEntry({ apiKeyId: 'key-throw', correlationId: 'corr-throw-2' })),
      ).resolves.toBe(true)
      expect(log).toHaveBeenCalledTimes(2)
      expect(log.mock.calls[1][0].context).toMatchObject({
        correlationId: 'corr-throw-2',
        suppressedCount: 1,
      })

      // Persistent failure stops retrying after maxAttemptsPerWindow until the 60s window rolls over
      const alwaysNullLog = jest.fn().mockResolvedValue(null)
      const failingContainer = makeContainer({ log: alwaysNullLog })
      now = 3_000_000
      for (let attempt = 0; attempt < MCP_TRANSPORT_AUTH_AUDIT_MAX_ATTEMPTS_PER_WINDOW; attempt += 1) {
        await expect(
          recorder.record(failingContainer, makeTransportAuthEntry({ apiKeyId: 'key-down', correlationId: `corr-down-${attempt}` })),
        ).resolves.toBe(false)
        now += 5_000
      }
      expect(alwaysNullLog).toHaveBeenCalledTimes(MCP_TRANSPORT_AUTH_AUDIT_MAX_ATTEMPTS_PER_WINDOW)

      // Additional rejections inside the same 60s window are suppressed even after retryDelayMs
      now += 10_000
      await expect(
        recorder.record(failingContainer, makeTransportAuthEntry({ apiKeyId: 'key-down', correlationId: 'corr-down-capped' })),
      ).resolves.toBe(false)
      expect(alwaysNullLog).toHaveBeenCalledTimes(MCP_TRANSPORT_AUTH_AUDIT_MAX_ATTEMPTS_PER_WINDOW)

      // Once the 60s window expires, retries resume carrying all prior unpersisted rejections
      now = 3_060_000
      alwaysNullLog.mockResolvedValueOnce({ id: 'row-next-window' })
      await expect(
        recorder.record(failingContainer, makeTransportAuthEntry({ apiKeyId: 'key-down', correlationId: 'corr-down-next-window' })),
      ).resolves.toBe(true)
      expect(alwaysNullLog).toHaveBeenCalledTimes(MCP_TRANSPORT_AUTH_AUDIT_MAX_ATTEMPTS_PER_WINDOW + 1)
      expect(alwaysNullLog.mock.calls[MCP_TRANSPORT_AUTH_AUDIT_MAX_ATTEMPTS_PER_WINDOW][0].context).toMatchObject({
        correlationId: 'corr-down-next-window',
        suppressedCount: MCP_TRANSPORT_AUTH_AUDIT_MAX_ATTEMPTS_PER_WINDOW + 1,
      })
    })

    it('never admits parallel duplicate writes while an initial or recovery write is in flight', async () => {
      let now = 4_000_000
      let resolveFirst!: (value: unknown) => void
      let resolveSecond!: (value: unknown) => void
      const log = jest
        .fn()
        .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve }))
        .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve }))
      const container = makeContainer({ log })
      const recorder = createTransportAuthFailureRecorder({
        windowMs: 60_000,
        retryDelayMs: 5_000,
        now: () => now,
        onMetric: () => undefined,
      })

      const firstPromise = recorder.record(
        container,
        makeTransportAuthEntry({ apiKeyId: 'key-parallel', correlationId: 'corr-p1' }),
      )
      // Concurrent rejection while first write is in flight must be suppressed without calling log again
      await expect(
        recorder.record(container, makeTransportAuthEntry({ apiKeyId: 'key-parallel', correlationId: 'corr-p2' })),
      ).resolves.toBe(false)
      expect(log).toHaveBeenCalledTimes(1)

      // First write settles as dropped (null)
      resolveFirst(null)
      await expect(firstPromise).resolves.toBe(false)

      // After retry delay, recovery write starts and also blocks concurrent duplicates
      now += 5_000
      const recoveryPromise = recorder.record(
        container,
        makeTransportAuthEntry({ apiKeyId: 'key-parallel', correlationId: 'corr-p3' }),
      )
      await expect(
        recorder.record(container, makeTransportAuthEntry({ apiKeyId: 'key-parallel', correlationId: 'corr-p4' })),
      ).resolves.toBe(false)
      expect(log).toHaveBeenCalledTimes(2)
      expect(log.mock.calls[1][0].context).toMatchObject({
        correlationId: 'corr-p3',
        // corr-p1 (dropped) + corr-p2 (suppressed while corr-p1 was in flight)
        suppressedCount: 2,
      })

      resolveSecond({ id: 'row-parallel-recovered' })
      await expect(recoveryPromise).resolves.toBe(true)

      // corr-p4 (suppressed while corr-p3 was in flight) is carried into the next 60s window
      now += 60_000
      log.mockResolvedValueOnce({ id: 'row-next' })
      await expect(
        recorder.record(container, makeTransportAuthEntry({ apiKeyId: 'key-parallel', correlationId: 'corr-p5' })),
      ).resolves.toBe(true)
      expect(log.mock.calls[2][0].context).toMatchObject({
        correlationId: 'corr-p5',
        suppressedCount: 1,
      })
    })
  })

  describe('with fake timers', () => {
    beforeEach(() => {
      jest.useFakeTimers()
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    it('abandons a slow transport auth write after the bound and holds the window without retrying', async () => {
      let now = 5_000_000
      let rejectSlowWrite!: (error: Error) => void
      const log = jest.fn(() => new Promise<never>((_resolve, reject) => { rejectSlowWrite = reject }))
      const container = makeContainer({ log })
      const recorder = createTransportAuthFailureRecorder({
        windowMs: 60_000,
        retryDelayMs: 5_000,
        now: () => now,
        onMetric: () => undefined,
      })

      const pending = recorder.record(container, makeTransportAuthEntry({ apiKeyId: 'key-timeout' }))
      await jest.advanceTimersByTimeAsync(MCP_AUDIT_WRITE_TIMEOUT_MS)
      await expect(pending).resolves.toBe(false)
      expect(loggerMock.warn).toHaveBeenCalledWith(
        'MCP transport auth audit write abandoned after timeout',
        expect.objectContaining({
          correlationId: 'corr-transport-1',
          reason: 'session_token_invalid',
          suppressedCount: 0,
          timeoutMs: MCP_AUDIT_WRITE_TIMEOUT_MS,
        }),
      )

      // Late rejection of the timed-out write must not trigger an unhandled rejection
      rejectSlowWrite(new Error('late timeout rejection'))
      await Promise.resolve()

      // Timeout is not a definitive failure — keep the 60s window closed past retryDelayMs
      now += 10_000
      await expect(
        recorder.record(container, makeTransportAuthEntry({ apiKeyId: 'key-timeout', correlationId: 'corr-after-timeout' })),
      ).resolves.toBe(false)
      expect(log).toHaveBeenCalledTimes(1)
    })
  })
})

describe('createTransportAuthRejectionLogger / logTransportAuthRejection', () => {
  it('collapses bursts per reason and address within a window and reports suppressedCount on the next window', () => {
    let now = 1_000_000
    const warnCalls: Array<{ message: string; payload: unknown }> = []
    const metricCalls: Array<{ reason: string; mcpServer: string }> = []
    const rateLimited = createTransportAuthRejectionLogger({
      windowMs: 60_000,
      now: () => now,
      onWarn: (message, payload) => warnCalls.push({ message, payload }),
      onMetric: (reason, mcpServer) => metricCalls.push({ reason, mcpServer }),
    })

    // First rejection emits a warn line
    expect(
      rateLimited.log({
        reason: 'invalid_or_expired',
        keyPrefix: 'omk_deadbeef',
        remoteAddress: '10.0.0.1',
        correlationId: 'corr-1',
        mcpServer: 'http',
      }),
    ).toBe(true)

    // Subsequent rejections inside the 60s window are collapsed into the bucket
    now += 5_000
    expect(
      rateLimited.log({
        reason: 'invalid_or_expired',
        keyPrefix: 'omk_deadbeef',
        remoteAddress: '10.0.0.1',
        correlationId: 'corr-2',
        mcpServer: 'http',
      }),
    ).toBe(false)
    now += 10_000
    expect(
      rateLimited.log({
        reason: 'invalid_or_expired',
        keyPrefix: 'omk_deadbeef',
        remoteAddress: '10.0.0.1',
        correlationId: 'corr-3',
        mcpServer: 'http',
      }),
    ).toBe(false)

    // Different reason or different remote address gets its own bucket
    expect(
      rateLimited.log({
        reason: 'api_key_missing',
        keyPrefix: null,
        remoteAddress: '10.0.0.1',
        correlationId: 'corr-4',
        mcpServer: 'http',
      }),
    ).toBe(true)
    expect(
      rateLimited.log({
        reason: 'invalid_or_expired',
        keyPrefix: null,
        remoteAddress: '10.0.0.2',
        correlationId: 'corr-5',
        mcpServer: 'http',
      }),
    ).toBe(true)

    expect(warnCalls).toHaveLength(3)
    expect(warnCalls[0].payload).toEqual({
      reason: 'invalid_or_expired',
      mcpServer: 'http',
      keyPrefix: 'omk_deadbeef',
      remoteAddress: '10.0.0.1',
      correlationId: 'corr-1',
      suppressedCount: 0,
    })

    // After the window elapses, the next rejection logs with suppressedCount = 2
    now += 60_000
    expect(
      rateLimited.log({
        reason: 'invalid_or_expired',
        keyPrefix: 'omk_deadbeef',
        remoteAddress: '10.0.0.1',
        correlationId: 'corr-6',
        mcpServer: 'http',
      }),
    ).toBe(true)

    expect(warnCalls).toHaveLength(4)
    expect(warnCalls[3].payload).toEqual({
      reason: 'invalid_or_expired',
      mcpServer: 'http',
      keyPrefix: 'omk_deadbeef',
      remoteAddress: '10.0.0.1',
      correlationId: 'corr-6',
      suppressedCount: 2,
    })
    // Every rejection increments the telemetry counter even when the log line is suppressed
    expect(metricCalls).toHaveLength(6)
  })

  it('drops malformed keyPrefix values and enforces the maxKeys bound', () => {
    const warnCalls: Array<Record<string, unknown>> = []
    const rateLimited = createTransportAuthRejectionLogger({
      windowMs: 60_000,
      maxKeys: 2,
      now: () => 1_000_000,
      onWarn: (_message, payload) => warnCalls.push(payload),
      onMetric: () => undefined,
    })

    rateLimited.log({
      reason: 'invalid_or_expired',
      keyPrefix: 'omk_deadbeef.leaked-secret',
      remoteAddress: '10.0.0.1',
      correlationId: 'corr-a',
    })
    rateLimited.log({
      reason: 'invalid_or_expired',
      keyPrefix: 'not-a-prefix',
      remoteAddress: '10.0.0.2',
      correlationId: 'corr-b',
    })
    rateLimited.log({
      reason: 'invalid_or_expired',
      keyPrefix: 'omk_1234abcd',
      remoteAddress: '10.0.0.3',
      correlationId: 'corr-c',
    })

    expect(rateLimited.size()).toBe(2)
    expect(warnCalls[0].keyPrefix).toBeNull()
    expect(JSON.stringify(warnCalls[0])).not.toContain('leaked-secret')
    expect(warnCalls[1].keyPrefix).toBeNull()
    expect(JSON.stringify(warnCalls[1])).not.toContain('not-a-prefix')
    expect(warnCalls[2].keyPrefix).toBe('omk_1234abcd')
  })

  it('emits through the default logger and records telemetry', () => {
    logTransportAuthRejection({
      reason: 'throttled',
      keyPrefix: 'omk_01234567',
      remoteAddress: '127.0.0.1',
      correlationId: 'corr-default-1',
      mcpServer: 'http',
    })

    expect(loggerMock.warn).toHaveBeenCalledWith(
      'MCP transport authentication rejected',
      expect.objectContaining({
        reason: 'throttled',
        mcpServer: 'http',
        keyPrefix: 'omk_01234567',
        remoteAddress: '127.0.0.1',
        correlationId: 'corr-default-1',
        suppressedCount: 0,
      }),
    )
    expect(recordTelemetryMetricMock).toHaveBeenCalledWith({
      kind: 'counter',
      name: MCP_TRANSPORT_AUTH_REJECTION_METRIC_NAME,
      value: 1,
      unit: MCP_TRANSPORT_AUTH_REJECTION_METRIC_UNIT,
      labels: { reason: 'throttled', server: 'http' },
    })
  })
})
