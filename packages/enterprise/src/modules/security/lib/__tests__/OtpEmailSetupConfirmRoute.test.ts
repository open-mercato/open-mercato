import { User } from '@open-mercato/core/modules/auth/data/entities'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { sendEmail } from '@open-mercato/shared/lib/email/send'
import { UserMfaMethod } from '../../data/entities'
import { emitSecurityEvent } from '../../events'
import { PUT } from '../../api/mfa/provider/[providername]/route'
import { MfaService } from '../../services/MfaService'
import { MfaProviderRegistry } from '../mfa-provider-registry'
import { EMAIL_OTP_SETUP_ATTEMPTS_EXHAUSTED_CODE, OtpEmailProvider } from '../providers/OtpEmailProvider'
import { defaultSecurityModuleConfig } from '../security-config'
import de from '../../i18n/de.json'
import en from '../../i18n/en.json'
import es from '../../i18n/es.json'
import ko from '../../i18n/ko.json'
import pl from '../../i18n/pl.json'

const dictionaries = { de, en, es, ko, pl } as const
type LocaleCode = keyof typeof dictionaries

let mockLocale: LocaleCode = 'en'
let mockContainer: { resolve: (name: string) => unknown } | null = null

jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback: string) => {
      const dictionary: Record<string, string> = dictionaries[mockLocale]
      return dictionary[key] ?? fallback
    },
  }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))
jest.mock('../../events', () => ({ emitSecurityEvent: jest.fn().mockResolvedValue(undefined) }))

type PendingMethod = {
  id: string
  userId: string
  tenantId: string
  organizationId: string | null
  type: string
  label: string | null
  secret: string | null
  secretHash: string | null
  providerMetadata: Record<string, unknown> | null
  isActive: boolean
  deletedAt: Date | null
  updatedAt: Date
}

function buildHarness() {
  const provider = new OtpEmailProvider(defaultSecurityModuleConfig)
  const registry = new MfaProviderRegistry()
  registry.register(provider)
  const methods: PendingMethod[] = []
  const users = [
    { id: 'user-1', email: 'user-1@example.com', tenantId: 'tenant-1', organizationId: null, deletedAt: null },
  ]
  const em = {
    count: jest.fn(async () => 0),
    execute: jest.fn(async () => []),
    flush: jest.fn(async () => undefined),
    transactional: jest.fn(async (callback: (manager: unknown) => Promise<unknown>) => callback(em)),
  }
  const service = new MfaService(em as never, registry, defaultSecurityModuleConfig)
  mockContainer = {
    resolve: (name: string) => {
      if (name === 'em') return { ...em, find: async () => [] }
      if (name === 'mfaService') return service
      if (name === 'rbacService') {
        return {
          userHasAllFeatures: async () => true,
          loadAcl: async () => ({ isSuperAdmin: false, organizations: null }),
        }
      }
      if (name === 'mfaEnforcementService') return { checkUserCompliance: async () => ({ enforced: false, compliant: true }) }
      if (name === 'sudoChallengeService') return { isProtected: async () => ({ protected: false }) }
      return {}
    },
  }
  jest.mocked(findOneWithDecryption).mockImplementation(async (_em, entity, where) => {
    if (entity === User) {
      const criteria = where as Partial<User>
      return users.find((user) => user.id === criteria.id && user.deletedAt === criteria.deletedAt) ?? null
    }
    if (entity !== UserMfaMethod) return null
    const criteria = where as Partial<PendingMethod> & {
      $or?: Array<{ secretHash: { $in: string[] } } | { secretHash: null; secret: string }>
    }
    return methods.find((method) =>
      method.userId === criteria.userId
      && method.isActive === criteria.isActive
      && (criteria.tenantId === undefined || method.tenantId === criteria.tenantId)
      && (criteria.organizationId === undefined || method.organizationId === criteria.organizationId)
      && (criteria.$or === undefined || criteria.$or.some((condition) => condition.secretHash === null
        ? method.secretHash === null && method.secret === condition.secret
        : method.secretHash !== null && condition.secretHash.$in.includes(method.secretHash)))
      && (criteria.type === undefined || method.type === criteria.type),
    ) ?? null
  })

  async function startSetup(userId: string): Promise<{ method: PendingMethod; code: string }> {
    const setup = await provider.setup(userId, { email: `${userId}@example.com` })
    const code = setup.clientData.code
    if (typeof code !== 'string') throw new Error('Expected OM_TEST_MODE code')
    const method: PendingMethod = {
      id: `method-${methods.length + 1}`,
      userId,
      tenantId: 'tenant-1',
      organizationId: null,
      type: 'otp_email',
      label: null,
      secret: setup.setupId,
      secretHash: null,
      providerMetadata: null,
      isActive: false,
      deletedAt: null,
      updatedAt: new Date(),
    }
    methods.push(method)
    return { method, code }
  }

  return { provider, em, startSetup }
}

function confirmRequest(setupId: string, code: string) {
  const request = new Request('http://localhost/api/security/mfa/provider/otp_email', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ setupId, payload: { code } }),
  })
  return PUT(request, { params: Promise.resolve({ providername: 'otp_email' }) })
}

describe('Email OTP setup confirmation through the PUT route', () => {
  const originalTestMode = process.env.OM_TEST_MODE

  beforeEach(() => {
    process.env.OM_TEST_MODE = 'true'
    mockLocale = 'en'
    jest.mocked(sendEmail).mockClear()
    jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: null } as never)
    jest.mocked(emitSecurityEvent).mockClear()
  })

  afterEach(() => {
    if (originalTestMode === undefined) {
      delete process.env.OM_TEST_MODE
    } else {
      process.env.OM_TEST_MODE = originalTestMode
    }
    jest.restoreAllMocks()
  })

  test.each(['de', 'en', 'es', 'ko', 'pl'] as const)(
    'returns a localized wrong-code 400 in %s and permits retry with the valid code',
    async (locale) => {
      mockLocale = locale
      const { em, startSetup } = buildHarness()
      const { method, code } = await startSetup('user-1')
      const wrongCode = code === '000000' ? '111111' : '000000'

      const rejected = await confirmRequest(method.secret as string, wrongCode)
      expect(rejected.status).toBe(400)
      await expect(rejected.json()).resolves.toEqual({
        error: dictionaries[locale]['security.api.errors.invalidMfaVerificationCode'],
      })
      expect(method.isActive).toBe(false)
      expect(em.flush).not.toHaveBeenCalled()
      expect(emitSecurityEvent).not.toHaveBeenCalled()

      const accepted = await confirmRequest(method.secret as string, code)
      expect(accepted.status).toBe(200)
      await expect(accepted.json()).resolves.toEqual({ ok: true })
      expect(method.isActive).toBe(true)
      expect(em.flush).toHaveBeenCalledTimes(1)
    },
  )

  test.each(['de', 'en', 'es', 'ko', 'pl'] as const)(
    'returns a localized 429 attempts-exhausted error on the 5th wrong code in %s and invalidates the setup session',
    async (locale) => {
      mockLocale = locale
      const { em, startSetup } = buildHarness()
      const { method, code } = await startSetup('user-1')
      const wrongCode = code === '000000' ? '111111' : '000000'

      for (let attempt = 1; attempt <= 4; attempt += 1) {
        const res = await confirmRequest(method.secret as string, wrongCode)
        expect(res.status).toBe(400)
        await expect(res.json()).resolves.toEqual({
          error: dictionaries[locale]['security.api.errors.invalidMfaVerificationCode'],
        })
      }

      const fifth = await confirmRequest(method.secret as string, wrongCode)
      expect(fifth.status).toBe(429)
      await expect(fifth.json()).resolves.toEqual({
        error: dictionaries[locale]['security.api.errors.emailOtpSetupAttemptsExhausted'],
        code: EMAIL_OTP_SETUP_ATTEMPTS_EXHAUSTED_CODE,
      })
      expect(method.isActive).toBe(false)
      expect(em.flush).not.toHaveBeenCalled()

      const afterExhausted = await confirmRequest(method.secret as string, code)
      expect(afterExhausted.status).toBe(404)
      await expect(afterExhausted.json()).resolves.toEqual({
        error: dictionaries[locale]['security.api.errors.emailOtpSetupSessionNotFound'],
      })
    },
  )
})
