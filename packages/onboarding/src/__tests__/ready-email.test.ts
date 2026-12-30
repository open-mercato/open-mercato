jest.mock('../modules/onboarding/lib/tenant-continuation', () => ({
  ...jest.requireActual('../modules/onboarding/lib/tenant-continuation'),
  hasPersistedWorkspace: jest.fn(async () => true),
}))
import type { EntityManager } from '@mikro-orm/postgresql'
import { OnboardingRequest } from '../modules/onboarding/data/entities'

const sendEmailMock = jest.fn().mockResolvedValue(undefined)
const findByIdMock = jest.fn()
const markReadyEmailSentMock = jest.fn().mockResolvedValue(undefined)
const workspaceReadyEmailMock = jest.fn().mockReturnValue(null)

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn().mockResolvedValue({
    dispose: jest.fn(async () => {}),
    resolve: () => {
      const em = {
        findOne: findByIdMock,
        fork: () => em as unknown as EntityManager,
        nativeUpdate: async (_entity: unknown, where: Record<string, unknown>, changes: Record<string, unknown>) => {
          const request = await findByIdMock()
          if (!request) return 0
          const matches = (filter: Record<string, unknown>): boolean => Object.entries(filter).every(([key, expected]) => {
            if (key === '$or') return (expected as Record<string, unknown>[]).some(matches)
            const actual = request[key] ?? null
            if (expected !== null && typeof expected === 'object' && !(expected instanceof Date)) {
              if ('$ne' in expected) return actual !== expected.$ne
              if ('$lt' in expected) return actual instanceof Date && expected.$lt instanceof Date && actual < expected.$lt
            }
            return actual instanceof Date && expected instanceof Date
              ? actual.getTime() === expected.getTime()
              : actual === (expected ?? null)
          })
          if (!matches(where)) return 0
          if (changes.readyEmailSentAt instanceof Date) await markReadyEmailSentMock()
          Object.assign(request, changes)
          return 1
        },
      }
      return em
    },
  }),
}))

jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: (...args: unknown[]) => sendEmailMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  loadDictionary: jest.fn().mockResolvedValue({}),
}))

jest.mock('@open-mercato/shared/lib/i18n/translate', () => ({
  createFallbackTranslator: () => (_key: string, fallback: string) => fallback,
}))

jest.mock('@open-mercato/onboarding/modules/onboarding/emails/WorkspaceReadyEmail', () => ({
  __esModule: true,
  default: (props: { loginUrl: string }) => workspaceReadyEmailMock(props),
}))

import { loadDictionary } from '@open-mercato/shared/lib/i18n/server'
import { clearRegisteredLocales, registerLocales, restrictLocales } from '@open-mercato/shared/lib/i18n/locale-registry'
import { sendWorkspaceReadyEmail } from '../modules/onboarding/lib/ready-email'

function makeReadyRequest(overrides: Record<string, unknown> = {}) {
  return Object.assign(new OnboardingRequest(), {
    id: 'req-1',
    email: 'owner@example.com',
    status: 'completed',
    preparationCompletedAt: new Date(),
    firstName: 'Jane',
    lastName: 'Doe',
    organizationName: 'Acme Corp',
    locale: 'en',
    tenantId: 'tenant-uuid',
    organizationId: 'organization-uuid',
    readyEmailSentAt: null,
    processingStartedAt: null,
    deletedAt: null,
    ...overrides,
  })
}

describe('sendWorkspaceReadyEmail', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    process.env = { ...originalEnv }
    delete process.env.NEXT_PUBLIC_APP_URL
    delete process.env.APP_URL
    delete process.env.APP_ALLOWED_ORIGINS
    process.env.NODE_ENV = 'test'
    findByIdMock.mockResolvedValue(makeReadyRequest())
  })

  afterAll(() => {
    process.env = originalEnv
  })

  it('does not deliver twice when the runner and a poll overlap', async () => {
    let release!: () => void
    let entered!: () => void
    const started = new Promise<void>((resolve) => { entered = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    sendEmailMock.mockImplementationOnce(async () => { entered(); await gate })
    const args = { requestId: 'req-1', tenantId: 'tenant-uuid' }
    const first = sendWorkspaceReadyEmail(args)
    await started
    await expect(sendWorkspaceReadyEmail(args)).resolves.toBe(false)
    release()
    await expect(first).resolves.toBe(true)
    expect(sendEmailMock).toHaveBeenCalledTimes(1)
  })

  it('releases the claim for another attempt after a failed delivery', async () => {
    sendEmailMock.mockRejectedValueOnce(new Error('mailer unavailable'))
    const args = { requestId: 'req-1', tenantId: 'tenant-uuid' }
    await expect(sendWorkspaceReadyEmail(args)).rejects.toThrow('mailer unavailable')
    await expect(sendWorkspaceReadyEmail(args)).resolves.toBe(true)
    expect(markReadyEmailSentMock).toHaveBeenCalledTimes(1)
  })

  it('does not send email for a substituted tenant or unfinished request', async () => {
    await expect(sendWorkspaceReadyEmail({ requestId: 'req-1', tenantId: 'another-tenant' })).resolves.toBe(false)
    findByIdMock.mockResolvedValue(makeReadyRequest({ preparationCompletedAt: null }))
    await expect(sendWorkspaceReadyEmail({ requestId: 'req-1', tenantId: 'tenant-uuid' })).resolves.toBe(false)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('builds the login link from the configured APP_URL, not a request header', async () => {
    process.env.APP_URL = 'https://app.openmercato.com'

    const sent = await sendWorkspaceReadyEmail({ requestId: 'req-1', tenantId: 'tenant-uuid' })

    expect(sent).toBe(true)
    expect(workspaceReadyEmailMock).toHaveBeenCalledTimes(1)
    const props = workspaceReadyEmailMock.mock.calls[0][0]
    expect(props.loginUrl).toBe('https://app.openmercato.com/login?tenant=tenant-uuid')
    expect(props.loginUrl).not.toContain('evil.com')
    expect(sendEmailMock).toHaveBeenCalledTimes(1)
    expect(sendEmailMock).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: 'tenant-uuid',
      organizationId: 'organization-uuid',
    }))
    expect(markReadyEmailSentMock).toHaveBeenCalledTimes(1)
  })

  it('falls back to the dev origin outside production when APP_URL is unset', async () => {
    const sent = await sendWorkspaceReadyEmail({ requestId: 'req-1', tenantId: 'tenant-uuid' })

    expect(sent).toBe(true)
    const props = workspaceReadyEmailMock.mock.calls[0][0]
    expect(props.loginUrl).toBe('http://localhost:3000/login?tenant=tenant-uuid')
  })

  it('throws in production when APP_URL is not configured instead of trusting a host', async () => {
    process.env.NODE_ENV = 'production'

    await expect(
      sendWorkspaceReadyEmail({ requestId: 'req-1', tenantId: 'tenant-uuid' }),
    ).rejects.toThrow(/APP_URL/)

    expect(sendEmailMock).not.toHaveBeenCalled()
    expect(markReadyEmailSentMock).not.toHaveBeenCalled()
  })

  it('writes the email in the locale the request was made in', async () => {
    findByIdMock.mockResolvedValue(makeReadyRequest({ locale: 'de' }))

    await sendWorkspaceReadyEmail({ requestId: 'req-1', tenantId: 'tenant-uuid' })

    expect(loadDictionary).toHaveBeenCalledWith('de')
  })

  it('falls back to the default locale when the app no longer serves the request locale', async () => {
    findByIdMock.mockResolvedValue(makeReadyRequest({ locale: 'de' }))
    restrictLocales(['en', 'pl'])

    try {
      await sendWorkspaceReadyEmail({ requestId: 'req-1', tenantId: 'tenant-uuid' })
    } finally {
      restrictLocales(null)
    }

    expect(loadDictionary).toHaveBeenCalledWith('en')
    expect(loadDictionary).not.toHaveBeenCalledWith('de')
  })

  it('keeps the default locale for an app-registered locale when the app sets no allow-list', async () => {
    findByIdMock.mockResolvedValue(makeReadyRequest({ locale: 'cs' }))
    registerLocales(['cs'])

    try {
      await sendWorkspaceReadyEmail({ requestId: 'req-1', tenantId: 'tenant-uuid' })
    } finally {
      clearRegisteredLocales()
    }

    expect(loadDictionary).toHaveBeenCalledWith('en')
    expect(loadDictionary).not.toHaveBeenCalledWith('cs')
  })

  it('skips when the request is missing or already notified', async () => {
    findByIdMock.mockResolvedValueOnce(null)
    expect(await sendWorkspaceReadyEmail({ requestId: 'req-1', tenantId: 'tenant-uuid' })).toBe(false)

    findByIdMock.mockResolvedValueOnce(makeReadyRequest({ readyEmailSentAt: new Date() }))
    expect(await sendWorkspaceReadyEmail({ requestId: 'req-1', tenantId: 'tenant-uuid' })).toBe(false)

    expect(sendEmailMock).not.toHaveBeenCalled()
  })
})
