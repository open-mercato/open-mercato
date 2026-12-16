import type { EntityManager } from '@mikro-orm/core'
import type { AwilixContainer } from 'awilix'
import {
  clearRegisteredEmailTransportForTests,
  registerEmailTransport,
} from '@open-mercato/shared/lib/email/transport'
import type { WorkflowInstance } from '../../data/entities'
import { executeActivity, type ActivityContext, type ActivityDefinition } from '../activity-executor'

const EMAIL_ENV_KEYS = [
  'NOTIFICATIONS_EMAIL_FROM',
  'EMAIL_FROM',
  'ADMIN_EMAIL',
  'OM_DISABLE_EMAIL_DELIVERY',
  'OM_TEST_MODE',
] as const

describe('SEND_EMAIL through the system email transport (#12442)', () => {
  const savedEnv = Object.fromEntries(EMAIL_ENV_KEYS.map((key) => [key, process.env[key]]))
  const transportSend = jest.fn(async (_payload: unknown) => undefined)
  let registrations: Record<string, unknown>

  const container = {
    resolve: (name: string) => {
      if (name in registrations) return registrations[name]
      throw new Error(`[internal] ${name} is not registered`)
    },
  } as unknown as AwilixContainer

  const instance = {
    id: 'instance-1',
    workflowId: 'order-approval',
    status: 'RUNNING',
    context: { customer: { email: 'jane@example.com', name: '<b>Jane</b>' } },
    tenantId: 'tenant-1',
    organizationId: 'org-1',
  } as unknown as WorkflowInstance

  const context: ActivityContext = { workflowInstance: instance, workflowContext: instance.context }

  const run = (config: Record<string, unknown>) =>
    executeActivity(
      {} as EntityManager,
      container,
      { activityId: 'email', activityName: 'Email', activityType: 'SEND_EMAIL', config } as ActivityDefinition,
      context,
    )

  beforeEach(() => {
    for (const key of EMAIL_ENV_KEYS) delete process.env[key]
    process.env.EMAIL_FROM = 'system@example.com'
    registrations = {}
    transportSend.mockReset()
    transportSend.mockResolvedValue(undefined)
    registerEmailTransport({ id: 'test', send: transportSend, isConfigured: () => true })
  })

  afterEach(() => {
    clearRegisteredEmailTransportForTests()
    for (const key of EMAIL_ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
  })

  test('sends the body as plain text in the scope of the workflow instance', async () => {
    const result = await run({
      to: '{{context.customer.email}}',
      subject: 'Order approved',
      body: 'Hello {{context.customer.name}}',
    })

    expect(result.success).toBe(true)
    expect(result.output).toEqual({ sent: true, to: 'jane@example.com', subject: 'Order approved', via: 'system-email' })
    expect(transportSend).toHaveBeenCalledTimes(1)
    const payload = transportSend.mock.calls[0]?.[0] as Record<string, unknown>
    expect(payload).toMatchObject({
      to: 'jane@example.com',
      subject: 'Order approved',
      text: 'Hello <b>Jane</b>',
      from: 'system@example.com',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    expect(payload.html).toBeUndefined()
  })

  test('sends the body as HTML only when bodyFormat asks for it', async () => {
    await run({ to: 'jane@example.com', subject: 'Hi', body: '<p>Hello</p>', bodyFormat: 'html' })

    const payload = transportSend.mock.calls[0]?.[0] as Record<string, unknown>
    expect(payload.html).toBe('<p>Hello</p>')
    expect(payload.text).toBeUndefined()
  })

  test('fails the activity when the transport fails', async () => {
    transportSend.mockRejectedValue(new Error('SMTP connection refused'))

    const result = await run({ to: 'jane@example.com', subject: 'Hi', body: 'Hello' })

    expect(result.success).toBe(false)
    expect(result.error).toContain('SMTP connection refused')
  })

  test.each([
    ['an unresolved variable', '{{context.missing.email}}'],
    ['a value that is not a string', '{{context.customer}}'],
  ])('fails instead of sending to %s', async (_label, to) => {
    const result = await run({ to, subject: 'Hi', body: 'Hello' })

    expect(result.success).toBe(false)
    expect(result.error).toContain('SEND_EMAIL "to" did not resolve to an email address')
    expect(transportSend).not.toHaveBeenCalled()
  })

  test('reports a template without a body as not sent, because only an emailService can render it', async () => {
    const result = await run({ to: 'jane@example.com', subject: 'Hi', template: 'order_approved' })

    expect(result.success).toBe(true)
    expect(result.output).toMatchObject({ sent: false, simulated: true, reason: 'no-email-body' })
    expect(transportSend).not.toHaveBeenCalled()
  })

  test('prefers a registered emailService and forwards bodyFormat to it', async () => {
    const emailService = { send: jest.fn(async () => undefined) }
    registrations.emailService = emailService

    const result = await run({ to: 'jane@example.com', subject: 'Hi', body: '<p>Hello</p>', bodyFormat: 'html' })

    expect(result.output).toMatchObject({ sent: true, via: 'emailService' })
    expect(emailService.send).toHaveBeenCalledWith(expect.objectContaining({ body: '<p>Hello</p>', bodyFormat: 'html' }))
    expect(transportSend).not.toHaveBeenCalled()
  })

  test.each([
    ['the transport is not configured', () => registerEmailTransport({ id: 'test', send: transportSend, isConfigured: () => false })],
    ['no sender address is configured', () => { delete process.env.EMAIL_FROM }],
    ['email delivery is disabled', () => { process.env.OM_DISABLE_EMAIL_DELIVERY = 'true' }],
  ])('keeps reporting a simulated send when %s', async (_label, arrange) => {
    arrange()

    const result = await run({ to: 'jane@example.com', subject: 'Hi', body: 'Hello' })

    expect(result.success).toBe(true)
    expect(result.output).toMatchObject({ sent: false, simulated: true, reason: 'no-email-service' })
    expect(transportSend).not.toHaveBeenCalled()
  })
})
