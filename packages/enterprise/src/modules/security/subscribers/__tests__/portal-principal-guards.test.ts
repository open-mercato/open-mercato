import { EntityMetadata, MetadataStorage } from '@mikro-orm/core'
import enrolledSubscriber from '../notification'
import mfaResetSubscriber from '../mfa-reset-notification'
import enforcementCreatedSubscriber from '../enforcement-deadline-notification'
import enforcementUpdatedSubscriber from '../enforcement-updated-notification'
import passwordNotificationSubscriber from '../audit'
import { targetsPortalPrincipal } from '../../lib/mfa-principal'

const createMock = jest.fn(async () => ({}))
const resolveNotificationServiceMock = jest.fn(() => ({ create: createMock }))
const sendEmailMock = jest.fn(async () => undefined)
const findOneWithDecryptionMock = jest.fn()

jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: (...args: unknown[]) => resolveNotificationServiceMock(...args),
}))
jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: (...args: unknown[]) => sendEmailMock(...args),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

function createContext() {
  const metadata = new MetadataStorage({
    Notification: new EntityMetadata({ class: class Notification {}, className: 'Notification' }),
  })
  const emFork = {
    findOne: jest.fn(),
    find: jest.fn(),
  }
  const ctx = {
    resolve: jest.fn((name: string) => {
      if (name === 'em') {
        return { fork: () => emFork, getMetadata: () => metadata }
      }
      return undefined
    }),
  }
  return { emFork, ctx }
}

function expectNoSideEffects(emFork: ReturnType<typeof createContext>['emFork'], ctx: ReturnType<typeof createContext>['ctx']) {
  expect(ctx.resolve).not.toHaveBeenCalled()
  expect(emFork.findOne).not.toHaveBeenCalled()
  expect(emFork.find).not.toHaveBeenCalled()
  expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
  expect(resolveNotificationServiceMock).not.toHaveBeenCalled()
  expect(createMock).not.toHaveBeenCalled()
  expect(sendEmailMock).not.toHaveBeenCalled()
}

describe('targetsPortalPrincipal', () => {
  test('matches customer principals and the portal audience only', () => {
    expect(targetsPortalPrincipal({ principalType: 'customer_user' })).toBe(true)
    expect(targetsPortalPrincipal({ audience: 'portal' })).toBe(true)
    expect(targetsPortalPrincipal({ principalType: 'user' })).toBe(false)
    expect(targetsPortalPrincipal({ audience: 'backoffice' })).toBe(false)
    expect(targetsPortalPrincipal({})).toBe(false)
    expect(targetsPortalPrincipal(null)).toBe(false)
    expect(targetsPortalPrincipal(undefined)).toBe(false)
  })
})

describe('backoffice MFA subscribers skip portal principals', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('enrolment notification ignores a customer_user principal', async () => {
    const { emFork, ctx } = createContext()
    await enrolledSubscriber({
      userId: 'customer-1',
      principalType: 'customer_user',
      methodId: 'method-1',
      methodType: 'totp',
    }, ctx)
    expectNoSideEffects(emFork, ctx)
  })

  test('reset notification ignores a customer_user principal', async () => {
    const { emFork, ctx } = createContext()
    await mfaResetSubscriber({
      targetUserId: 'customer-1',
      principalType: 'customer_user',
      reason: 'Lost device',
    }, ctx)
    expectNoSideEffects(emFork, ctx)
  })

  test('reset notification still resolves an explicit backoffice user principal', async () => {
    const { emFork, ctx } = createContext()
    emFork.findOne.mockResolvedValue(null)
    await mfaResetSubscriber({
      targetUserId: 'user-1',
      principalType: 'user',
      reason: 'Lost device',
    }, ctx)
    expect(emFork.findOne).toHaveBeenCalledTimes(1)
  })

  test('enforcement created notification ignores a portal audience policy', async () => {
    const { emFork, ctx } = createContext()
    await enforcementCreatedSubscriber({ policyId: 'policy-1', audience: 'portal' }, ctx)
    expectNoSideEffects(emFork, ctx)
  })

  test('enforcement updated notification ignores a portal audience policy', async () => {
    const { emFork, ctx } = createContext()
    await enforcementUpdatedSubscriber({ policyId: 'policy-1', audience: 'portal' }, ctx)
    expectNoSideEffects(emFork, ctx)
  })

  test('enforcement notification still loads a backoffice audience policy', async () => {
    const { emFork, ctx } = createContext()
    emFork.findOne.mockResolvedValue(null)
    await enforcementCreatedSubscriber({ policyId: 'policy-1', audience: 'backoffice' }, ctx)
    expect(emFork.findOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'policy-1', audience: 'backoffice' }),
    )
  })

  test('password change notification ignores a customer_user principal', async () => {
    const { emFork, ctx } = createContext()
    await passwordNotificationSubscriber({
      userId: 'customer-1',
      principalType: 'customer_user',
      tenantId: 'tenant-1',
    }, ctx)
    expectNoSideEffects(emFork, ctx)
  })
})
