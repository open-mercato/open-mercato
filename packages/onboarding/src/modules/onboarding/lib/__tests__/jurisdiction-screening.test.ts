const mockLoadDictionary = jest.fn()
const mockEmitOnboardingEvent = jest.fn()
const mockReportError = jest.fn()
const mockLoggerWarn = jest.fn()
const mockLoggerError = jest.fn()

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  loadDictionary: (...args: unknown[]) => mockLoadDictionary(...args),
}))

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({
    child: () => ({
      warn: (...args: unknown[]) => mockLoggerWarn(...args),
      error: (...args: unknown[]) => mockLoggerError(...args),
      info: jest.fn(),
      debug: jest.fn(),
    }),
  }),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  getTelemetryRuntime: () => ({
    reportError: (...args: unknown[]) => mockReportError(...args),
  }),
}))

jest.mock('../../events', () => ({
  emitOnboardingEvent: (...args: unknown[]) => mockEmitOnboardingEvent(...args),
}))

import {
  DEFAULT_JURISDICTION_BLOCKED_KEY,
  DEFAULT_JURISDICTION_BLOCKED_MESSAGE,
  DEFAULT_JURISDICTION_UNAVAILABLE_KEY,
  DEFAULT_JURISDICTION_UNAVAILABLE_MESSAGE,
  JURISDICTION_NOTICE_DICTIONARY_FAILED_CODE,
  evaluateJurisdictionScreening,
  extractNormalizedEmailDomain,
  parseJurisdictionRules,
  screenOnboardingJurisdiction,
} from '../jurisdiction-screening'

describe('jurisdiction screening rules and evaluation', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockLoadDictionary.mockResolvedValue({
      [DEFAULT_JURISDICTION_BLOCKED_KEY]: DEFAULT_JURISDICTION_BLOCKED_MESSAGE,
      [DEFAULT_JURISDICTION_UNAVAILABLE_KEY]: DEFAULT_JURISDICTION_UNAVAILABLE_MESSAGE,
    })
    mockEmitOnboardingEvent.mockResolvedValue(undefined)
  })

  it('preserves default behavior when config is unset, empty, or an empty array', async () => {
    for (const rawConfig of [undefined, '', '   ', '[]']) {
      expect(parseJurisdictionRules(rawConfig)).toEqual({ ok: true, rules: [] })
      expect(evaluateJurisdictionScreening('user@example.test', rawConfig)).toEqual({ allowed: true })
      const outcome = await screenOnboardingJurisdiction({
        email: 'user@example.test',
        phase: 'signup',
        rawConfig,
      })
      expect(outcome).toEqual({ allowed: true })
    }
    expect(mockLoadDictionary).not.toHaveBeenCalled()
    expect(mockLoggerWarn).not.toHaveBeenCalled()
    expect(mockLoggerError).not.toHaveBeenCalled()
    expect(mockEmitOnboardingEvent).not.toHaveBeenCalled()
  })

  it('matches domains on DNS-label boundaries case-insensitively without matching lookalike suffixes', () => {
    const rawConfig = JSON.stringify([
      { id: 'rule-domain', kind: 'domain', value: 'Restricted.Example', message: 'Synthetic domain notice.' },
    ])

    expect(evaluateJurisdictionScreening('Alice@restricted.example', rawConfig)).toEqual({
      allowed: false,
      status: 403,
      reason: 'rule_matched',
      ruleId: 'rule-domain',
      matchedDomain: 'restricted.example',
      customMessage: 'Synthetic domain notice.',
    })

    expect(evaluateJurisdictionScreening('Alice@Sub.Mail.RESTRICTED.EXAMPLE', rawConfig)).toEqual({
      allowed: false,
      status: 403,
      reason: 'rule_matched',
      ruleId: 'rule-domain',
      matchedDomain: 'sub.mail.restricted.example',
      customMessage: 'Synthetic domain notice.',
    })

    expect(evaluateJurisdictionScreening('alice@notrestricted.example', rawConfig)).toEqual({ allowed: true })
    expect(evaluateJurisdictionScreening('alice@restricted.example.org', rawConfig)).toEqual({ allowed: true })
  })

  it('matches TLDs only on the final DNS label case-insensitively', () => {
    const rawConfig = JSON.stringify([
      { id: 'rule-tld', kind: 'tld', value: 'BLOCKED' },
    ])

    expect(evaluateJurisdictionScreening('user@corp.Blocked', rawConfig)).toEqual({
      allowed: false,
      status: 403,
      reason: 'rule_matched',
      ruleId: 'rule-tld',
      matchedDomain: 'corp.blocked',
    })

    expect(evaluateJurisdictionScreening('user@blocked.example.com', rawConfig)).toEqual({ allowed: true })
  })

  it('applies rules in declared order so the first match supplies the response message', async () => {
    const rawConfig = JSON.stringify([
      { id: 'specific-domain', kind: 'domain', value: 'special.blocked', message: 'Specific notice.' },
      { id: 'broad-tld', kind: 'tld', value: 'blocked', message: 'Broad notice.' },
    ])

    const specific = await screenOnboardingJurisdiction({
      email: 'alice@sub.special.blocked',
      phase: 'signup',
      rawConfig,
    })
    expect(specific).toEqual({
      allowed: false,
      status: 403,
      message: 'Specific notice.',
      headers: {
        'Content-Language': 'en',
        'Cache-Control': 'no-store',
      },
      reason: 'rule_matched',
      ruleId: 'specific-domain',
    })

    const broad = await screenOnboardingJurisdiction({
      email: 'bob@other.blocked',
      phase: 'verify',
      rawConfig,
    })
    expect(broad).toEqual({
      allowed: false,
      status: 403,
      message: 'Broad notice.',
      headers: {
        'Content-Language': 'en',
        'Cache-Control': 'no-store',
      },
      reason: 'rule_matched',
      ruleId: 'broad-tld',
    })
  })

  it('loads the default denial message from the English locale when rule message is omitted', async () => {
    mockLoadDictionary.mockResolvedValue({
      [DEFAULT_JURISDICTION_BLOCKED_KEY]: 'English locale denial message.',
    })
    const rawConfig = JSON.stringify([
      { id: 'default-copy', kind: 'tld', value: 'blocked' },
    ])

    const outcome = await screenOnboardingJurisdiction({
      email: 'secret-local-part@corp.blocked',
      phase: 'signup',
      rawConfig,
    })

    expect(mockLoadDictionary).toHaveBeenCalledWith('en')
    expect(outcome).toEqual({
      allowed: false,
      status: 403,
      message: 'English locale denial message.',
      headers: {
        'Content-Language': 'en',
        'Cache-Control': 'no-store',
      },
      reason: 'rule_matched',
      ruleId: 'default-copy',
    })
  })

  it('validates the entire rule set before matching and fails closed with 503 on malformed config', async () => {
    const invalidConfigs = [
      '{not-json',
      '{"id":"not-array"}',
      '[{"id":"r1","kind":"country","value":"XX"}]',
      '[{"id":"r1","kind":"domain","value":"blocked.test","country":"XX"}]',
      '[{"id":"r1","kind":"domain","value":"singlelabel"}]',
      '[{"id":"r1","kind":"domain","value":"*.blocked.test"}]',
      '[{"id":"r1","kind":"tld","value":"co.uk"}]',
      '[{"id":"r1","kind":"tld","value":"123"}]',
      '[{"id":"dup","kind":"tld","value":"one"},{"id":"DUP","kind":"tld","value":"two"}]',
      '[{"id":"r1","kind":"tld","value":"ok","message":"bad\\nline"}]',
      // First rule matches, second rule is invalid — must validate entire array before matching!
      JSON.stringify([
        { id: 'r1', kind: 'domain', value: 'blocked.test', message: 'Should not match before validation' },
        { id: 'r2', kind: 'ip', value: '203.0.113.1' },
      ]),
    ]

    for (const rawConfig of invalidConfigs) {
      jest.clearAllMocks()
      mockLoadDictionary.mockResolvedValue({
        [DEFAULT_JURISDICTION_UNAVAILABLE_KEY]: DEFAULT_JURISDICTION_UNAVAILABLE_MESSAGE,
      })

      const outcome = await screenOnboardingJurisdiction({
        email: 'user@blocked.test',
        phase: 'signup',
        rawConfig,
      })

      expect(outcome).toEqual({
        allowed: false,
        status: 503,
        message: DEFAULT_JURISDICTION_UNAVAILABLE_MESSAGE,
        headers: {
          'Content-Language': 'en',
          'Cache-Control': 'no-store',
        },
        reason: 'invalid_configuration',
        ruleId: null,
      })

      expect(mockLoggerError).toHaveBeenCalledTimes(1)
      const serializedLogs = JSON.stringify(mockLoggerError.mock.calls)
      expect(serializedLogs).not.toContain(rawConfig)
      expect(serializedLogs).not.toContain('Should not match before validation')
      expect(mockReportError).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({ module: 'onboarding' }),
      )
      expect(mockEmitOnboardingEvent).toHaveBeenCalledWith(
        'onboarding.signup.blocked',
        {
          timestamp: expect.any(String),
          reason: 'invalid_configuration',
          phase: 'signup',
        },
        { persistent: true, tenantId: null, organizationId: null },
      )
    }
  })

  it('minimizes audit log and event payloads so no local part or configured message is exposed', async () => {
    const rawConfig = JSON.stringify([
      { id: 'rule-min', kind: 'domain', value: 'restricted.test', message: 'Operator custom legal copy' },
    ])

    const outcome = await screenOnboardingJurisdiction({
      email: 'private.person+secret@sub.restricted.test',
      phase: 'verify',
      rawConfig,
    })

    expect(outcome.allowed).toBe(false)
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      'Onboarding signup blocked by jurisdiction screening',
      {
        timestamp: expect.any(String),
        phase: 'verify',
        reason: 'rule_matched',
        ruleId: 'rule-min',
        matchedDomain: 'sub.restricted.test',
      },
    )
    const serializedLog = JSON.stringify(mockLoggerWarn.mock.calls)
    expect(serializedLog).not.toContain('private.person')
    expect(serializedLog).not.toContain('Operator custom legal copy')

    expect(mockEmitOnboardingEvent).toHaveBeenCalledWith(
      'onboarding.signup.blocked',
      {
        timestamp: expect.any(String),
        ruleId: 'rule-min',
        reason: 'rule_matched',
        phase: 'verify',
      },
      { persistent: true, tenantId: null, organizationId: null },
    )
    const serializedEvent = JSON.stringify(mockEmitOnboardingEvent.mock.calls)
    expect(serializedEvent).not.toContain('private.person')
    expect(serializedEvent).not.toContain('restricted.test')
    expect(serializedEvent).not.toContain('Operator custom legal copy')
  })

  it('reports dictionary fallback errors and still blocks provisioning when logging, dictionary, telemetry, or event emission throws', async () => {
    const dictionaryError = new Error('i18n unavailable')
    const eventError = new Error('event bus down')
    mockLoadDictionary.mockRejectedValue(dictionaryError)
    mockLoggerWarn.mockImplementation(() => {
      throw new Error('logger sink failed')
    })
    mockLoggerError.mockImplementation(() => {
      throw new Error('error logger sink failed')
    })
    mockEmitOnboardingEvent.mockRejectedValue(eventError)
    mockReportError.mockImplementation(() => {
      throw new Error('telemetry sink failed')
    })

    const rawConfig = JSON.stringify([
      { id: 'rule-fail-closed', kind: 'tld', value: 'blocked' },
    ])

    const outcome = await screenOnboardingJurisdiction({
      email: 'user@corp.blocked',
      phase: 'verify',
      rawConfig,
    })

    expect(outcome).toEqual({
      allowed: false,
      status: 403,
      message: DEFAULT_JURISDICTION_BLOCKED_MESSAGE,
      headers: {
        'Content-Language': 'en',
        'Cache-Control': 'no-store',
      },
      reason: 'rule_matched',
      ruleId: 'rule-fail-closed',
    })
    expect(mockReportError).toHaveBeenCalledWith(dictionaryError, {
      module: 'onboarding',
      code: JURISDICTION_NOTICE_DICTIONARY_FAILED_CODE,
    })
    expect(mockReportError).toHaveBeenCalledWith(eventError, {
      module: 'onboarding',
      code: 'onboarding.jurisdiction_blocked_event_failed',
    })
  })

  it('fails closed with 503 when email domain cannot be normalized under active rules', async () => {
    const rawConfig = JSON.stringify([{ id: 'rule-1', kind: 'tld', value: 'blocked' }])
    expect(extractNormalizedEmailDomain('not-an-email')).toBeNull()
    expect(extractNormalizedEmailDomain('user@localhost')).toBeNull()

    const outcome = await screenOnboardingJurisdiction({
      email: 'malformed-email',
      phase: 'verify',
      rawConfig,
    })

    expect(outcome).toEqual({
      allowed: false,
      status: 503,
      message: DEFAULT_JURISDICTION_UNAVAILABLE_MESSAGE,
      headers: {
        'Content-Language': 'en',
        'Cache-Control': 'no-store',
      },
      reason: 'evaluation_error',
      ruleId: null,
    })
  })
})
