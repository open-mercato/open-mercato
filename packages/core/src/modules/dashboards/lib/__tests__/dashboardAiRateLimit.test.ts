/** @jest-environment node */
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { asValue, createContainer, InjectionMode } from 'awilix'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ locale: 'en', translate: (_key: string, fallback: string) => fallback }),
}))

const mockReportTelemetryError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))

import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { checkDashboardAiRateLimit } from '../dashboardAiRateLimit'

const ada = { sub: 'user-ada', tenantId: 'tenant-1' }

function containerWith(service: unknown) {
  return createContainer({ injectionMode: InjectionMode.CLASSIC }).register({ rateLimiterService: asValue(service) })
}

function createLimiter() {
  return new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: 'dashboards-ai-test' } as ConstructorParameters<typeof RateLimiterService>[0])
}

describe('checkDashboardAiRateLimit', () => {
  const originalPoints = process.env.RATE_LIMIT_DASHBOARDS_AI_PROMPT_POINTS

  beforeEach(() => {
    mockReportTelemetryError.mockClear()
    process.env.RATE_LIMIT_DASHBOARDS_AI_PROMPT_POINTS = '2'
  })

  afterAll(() => {
    if (originalPoints === undefined) delete process.env.RATE_LIMIT_DASHBOARDS_AI_PROMPT_POINTS
    else process.env.RATE_LIMIT_DASHBOARDS_AI_PROMPT_POINTS = originalPoints
  })

  it('answers 429 once one user exhausts the bucket and leaves other users, tenants and digests alone', async () => {
    const container = containerWith(createLimiter())
    expect(await checkDashboardAiRateLimit(container, 'prompt', ada)).toBeNull()
    expect(await checkDashboardAiRateLimit(container, 'prompt', ada)).toBeNull()

    expect((await checkDashboardAiRateLimit(container, 'prompt', ada))?.status).toBe(429)
    expect(await checkDashboardAiRateLimit(container, 'prompt', { ...ada, sub: 'user-bob' })).toBeNull()
    expect(await checkDashboardAiRateLimit(container, 'prompt', { ...ada, tenantId: 'tenant-2' })).toBeNull()
    expect(await checkDashboardAiRateLimit(container, 'digest', ada)).toBeNull()
  })

  it('counts the API keys of one user together with that user\'s own sessions', async () => {
    const container = containerWith(createLimiter())
    expect(await checkDashboardAiRateLimit(container, 'prompt', { ...ada, sub: 'api_key:first', userId: 'user-ada' })).toBeNull()
    expect(await checkDashboardAiRateLimit(container, 'prompt', { ...ada, sub: 'api_key:second', userId: 'user-ada' })).toBeNull()

    expect((await checkDashboardAiRateLimit(container, 'prompt', { ...ada, sub: 'api_key:third', userId: 'user-ada' }))?.status).toBe(429)
    expect((await checkDashboardAiRateLimit(container, 'prompt', ada))?.status).toBe(429)
  })

  it('gives every API key without a user a bucket of its own', async () => {
    const container = containerWith(createLimiter())
    const firstKey = { ...ada, sub: 'api_key:first' }
    await checkDashboardAiRateLimit(container, 'prompt', firstKey)
    await checkDashboardAiRateLimit(container, 'prompt', firstKey)

    expect((await checkDashboardAiRateLimit(container, 'prompt', firstKey))?.status).toBe(429)
    expect(await checkDashboardAiRateLimit(container, 'prompt', { ...ada, sub: 'api_key:second' })).toBeNull()
  })

  it('lets the call through when no limiter is registered', async () => {
    expect(await checkDashboardAiRateLimit(createContainer(), 'prompt', ada)).toBeNull()
    expect(mockReportTelemetryError).not.toHaveBeenCalled()
  })
})

describe('dashboard model calls', () => {
  it('are all limited per user', () => {
    const moduleRoot = resolve(__dirname, '../..')
    const callers = readdirSync(moduleRoot, { recursive: true, encoding: 'utf8' })
      .filter((file) => /\.tsx?$/.test(file) && !file.includes('__tests__') && !file.includes('__integration__'))
      .map((file) => ({ file: file.split(sep).join('/'), source: readFileSync(join(moduleRoot, file), 'utf8') }))
      .filter(({ source }) => /\b(generateObject|streamObject|generateText|streamText)\(\{/.test(source) || /\brunGenerateObject\(/.test(source))

    expect(callers.map(({ file }) => file).sort()).toEqual([
      'api/analytics/custom-metric/ai/route.ts',
      'api/compose/route.ts',
      'api/generate/route.ts',
      'lib/insights.ts',
    ])
    for (const { source } of callers) expect(source).toMatch(/checkDashboardAiRateLimit\(|deps\.allowModelCall\(/)
  })
})
