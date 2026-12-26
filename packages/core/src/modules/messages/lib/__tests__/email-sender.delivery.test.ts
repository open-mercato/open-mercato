import { EmailSendError, type ResolvedEmailPayload } from '@open-mercato/shared/lib/email/send'
import { clearRegisteredEmailTransportForTests, registerEmailTransport } from '@open-mercato/shared/lib/email/transport'
import { resolveSystemEmailDeliveryMode } from '@open-mercato/core/modules/communication_channels/lib/system-email-delivery-mode'
import { Message } from '../../data/entities'
import { sendMessageEmailToExternal } from '../email-sender'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ loadDictionary: async () => ({}) }))
jest.mock('../../emails/MessageEmail', () => ({ __esModule: true, default: () => null }))

describe('messages external email handoff', () => {
  const originalEnv = process.env

  afterEach(() => {
    process.env = originalEnv
    clearRegisteredEmailTransportForTests()
  })

  it.each([false, true])('waits for provider rejection even with queued system email (separate=%s)', async (sendSeparately) => {
    process.env = {
      ...originalEnv,
      OM_SYSTEM_EMAIL_DELIVERY: 'queued',
      EMAIL_FROM: 'sender@example.com',
      OM_DISABLE_EMAIL_DELIVERY: 'false',
      OM_TEST_MODE: 'false',
    }
    const sendWithResult = jest.fn(async (payload: ResolvedEmailPayload) => {
      if (resolveSystemEmailDeliveryMode(payload) === 'queued') return { accepted: [payload.to], rejected: [] }
      throw new EmailSendError('rejected', { transient: false })
    })
    registerEmailTransport({ id: 'test', send: jest.fn(), sendWithResult })
    const email = sendSeparately ? ['first@example.com', 'second@example.com'] : ['first@example.com']

    await expect(sendMessageEmailToExternal({
      message: Object.assign(new Message(), { tenantId: 'tenant-1', subject: 'Subject', body: 'Body' }),
      email,
      sendSeparately,
      sender: { name: null, email: null },
      objects: [],
      attachments: [],
    })).rejects.toThrow('rejected')
    expect(sendWithResult.mock.calls.map(([payload]) => payload.delivery)).toEqual(email.map(() => 'sync'))
  })
})
