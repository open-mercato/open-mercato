import 'reflect-metadata'

type Scope = { tenantId: string; organizationId: string }
const emitted: Array<{ eventId: string; payload: Record<string, unknown>; scope?: Scope }> = []

jest.mock('../events', () => ({
  emitFormsEvent: jest.fn(async (eventId: string, payload: Record<string, unknown>, scope?: Scope) => {
    emitted.push({ eventId, payload, scope })
  }),
}))

jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: jest.requireActual('@open-mercato/shared/lib/i18n/translate').createFallbackTranslator({
      'forms.invitation.email.greeting': 'Hi {name},',
    }),
  })),
}))

const invitationStore = new Map<string, Record<string, unknown>>()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async (_em: unknown, _entity: unknown, where: Record<string, unknown>) => {
    const row = invitationStore.get(String(where.id))
    if (!row) return null
    return Object.entries(where).every(([key, value]) => (row[key] ?? null) === value) ? row : null
  }),
}))

import { sendEmail } from '@open-mercato/shared/lib/email/send'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { createInvitationCommand, sendInvitationCommand } from '../commands/invitation'
import handleInvitationSent from '../subscribers/invitation-email'
import { handleRouteError } from '../api/helpers'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const distributionId = '33333333-3333-4333-8333-333333333333'
const actorUserId = '66666666-6666-4666-8666-666666666666'

const sendEmailMock = sendEmail as jest.Mock
const reserveBudgetMock = jest.fn(async () => null as Response | null)
let budgetAvailable = true

function buildEntityManager(distributionMode: 'personal' | 'open' = 'personal') {
  let sequence = 0
  const em = {
    fork: () => em,
    findOne: jest.fn(async () => ({ id: distributionId, mode: distributionMode })),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => {
      sequence += 1
      const id = `44444444-4444-4444-8444-${String(sequence).padStart(12, '0')}`
      const invitation = { ...data, id }
      invitationStore.set(id, invitation)
      return invitation
    }),
    persist: jest.fn(),
    flush: jest.fn().mockResolvedValue(undefined),
  }
  return em
}

function buildContainer(em: ReturnType<typeof buildEntityManager>) {
  return {
    resolve: <T,>(name: string) => {
      if (name === 'em') return em as T
      if (name === 'externalEmailBudget') {
        return (budgetAvailable ? { reserve: reserveBudgetMock } : null) as T
      }
      return undefined as T
    },
    hasRegistration: (name: string) => name === 'em' || (name === 'externalEmailBudget' && budgetAvailable),
  }
}

function buildCommandContext(
  em: ReturnType<typeof buildEntityManager>,
  authOverrides: Record<string, unknown> = {},
): CommandRuntimeContext {
  return {
    container: buildContainer(em),
    auth: { sub: actorUserId, tenantId, orgId: organizationId, ...authOverrides },
    organizationScope: null,
    selectedOrganizationId: organizationId,
    organizationIds: [organizationId],
  } as unknown as CommandRuntimeContext
}

async function deliverSentEvents(em: ReturnType<typeof buildEntityManager>): Promise<void> {
  const sent = emitted.filter((entry) => entry.eventId === 'forms.invitation.sent')
  emitted.length = 0
  for (const entry of sent) {
    await handleInvitationSent(
      entry.payload as {
        invitationId: string
        distributionId: string
        source?: 'create' | 'send'
        budgetReserved?: boolean
      },
      { ...entry.scope, container: buildContainer(em) },
    )
  }
}

describe('forms invitation e-mail (RL-11 & #14952)', () => {
  const originalAppUrl = process.env.APP_URL

  beforeEach(() => {
    process.env.APP_URL = 'https://forms.example.test'
    emitted.length = 0
    invitationStore.clear()
    sendEmailMock.mockClear()
    reserveBudgetMock.mockReset()
    reserveBudgetMock.mockResolvedValue(null)
    budgetAvailable = true
  })

  afterAll(() => {
    if (originalAppUrl === undefined) delete process.env.APP_URL
    else process.env.APP_URL = originalAppUrl
  })

  it('sends exactly one tenant-scoped e-mail, with the personal link, when an invitation is created', async () => {
    const em = buildEntityManager()

    await createInvitationCommand.execute(
      {
        tenantId,
        organizationId,
        distributionId,
        recipients: [{ email: 'recipient@example.test', name: 'Recipient' }],
      },
      buildCommandContext(em),
    )
    const sentEvents = emitted.filter((entry) => entry.eventId === 'forms.invitation.sent')
    expect(sentEvents).toHaveLength(1)
    expect(sentEvents[0].payload.source).toBe('create')

    await deliverSentEvents(em)

    expect(reserveBudgetMock).toHaveBeenCalledTimes(1)
    expect(reserveBudgetMock).toHaveBeenCalledWith(
      { tenantId, userId: actorUserId },
      ['recipient@example.test'],
    )
    expect(sendEmailMock).toHaveBeenCalledTimes(1)
    expect(sendEmailMock).toHaveBeenCalledWith(expect.objectContaining({
      to: 'recipient@example.test',
      tenantId,
      organizationId,
    }))
    const element = sendEmailMock.mock.calls[0][0].react
    expect(JSON.stringify(element.props)).toContain('https://forms.example.test/i/')
    expect(JSON.stringify(element.props)).toContain('Hi Recipient,')
  })

  it.each([1, 2])('sends a tenant-scoped reminder without a link on send #%i and reserves budget once per send', async (sendCount) => {
    const em = buildEntityManager()
    await createInvitationCommand.execute(
      {
        tenantId,
        organizationId,
        distributionId,
        recipients: [{ email: 'recipient@example.test' }],
      },
      buildCommandContext(em),
    )
    await deliverSentEvents(em)
    sendEmailMock.mockClear()
    reserveBudgetMock.mockClear()
    const [invitationId] = Array.from(invitationStore.keys())

    for (let attempt = 0; attempt < sendCount; attempt += 1) {
      await sendInvitationCommand.execute(
        { tenantId, organizationId, invitationId },
        buildCommandContext(em),
      )
    }
    const sentEvents = emitted.filter((entry) => entry.eventId === 'forms.invitation.sent')
    expect(sentEvents.map((entry) => entry.payload.source)).toEqual(Array(sendCount).fill('send'))
    expect(sentEvents.map((entry) => entry.payload.budgetReserved)).toEqual(Array(sendCount).fill(true))

    await deliverSentEvents(em)

    // Budget was charged synchronously in `forms.invitation.send` and not double-charged in the subscriber.
    expect(reserveBudgetMock).toHaveBeenCalledTimes(sendCount)
    expect(sendEmailMock).toHaveBeenCalledTimes(sendCount)
    for (const call of sendEmailMock.mock.calls) {
      expect(call[0]).toMatchObject({ tenantId, organizationId })
      expect(JSON.stringify(call[0].react.props)).not.toContain('/i/')
      expect(JSON.stringify(call[0].react.props)).toContain('Hi recipient@example.test,')
    }
  })

  it('still sends the scoped reminder when the optional source is absent, after charging externalEmailBudget', async () => {
    const em = buildEntityManager()
    const invitationId = '55555555-5555-4555-8555-555555555555'
    invitationStore.set(invitationId, {
      id: invitationId,
      tenantId,
      organizationId,
      distributionId,
      recipientEmail: 'legacy@example.test',
      createdBy: actorUserId,
    })

    await handleInvitationSent(
      { invitationId, distributionId },
      { tenantId, organizationId, container: buildContainer(em) },
    )

    expect(reserveBudgetMock).toHaveBeenCalledTimes(1)
    expect(reserveBudgetMock).toHaveBeenCalledWith(
      { tenantId, userId: actorUserId },
      'legacy@example.test',
    )
    expect(sendEmailMock).toHaveBeenCalledTimes(1)
    expect(sendEmailMock).toHaveBeenCalledWith(expect.objectContaining({
      to: 'legacy@example.test',
      tenantId,
      organizationId,
    }))
  })

  it.each([
    {},
    { tenantId },
    { organizationId },
    { tenantId, organizationId: 'another-organization' },
    { tenantId: 'another-tenant', organizationId },
  ])('skips reminders outside the invitation scope', async (scope) => {
    const em = buildEntityManager()
    const invitationId = '55555555-5555-4555-8555-555555555555'
    invitationStore.set(invitationId, { id: invitationId, distributionId, tenantId, organizationId, recipientEmail: 'qa@example.test' })
    await handleInvitationSent({ invitationId, distributionId, source: 'send' }, {
      ...scope,
      container: buildContainer(em),
    })
    expect(reserveBudgetMock).not.toHaveBeenCalled()
    expect(sendEmailMock).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  describe('external email budget enforcement (#14952)', () => {
    it('rejects forms.invitation.create with 429 and headers without creating invitations or calling sendEmail', async () => {
      const em = buildEntityManager()
      reserveBudgetMock.mockResolvedValueOnce(
        Response.json(
          { error: 'Daily external recipient limit reached. Try again tomorrow.' },
          { status: 429, headers: { 'Retry-After': '3600', 'X-RateLimit-Reset': '3600' } },
        ),
      )

      let caught: unknown
      try {
        await createInvitationCommand.execute(
          {
            tenantId,
            organizationId,
            distributionId,
            recipients: [
              { email: 'one@example.test', name: 'One' },
              { email: 'two@example.test', name: 'Two' },
            ],
          },
          buildCommandContext(em),
        )
      } catch (error) {
        caught = error
      }

      expect(isCrudHttpError(caught)).toBe(true)
      const routeResponse = handleRouteError('invitations.POST', caught)
      expect(routeResponse.status).toBe(429)
      expect(routeResponse.headers.get('Retry-After')).toBe('3600')
      expect(routeResponse.headers.get('X-RateLimit-Reset')).toBe('3600')
      await expect(routeResponse.json()).resolves.toEqual({
        error: 'Daily external recipient limit reached. Try again tomorrow.',
      })
      expect(em.create).not.toHaveBeenCalled()
      expect(em.persist).not.toHaveBeenCalled()
      expect(em.flush).not.toHaveBeenCalled()
      expect(emitted).toHaveLength(0)
      expect(sendEmailMock).not.toHaveBeenCalled()
    })

    it('fails closed with 503 on create when externalEmailBudget is unavailable or throws', async () => {
      const em = buildEntityManager()
      budgetAvailable = false

      await expect(
        createInvitationCommand.execute(
          {
            tenantId,
            organizationId,
            distributionId,
            recipients: [{ email: 'one@example.test' }],
          },
          buildCommandContext(em),
        ),
      ).rejects.toMatchObject({ status: 503 })
      expect(em.create).not.toHaveBeenCalled()
      expect(sendEmailMock).not.toHaveBeenCalled()

      budgetAvailable = true
      reserveBudgetMock.mockRejectedValueOnce(new Error('db unavailable'))
      await expect(
        createInvitationCommand.execute(
          {
            tenantId,
            organizationId,
            distributionId,
            recipients: [{ email: 'one@example.test' }],
          },
          buildCommandContext(em),
        ),
      ).rejects.toMatchObject({ status: 503 })
      expect(em.create).not.toHaveBeenCalled()
      expect(sendEmailMock).not.toHaveBeenCalled()

      // Container resolution error (e.g. broken nested DI dependency) also fails closed with 503.
      const brokenCtx = buildCommandContext(em)
      ;(brokenCtx.container as { resolve: (name: string) => unknown }).resolve = (name: string) => {
        if (name === 'em') return em
        if (name === 'externalEmailBudget') throw new Error('broken nested dependency')
        return undefined
      }
      await expect(
        createInvitationCommand.execute(
          {
            tenantId,
            organizationId,
            distributionId,
            recipients: [{ email: 'broken@example.test' }],
          },
          brokenCtx,
        ),
      ).rejects.toMatchObject({ status: 503 })
      expect(em.create).not.toHaveBeenCalled()
      expect(sendEmailMock).not.toHaveBeenCalled()
    })

    it('uses API key keyId/userId UUID and fails closed on non-UUID subject', async () => {
      const em = buildEntityManager()
      const apiKeyId = '77777777-7777-4777-8777-777777777777'

      await createInvitationCommand.execute(
        {
          tenantId,
          organizationId,
          distributionId,
          recipients: [{ email: 'apikey@example.test' }],
        },
        buildCommandContext(em, { sub: `api_key:${apiKeyId}`, isApiKey: true, keyId: apiKeyId }),
      )
      expect(reserveBudgetMock).toHaveBeenCalledWith(
        { tenantId, userId: apiKeyId },
        ['apikey@example.test'],
      )

      sendEmailMock.mockClear()
      await expect(
        createInvitationCommand.execute(
          {
            tenantId,
            organizationId,
            distributionId,
            recipients: [{ email: 'blocked@example.test' }],
          },
          buildCommandContext(em, { sub: 'not-a-uuid', isApiKey: true, keyId: 'not-a-uuid' }),
        ),
      ).rejects.toMatchObject({ status: 503 })
      expect(sendEmailMock).not.toHaveBeenCalled()
    })

    it('does not charge externalEmailBudget for open distributions or recipients without email', async () => {
      const openEm = buildEntityManager('open')
      await createInvitationCommand.execute(
        {
          tenantId,
          organizationId,
          distributionId,
          recipients: [{ email: 'ignored@example.test' }],
        },
        buildCommandContext(openEm),
      )
      expect(reserveBudgetMock).not.toHaveBeenCalled()
      expect(sendEmailMock).not.toHaveBeenCalled()

      const personalEm = buildEntityManager('personal')
      await createInvitationCommand.execute(
        {
          tenantId,
          organizationId,
          distributionId,
          recipients: [{ name: 'No Email Recipient' }],
        },
        buildCommandContext(personalEm),
      )
      expect(reserveBudgetMock).not.toHaveBeenCalled()
      expect(sendEmailMock).not.toHaveBeenCalled()
    })

    it('charges duplicate recipients in one batch separately and short-circuits remaining duplicates once budget returns 429', async () => {
      const em = buildEntityManager()
      reserveBudgetMock
        .mockResolvedValueOnce(null) // initial batch reservation covers the first copy
        .mockResolvedValueOnce(
          Response.json({ error: 'Too many requests' }, { status: 429, headers: { 'Retry-After': '60' } }),
        )

      const result = await createInvitationCommand.execute(
        {
          tenantId,
          organizationId,
          distributionId,
          recipients: [
            { email: 'same@example.test', name: 'Copy 1' },
            { email: 'SAME@example.test', name: 'Copy 2' },
            { email: 'same@example.test', name: 'Copy 3' },
          ],
        },
        buildCommandContext(em),
      )

      expect(result.invitations).toHaveLength(3)
      // Short-circuits after Copy 2 hits 429 instead of calling reserve again for Copy 3.
      expect(reserveBudgetMock).toHaveBeenCalledTimes(2)
      expect(sendEmailMock).toHaveBeenCalledTimes(1)
      expect(invitationStore.get(result.invitations[1].id)).toMatchObject({
        status: 'pending',
        lastError: 'Too many requests',
      })
      expect(invitationStore.get(result.invitations[2].id)).toMatchObject({
        status: 'pending',
        lastError: 'Too many requests',
      })
    })

    it('rejects forms.invitation.send (resend) with 429 without incrementing sendCount or emitting events', async () => {
      const em = buildEntityManager()
      const invitationId = '88888888-8888-4888-8888-888888888888'
      const invitation = {
        id: invitationId,
        tenantId,
        organizationId,
        distributionId,
        recipientEmail: 'resend@example.test',
        status: 'sent',
        sendCount: 1,
        sentAt: new Date('2026-01-01T00:00:00.000Z'),
      }
      invitationStore.set(invitationId, invitation)
      reserveBudgetMock.mockResolvedValueOnce(
        Response.json(
          { error: 'Too many requests' },
          { status: 429, headers: { 'Retry-After': '1800' } },
        ),
      )

      let caught: unknown
      try {
        await sendInvitationCommand.execute(
          { tenantId, organizationId, invitationId },
          buildCommandContext(em),
        )
      } catch (error) {
        caught = error
      }

      expect(isCrudHttpError(caught)).toBe(true)
      const routeResponse = handleRouteError('invitations.send.POST', caught)
      expect(routeResponse.status).toBe(429)
      expect(routeResponse.headers.get('Retry-After')).toBe('1800')
      expect(invitation.sendCount).toBe(1)
      expect(em.flush).not.toHaveBeenCalled()
      expect(emitted).toHaveLength(0)
      expect(sendEmailMock).not.toHaveBeenCalled()
    })

    it('does not call sendEmail in subscriber when budget is exhausted or unavailable on unreserved events', async () => {
      const em = buildEntityManager()
      const invitationId = '99999999-9999-4999-8999-999999999999'
      const invitation = {
        id: invitationId,
        tenantId,
        organizationId,
        distributionId,
        recipientEmail: 'direct@example.test',
        createdBy: actorUserId,
        lastError: null as string | null,
      }
      invitationStore.set(invitationId, invitation)
      reserveBudgetMock.mockResolvedValueOnce(
        Response.json({ error: 'Daily external recipient limit reached. Try again tomorrow.' }, { status: 429 }),
      )

      await handleInvitationSent(
        { invitationId, distributionId, source: 'send' },
        { tenantId, organizationId, container: buildContainer(em) },
      )

      expect(sendEmailMock).not.toHaveBeenCalled()
      expect(invitation.lastError).toBe('Daily external recipient limit reached. Try again tomorrow.')

      budgetAvailable = false
      invitation.lastError = null
      await handleInvitationSent(
        { invitationId, distributionId, source: 'send' },
        { tenantId, organizationId, container: buildContainer(em) },
      )
      expect(sendEmailMock).not.toHaveBeenCalled()
      expect(invitation.lastError).toBe('external email budget unavailable')
    })
  })
})
