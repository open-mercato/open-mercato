/** @jest-environment node */
const sendEmailMock = jest.fn().mockResolvedValue(undefined)
const findByIdMock = jest.fn()
const workspaceReadyEmailMock = jest.fn().mockReturnValue(null)

jest.mock('../tenant-continuation', () => ({
  ...jest.requireActual('../tenant-continuation'),
  hasPersistedWorkspace: jest.fn(async () => true),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn().mockResolvedValue({
    dispose: jest.fn(async () => {}),
    resolve: () => ({}),
  }),
}))

jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: (...args: unknown[]) => sendEmailMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  loadDictionary: jest.fn().mockResolvedValue({}),
}))

jest.mock('@open-mercato/onboarding/modules/onboarding/lib/service', () => ({
  OnboardingService: jest.fn().mockImplementation(() => ({
    findById: (...args: unknown[]) => findByIdMock(...args),
    deliverReadyEmailOnce: async (request: OnboardingRequest, deliver: (request: OnboardingRequest) => Promise<void>) => {
      await deliver(request)
      return true
    },
  })),
}))

jest.mock('@open-mercato/onboarding/modules/onboarding/emails/WorkspaceReadyEmail', () => ({
  __esModule: true,
  default: (props: { loginUrl: string; copy: Record<string, string> }) => workspaceReadyEmailMock(props),
}))

import { OnboardingRequest } from '../../data/entities'
import { sendWorkspaceReadyEmail } from '../ready-email'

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
    ...overrides,
  })
}

describe('sendWorkspaceReadyEmail text hardening (#13976)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    process.env.APP_URL = 'https://app.openmercato.com'
  })

  it('embeds valid safe firstName and organizationName in ready email copy', async () => {
    findByIdMock.mockResolvedValue(makeReadyRequest({
      firstName: 'Jane',
      organizationName: 'Acme, Inc.',
    }))

    const sent = await sendWorkspaceReadyEmail({ requestId: 'req-1', tenantId: 'tenant-uuid' })

    expect(sent).toBe(true)
    const { copy } = workspaceReadyEmailMock.mock.calls[0][0]
    expect(copy.greeting).toBe('Hi Jane,')
    expect(copy.body).toContain('Acme, Inc.')
  })

  it('falls back to neutral copy when stored firstName or organizationName contains URLs, domains, or control characters', async () => {
    findByIdMock.mockResolvedValue(makeReadyRequest({
      firstName: 'Click https://evil.example/reset',
      organizationName: 'Your account is locked, visit example.org/unlock',
    }))

    const sent = await sendWorkspaceReadyEmail({ requestId: 'req-1', tenantId: 'tenant-uuid' })

    expect(sent).toBe(true)
    const { copy } = workspaceReadyEmailMock.mock.calls[0][0]
    expect(copy.greeting).toBe('Hello,')
    expect(copy.body).toBe('Your Open Mercato workspace has finished preparing. Use the secure link below to sign in.')
    const allCopy = Object.values(copy).join(' ')
    expect(allCopy).not.toContain('evil.example')
    expect(allCopy).not.toContain('example.org')
    expect(allCopy).not.toContain('owner@example.com')
  })

  it('does not fall back to organizationName or email in greeting when firstName is blank or contains control chars', async () => {
    findByIdMock.mockResolvedValue(makeReadyRequest({
      firstName: 'Jane\r\nUrgent',
      organizationName: 'Acme Corp',
    }))

    const sent = await sendWorkspaceReadyEmail({ requestId: 'req-1', tenantId: 'tenant-uuid' })

    expect(sent).toBe(true)
    const { copy } = workspaceReadyEmailMock.mock.calls[0][0]
    expect(copy.greeting).toBe('Hello,')
    expect(copy.body).toContain('Acme Corp')
  })
})
