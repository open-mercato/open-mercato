import 'reflect-metadata'

type Scope = { tenantId: string; organizationId: string }
const emitted: Array<{ eventId: string; payload: Record<string, unknown>; scope?: Scope }> = []
const reportErrorMock = jest.fn()

jest.mock('../events', () => ({
  emitFormsEvent: jest.fn(async (eventId: string, payload: Record<string, unknown>, scope?: Scope) => {
    emitted.push({ eventId, payload, scope })
  }),
}))

jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: jest.fn(() => ({ reportError: reportErrorMock })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: jest.requireActual('@open-mercato/shared/lib/i18n/translate').createFallbackTranslator({
      'forms.invitation.email.greeting': 'Hi {name},',
    }),
  })),
}))

const invitationStore = new Map<string, Record<string, unknown>>()
/** Changes committed by another request; the loaded row shows them only after a refreshing read. */
const committedElsewhere = new Map<string, Record<string, unknown>>()
let openTransactions = 0

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async (
    _em: unknown,
    _entity: unknown,
    where: Record<string, unknown>,
    options?: { lockMode?: unknown; refresh?: boolean },
  ) => {
    if (options?.lockMode !== undefined && openTransactions === 0) throw new Error('[internal] lock outside a transaction')
    const row = invitationStore.get(String(where.id))
    if (!row) return null
    if (options?.refresh) Object.assign(row, committedElsewhere.get(String(where.id)))
    return Object.entries(where).every(([key, value]) => (row[key] ?? null) === value) ? row : null
  }),
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { sendEmail } from '@open-mercato/shared/lib/email/send'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { EXTERNAL_EMAIL_BUDGET_SERVICE } from '@open-mercato/core/helpers/email/externalEmailBudget'
import { createInvitationCommand, sendInvitationCommand } from '../commands/invitation'
import handleInvitationSent from '../subscribers/invitation-email'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const distributionId = '33333333-3333-4333-8333-333333333333'
const userId = '66666666-6666-4666-8666-666666666666'

const sendEmailMock = sendEmail as jest.Mock
const reserveBudgetMock = jest.fn<Promise<Response | null>, [unknown, unknown, unknown?]>()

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
    transactional: async <Result,>(work: (trx: unknown) => Promise<Result>): Promise<Result> => {
      openTransactions += 1
      try {
        return await work(em)
      } finally {
        openTransactions -= 1
      }
    },
  }
  return em
}

function buildCommandContext(
  em: ReturnType<typeof buildEntityManager>,
  options: {
    auth?: Record<string, unknown>
    includeBudget?: boolean
    resolveBudgetThrows?: Error
  } = {},
): CommandRuntimeContext {
  const includeBudget = options.includeBudget ?? true
  return {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === EXTERNAL_EMAIL_BUDGET_SERVICE) {
          if (options.resolveBudgetThrows) throw options.resolveBudgetThrows
          if (includeBudget) return { reserve: reserveBudgetMock }
        }
        return undefined
      },
      hasRegistration: (name: string) => name === 'em' || (includeBudget && name === EXTERNAL_EMAIL_BUDGET_SERVICE),
    },
    auth: options.auth ?? { sub: userId, tenantId, orgId: organizationId },
    organizationScope: null,
    selectedOrganizationId: organizationId,
    organizationIds: [organizationId],
  } as unknown as CommandRuntimeContext
}

async function deliverSentEvents(
  em: ReturnType<typeof buildEntityManager>,
  options: { includeBudget?: boolean } = {},
): Promise<void> {
  const includeBudget = options.includeBudget ?? true
  const sent = emitted.filter((entry) => entry.eventId === 'forms.invitation.sent')
  emitted.length = 0
  for (const entry of sent) {
    await handleInvitationSent(
      entry.payload as { invitationId: string; distributionId: string; source?: 'create' | 'send'; budgetReserved?: boolean },
      {
        ...entry.scope,
        container: {
          resolve: <T,>(name: string) => {
            if (name === 'em') return em as T
            if (name === EXTERNAL_EMAIL_BUDGET_SERVICE && includeBudget) {
              return { reserve: reserveBudgetMock } as T
            }
            return undefined as T
          },
        },
      },
    )
  }
}

describe('forms invitation e-mail (RL-11 & #14952)', () => {
  const originalAppUrl = process.env.APP_URL

  beforeEach(() => {
    process.env.APP_URL = 'https://forms.example.test'
    emitted.length = 0
    invitationStore.clear()
    committedElsewhere.clear()
    sendEmailMock.mockReset()
    sendEmailMock.mockResolvedValue(undefined)
    reportErrorMock.mockClear()
    reserveBudgetMock.mockReset()
    reserveBudgetMock.mockResolvedValue(null)
  })

  afterAll(() => {
    if (originalAppUrl === undefined) delete process.env.APP_URL
    else process.env.APP_URL = originalAppUrl
  })

  it('sends exactly one e-mail with tenant/org scope and the personal link when an invitation is created', async () => {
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
      { tenantId, userId },
      ['recipient@example.test'],
      { windowCost: 1 },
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

  it.each([1, 2])('sends a reminder without a link on send #%i (send and resend) and charges budget once per send', async (sendCount) => {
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

    expect(reserveBudgetMock).toHaveBeenCalledTimes(sendCount)
    expect(sendEmailMock).toHaveBeenCalledTimes(sendCount)
    for (const call of sendEmailMock.mock.calls) {
      expect(call[0]).toMatchObject({ to: 'recipient@example.test', tenantId, organizationId })
      expect(JSON.stringify(call[0].react.props)).not.toContain('/i/')
      expect(JSON.stringify(call[0].react.props)).toContain('Hi recipient@example.test,')
    }
  })

  describe('status changes committed while an invitation is being sent', () => {
    const sentEvents = () => emitted.filter((entry) => entry.eventId === 'forms.invitation.sent')
    const create = (emails: string[]) => createInvitationCommand.execute(
      { tenantId, organizationId, distributionId, recipients: emails.map((email) => ({ email })) },
      buildCommandContext(buildEntityManager()),
    )
    const storeInvitation = (status: string) => {
      const invitation = {
        id: '55555555-5555-4555-8555-555555555555', tenantId, organizationId, distributionId,
        recipientEmail: 'resend@example.test', status, sendCount: 1, sentAt: null,
      }
      invitationStore.set(invitation.id, invitation)
      return invitation
    }
    const resend = (invitationId: string) => sendInvitationCommand.execute(
      { tenantId, organizationId, invitationId },
      buildCommandContext(buildEntityManager()),
    )

    it.each([['revoked', 0], ['opened', 1]])('create keeps an invitation %s', async (status, events) => {
      sendEmailMock.mockImplementationOnce(async () => {
        committedElsewhere.set(Array.from(invitationStore.keys())[0], { status })
      })

      await create(['recipient@example.test'])

      const [invitation] = Array.from(invitationStore.values())
      expect(invitation).toMatchObject({ status, sendCount: 1, sentAt: expect.any(Date) })
      expect(sentEvents()).toHaveLength(events)
    })

    it('create sends no e-mail for an invitation revoked before its turn', async () => {
      sendEmailMock.mockImplementationOnce(async () => {
        committedElsewhere.set(Array.from(invitationStore.keys())[1], { status: 'revoked' })
      })

      await create(['first@example.test', 'second@example.test', 'third@example.test'])

      expect(sendEmailMock.mock.calls.map(([message]) => message.to)).toEqual(['first@example.test', 'third@example.test'])
      expect(Array.from(invitationStore.values()).map((row) => row.status)).toEqual(['sent', 'revoked', 'sent'])
      expect(sentEvents()).toHaveLength(2)
    })

    it.each(['revoked', 'submitted'])('resend answers 409 when the invitation is %s by then', async (status) => {
      const invitation = storeInvitation('opened')
      reserveBudgetMock.mockImplementationOnce(async () => {
        committedElsewhere.set(invitation.id, { status })
        return null
      })

      await expect(resend(invitation.id)).rejects.toMatchObject({
        status: 409,
        body: { error: `forms.errors.invitation_${status}` },
      })
      expect(invitation).toMatchObject({ status, sendCount: 1, sentAt: null })
      expect(sentEvents()).toHaveLength(0)
    })

    it.each([['pending', 'sent'], ['opened', 'sent'], ['started', 'started']])(
      'resend turns %s into %s',
      async (stored, expected) => {
        const invitation = storeInvitation('sent')
        committedElsewhere.set(invitation.id, { status: stored })

        await resend(invitation.id)

        expect(invitation).toMatchObject({ status: expected, sendCount: 2, sentAt: expect.any(Date) })
        expect(sentEvents()).toHaveLength(1)
      },
    )

    it.each(['revoked', 'submitted'])('sends no reminder for an invitation that is %s by then', async (status) => {
      const invitation = storeInvitation('opened')
      await resend(invitation.id)
      invitation.status = status

      await deliverSentEvents(buildEntityManager())

      expect(sendEmailMock).not.toHaveBeenCalled()
    })

    it.each([['sent', 'opened'], ['revoked', 'revoked'], ['submitted', 'submitted']])(
      'undoing a send turns %s into %s',
      async (stored, expected) => {
        const invitation = storeInvitation('sent')
        committedElsewhere.set(invitation.id, { status: stored })
        const before = { id: invitation.id, tenantId, organizationId, status: 'opened', sentAt: null, sendCount: 1 }

        await sendInvitationCommand.undo?.({
          input: { tenantId, organizationId, invitationId: invitation.id },
          logEntry: { commandPayload: { undo: { before } } },
          ctx: buildCommandContext(buildEntityManager()),
        } as unknown as Parameters<NonNullable<typeof sendInvitationCommand.undo>>[0])

        expect(invitation.status).toBe(expected)
      },
    )
  })

  it('still sends the scoped reminder when the optional source is absent, charging budget in subscriber', async () => {
    const em = buildEntityManager()
    const invitationId = '55555555-5555-4555-8555-555555555555'
    invitationStore.set(invitationId, {
      id: invitationId,
      tenantId,
      organizationId,
      distributionId,
      recipientEmail: 'legacy@example.test',
      createdBy: userId,
    })

    await handleInvitationSent(
      { invitationId, distributionId },
      {
        tenantId,
        organizationId,
        container: {
          resolve: <T,>(name: string) => {
            if (name === 'em') return em as T
            if (name === EXTERNAL_EMAIL_BUDGET_SERVICE) return { reserve: reserveBudgetMock } as T
            return undefined as T
          },
        },
      },
    )

    expect(reserveBudgetMock).toHaveBeenCalledTimes(1)
    expect(reserveBudgetMock).toHaveBeenCalledWith({ tenantId, userId }, 'legacy@example.test', { windowCost: 1 })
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
      container: { resolve: <T,>() => em as T },
    })
    expect(sendEmailMock).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  describe('external email budget enforcement (#14952)', () => {
    it('rejects bulk invitation creation with 429 and headers without creating records or sending mail when budget is exhausted', async () => {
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
              { email: 'first@example.test', name: 'First' },
              { email: 'second@example.test', name: 'Second' },
            ],
          },
          buildCommandContext(em),
        )
      } catch (error) {
        caught = error
      }

      expect(caught).toBeInstanceOf(CrudHttpError)
      const httpError = caught as CrudHttpError
      expect(httpError.status).toBe(429)
      expect(httpError.body).toEqual({ error: 'Daily external recipient limit reached. Try again tomorrow.' })
      expect(new Headers(httpError.headers).get('retry-after')).toBe('3600')
      expect(reserveBudgetMock).toHaveBeenCalledTimes(1)
      expect(reserveBudgetMock).toHaveBeenCalledWith(
        { tenantId, userId },
        ['first@example.test', 'second@example.test'],
        { windowCost: 2 },
      )
      expect(em.create).not.toHaveBeenCalled()
      expect(em.persist).not.toHaveBeenCalled()
      expect(em.flush).not.toHaveBeenCalled()
      expect(sendEmailMock).not.toHaveBeenCalled()
      expect(emitted).toHaveLength(0)
    })

    it('charges total outbound email count atomically in one call (including duplicate addresses in a batch)', async () => {
      const em = buildEntityManager()
      reserveBudgetMock.mockResolvedValueOnce(
        Response.json({ error: 'Too many requests' }, { status: 429, headers: { 'Retry-After': '60' } }),
      )

      await expect(
        createInvitationCommand.execute(
          {
            tenantId,
            organizationId,
            distributionId,
            recipients: [
              { email: 'Victim@example.test', name: 'Copy 1' },
              { email: 'other@example.test', name: 'Other' },
              { email: 'victim@example.test', name: 'Copy 2' },
            ],
          },
          buildCommandContext(em),
        ),
      ).rejects.toMatchObject({ status: 429 })

      expect(reserveBudgetMock).toHaveBeenCalledTimes(1)
      expect(reserveBudgetMock).toHaveBeenCalledWith(
        { tenantId, userId },
        ['Victim@example.test', 'other@example.test', 'victim@example.test'],
        { windowCost: 3 },
      )
      expect(em.create).not.toHaveBeenCalled()
      expect(sendEmailMock).not.toHaveBeenCalled()
    })

    it('fails closed with 503 and reports error when externalEmailBudget is unavailable, fails construction, or throws', async () => {
      const em = buildEntityManager()
      await expect(
        createInvitationCommand.execute(
          {
            tenantId,
            organizationId,
            distributionId,
            recipients: [{ email: 'recipient@example.test' }],
          },
          buildCommandContext(em, { includeBudget: false }),
        ),
      ).rejects.toMatchObject({ status: 503 })
      expect(sendEmailMock).not.toHaveBeenCalled()

      const resolveFailure = new Error('nested DI failure')
      await expect(
        createInvitationCommand.execute(
          {
            tenantId,
            organizationId,
            distributionId,
            recipients: [{ email: 'recipient@example.test' }],
          },
          buildCommandContext(em, { resolveBudgetThrows: resolveFailure }),
        ),
      ).rejects.toMatchObject({ status: 503 })
      expect(reportErrorMock).toHaveBeenCalledWith(resolveFailure, expect.objectContaining({
        module: 'forms',
        code: 'forms.invitation_email_budget_failed',
        attributes: { tenantId },
      }))

      reportErrorMock.mockClear()
      const reserveFailure = new Error('db unavailable')
      reserveBudgetMock.mockRejectedValueOnce(reserveFailure)
      await expect(
        createInvitationCommand.execute(
          {
            tenantId,
            organizationId,
            distributionId,
            recipients: [{ email: 'recipient@example.test' }],
          },
          buildCommandContext(em),
        ),
      ).rejects.toMatchObject({ status: 503 })
      expect(reportErrorMock).toHaveBeenCalledWith(reserveFailure, expect.objectContaining({
        module: 'forms',
        code: 'forms.invitation_email_budget_failed',
        attributes: { tenantId },
      }))
      expect(sendEmailMock).not.toHaveBeenCalled()
    })

    it('uses userId ahead of keyId for API-key callers and fails closed for non-UUID subjects', async () => {
      const em = buildEntityManager()
      const apiKeyId = '77777777-7777-4777-8777-777777777777'
      const actingUserId = '88888888-8888-4888-8888-888888888888'

      await createInvitationCommand.execute(
        {
          tenantId,
          organizationId,
          distributionId,
          recipients: [{ email: 'apikey-user@example.test' }],
        },
        buildCommandContext(em, {
          auth: { sub: `api_key:${apiKeyId}`, isApiKey: true, userId: actingUserId, keyId: apiKeyId, tenantId, orgId: organizationId },
        }),
      )
      expect(reserveBudgetMock).toHaveBeenCalledWith(
        { tenantId, userId: actingUserId },
        ['apikey-user@example.test'],
        { windowCost: 1 },
      )

      reserveBudgetMock.mockClear()
      await createInvitationCommand.execute(
        {
          tenantId,
          organizationId,
          distributionId,
          recipients: [{ email: 'apikey@example.test' }],
        },
        buildCommandContext(em, {
          auth: { sub: `api_key:${apiKeyId}`, isApiKey: true, keyId: apiKeyId, tenantId, orgId: organizationId },
        }),
      )
      expect(reserveBudgetMock).toHaveBeenCalledWith(
        { tenantId, userId: apiKeyId },
        ['apikey@example.test'],
        { windowCost: 1 },
      )

      await expect(
        createInvitationCommand.execute(
          {
            tenantId,
            organizationId,
            distributionId,
            recipients: [{ email: 'bad@example.test' }],
          },
          buildCommandContext(em, {
            auth: { sub: 'not-a-uuid', tenantId, orgId: organizationId },
          }),
        ),
      ).rejects.toMatchObject({ status: 503 })
    })

    it('skips externalEmailBudget when distribution is not personal or no recipient has an email', async () => {
      const openEm = buildEntityManager('open')
      await createInvitationCommand.execute(
        {
          tenantId,
          organizationId,
          distributionId,
          recipients: [{ email: 'ignored@example.test' }],
        },
        buildCommandContext(openEm, { includeBudget: false }),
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
        buildCommandContext(personalEm, { includeBudget: false }),
      )
      expect(reserveBudgetMock).not.toHaveBeenCalled()
      expect(sendEmailMock).not.toHaveBeenCalled()
    })

    it('rejects invitation resend with 429 without incrementing sendCount or emitting sent event', async () => {
      const em = buildEntityManager()
      const invitationId = '55555555-5555-4555-8555-555555555555'
      const invitation = {
        id: invitationId,
        tenantId,
        organizationId,
        distributionId,
        recipientEmail: 'resend@example.test',
        status: 'sent',
        sendCount: 1,
        sentAt: new Date('2026-12-01T00:00:00.000Z'),
      }
      invitationStore.set(invitationId, invitation)

      reserveBudgetMock.mockResolvedValueOnce(
        Response.json({ error: 'Too many requests' }, { status: 429, headers: { 'Retry-After': '120' } }),
      )

      await expect(
        sendInvitationCommand.execute(
          { tenantId, organizationId, invitationId },
          buildCommandContext(em),
        ),
      ).rejects.toMatchObject({ status: 429 })

      expect(invitation.sendCount).toBe(1)
      expect(em.flush).not.toHaveBeenCalled()
      expect(emitted).toHaveLength(0)
      expect(sendEmailMock).not.toHaveBeenCalled()
    })

    it('enforces budget in handleInvitationSent on denial, unavailable service, throw/DI error, and falls back to tenantId subject', async () => {
      const em = buildEntityManager()
      const invitationId = '55555555-5555-4555-8555-555555555555'
      const invitation: Record<string, unknown> = {
        id: invitationId,
        tenantId,
        organizationId,
        distributionId,
        recipientEmail: 'direct@example.test',
        createdBy: 'not-a-uuid',
        lastError: null,
      }
      invitationStore.set(invitationId, invitation)

      // 1. Falls back to tenantId when createdBy is not a valid UUID and denies on 429
      reserveBudgetMock.mockResolvedValueOnce(
        Response.json({ error: 'Daily external recipient limit reached. Try again tomorrow.' }, { status: 429 }),
      )

      await handleInvitationSent(
        { invitationId, distributionId, source: 'send' },
        {
          tenantId,
          organizationId,
          container: {
            resolve: <T,>(name: string) => {
              if (name === 'em') return em as T
              if (name === EXTERNAL_EMAIL_BUDGET_SERVICE) return { reserve: reserveBudgetMock } as T
              return undefined as T
            },
          },
        },
      )

      expect(reserveBudgetMock).toHaveBeenCalledWith({ tenantId, userId: tenantId }, 'direct@example.test', { windowCost: 1 })
      expect(sendEmailMock).not.toHaveBeenCalled()
      expect(invitation.lastError).toBe('Daily external recipient limit reached. Try again tomorrow.')

      // 2. Service unavailable
      invitation.lastError = null
      await handleInvitationSent(
        { invitationId, distributionId, source: 'send' },
        {
          tenantId,
          organizationId,
          container: {
            resolve: <T,>(name: string) => (name === 'em' ? em : undefined) as T,
          },
        },
      )
      expect(sendEmailMock).not.toHaveBeenCalled()
      expect(invitation.lastError).toBe('external email budget unavailable')

      // 3. Budget reserve throws -> reports telemetry and records lastError without throwing
      invitation.lastError = null
      const budgetFailure = new Error('budget db failure')
      reserveBudgetMock.mockRejectedValueOnce(budgetFailure)
      await handleInvitationSent(
        { invitationId, distributionId, source: 'send' },
        {
          tenantId,
          organizationId,
          container: {
            resolve: <T,>(name: string) => {
              if (name === 'em') return em as T
              if (name === EXTERNAL_EMAIL_BUDGET_SERVICE) return { reserve: reserveBudgetMock } as T
              return undefined as T
            },
          },
        },
      )
      expect(sendEmailMock).not.toHaveBeenCalled()
      expect(invitation.lastError).toBe('external email budget unavailable')
      expect(reportErrorMock).toHaveBeenCalledWith(budgetFailure, expect.objectContaining({
        module: 'forms',
        code: 'forms.invitation_email_budget_failed',
        attributes: { invitationId },
      }))

      // 4. Container resolution throws -> reports telemetry and records lastError without throwing
      invitation.lastError = null
      reportErrorMock.mockClear()
      const resolveFailure = new Error('broken di factory')
      await handleInvitationSent(
        { invitationId, distributionId, source: 'send' },
        {
          tenantId,
          organizationId,
          container: {
            resolve: <T,>(name: string) => {
              if (name === 'em') return em as T
              if (name === EXTERNAL_EMAIL_BUDGET_SERVICE) throw resolveFailure
              return undefined as T
            },
          },
        },
      )
      expect(sendEmailMock).not.toHaveBeenCalled()
      expect(invitation.lastError).toBe('external email budget unavailable')
      expect(reportErrorMock).toHaveBeenCalledWith(resolveFailure, expect.objectContaining({
        module: 'forms',
        code: 'forms.invitation_email_budget_failed',
        attributes: { invitationId },
      }))
    })
  })
})
