/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { Form, FormDistribution, FormInvitation, FormSubmission } from '../data/entities'
import { DistributionService } from '../services/distribution-service'
import { hashInvitationToken } from '../services/distribution-token'
import type { StartArgs, StartOptions } from '../services/submission-service'

const ORG_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const NOW = new Date('2026-12-26T12:00:00Z')
const TOKEN = 'invitation-token'

type Row = Record<string, unknown> & { id: string }
type Tracked = { table: string; row: Row }

/** Committed rows plus one row lock held until the owning transaction ends. */
class LockingStore {
  readonly tables = new Map<string, Map<string, Row>>()
  private lock: Promise<void> = Promise.resolve()

  put(entity: { name: string }, row: Row): Row {
    const table = this.tables.get(entity.name) ?? new Map<string, Row>()
    table.set(row.id, { ...row })
    this.tables.set(entity.name, table)
    return row
  }

  rows(entity: { name: string }): Row[] {
    return Array.from(this.tables.get(entity.name)?.values() ?? [])
  }

  async acquire(): Promise<() => void> {
    const previous = this.lock
    let release: () => void = () => undefined
    this.lock = new Promise((resolve) => { release = resolve })
    await previous
    return release
  }

  em(transaction?: { tracked: Tracked[]; release?: () => void }) {
    const findOne = async (entity: { name: string }, where: Record<string, unknown>, options?: { lockMode?: unknown }) => {
      if (options?.lockMode !== undefined && transaction && !transaction.release) {
        transaction.release = await this.acquire()
      }
      const found = this.rows(entity).find((row) =>
        Object.entries(where).every(([key, value]) => (row[key] ?? null) === (value ?? null)))
      if (!found) return null
      const copy = { ...found }
      transaction?.tracked.push({ table: entity.name, row: copy })
      return copy
    }
    return {
      findOne,
      create: (entity: { name: string }, data: Row) => Object.assign({ ...data }, { __entity: entity.name }),
      persist: (row: Row) => {
        if (transaction) transaction.tracked.push({ table: String(row.__entity), row })
        else this.put({ name: String(row.__entity) }, row)
      },
      flush: async () => undefined,
      transactional: async <T>(callback: (trx: unknown) => Promise<T>): Promise<T> => {
        const own: { tracked: Tracked[]; release?: () => void } = { tracked: [] }
        try {
          const result = await callback(this.em(own))
          for (const { table, row } of own.tracked) this.put({ name: table }, row)
          return result
        } finally {
          own.release?.()
        }
      },
    }
  }
}

function setup(invitationOverrides: Partial<Row> = {}) {
  const store = new LockingStore()
  const formId = randomUUID()
  const distribution = store.put(FormDistribution, {
    id: randomUUID(), formId, organizationId: ORG_ID, tenantId: TENANT_ID, status: 'active', defaultLocale: 'en',
  })
  store.put(Form, { id: formId, key: 'consent_form', organizationId: ORG_ID, tenantId: TENANT_ID })
  const invitation = store.put(FormInvitation, {
    id: randomUUID(), distributionId: distribution.id, organizationId: ORG_ID, tenantId: TENANT_ID,
    status: 'opened', submissionId: null, tokenHash: hashInvitationToken(TOKEN), locale: null, expiresAt: null,
    ...invitationOverrides,
  })
  const submissionService = {
    start: jest.fn(async (input: StartArgs, options?: StartOptions) => {
      const em = store.em()
      return em.transactional(async (trx) => {
        const submission = { id: randomUUID(), __entity: FormSubmission.name, startedBy: input.startedBy }
        await options?.beforeCreate?.(trx as never, submission.id)
        ;(trx as ReturnType<LockingStore['em']>).persist(submission)
        return { submission, actors: [{ userId: input.startedBy, role: 'participant' }] }
      })
    }),
    getCurrent: jest.fn(async ({ submissionId }: { submissionId: string }) => ({
      submission: store.rows(FormSubmission).find((row) => row.id === submissionId),
      actors: [{ userId: invitation.id, role: 'participant' }],
    })),
  }
  const emitEvent = jest.fn()
  const service = new DistributionService({
    emFactory: () => store.em() as never,
    submissionService: submissionService as never,
    emitEvent,
    now: () => NOW,
  })
  const begin = (seen: Row = { ...invitation }) => service.beginAnonymous({
    distribution: distribution as unknown as FormDistribution,
    invitation: seen as unknown as FormInvitation,
  })
  const commit = (changes: Partial<Row>) => store.put(FormInvitation, { ...readInvitation(), ...changes } as Row)
  const readInvitation = () => store.rows(FormInvitation).find((row) => row.id === invitation.id) as Row
  return { store, service, submissionService, emitEvent, invitation, distribution, begin, commit, readInvitation }
}

const originalTokenSecret = process.env.FORMS_DISTRIBUTION_TOKEN_SECRET
beforeAll(() => { process.env.FORMS_DISTRIBUTION_TOKEN_SECRET = 'test-single-response-secret' })
afterAll(() => {
  if (originalTokenSecret === undefined) delete process.env.FORMS_DISTRIBUTION_TOKEN_SECRET
  else process.env.FORMS_DISTRIBUTION_TOKEN_SECRET = originalTokenSecret
})

describe('a personal invitation stores one response', () => {
  it('links the submission to the invitation when it is started', async () => {
    const world = setup()
    const result = await world.begin()

    expect(world.store.rows(FormSubmission).map((row) => row.id)).toEqual([result.view.submission.id])
    expect(world.readInvitation()).toMatchObject({
      status: 'started', submissionId: result.view.submission.id, startedAt: NOW, locale: 'en',
    })
  })

  it('gives parallel starts the same submission', async () => {
    const world = setup()
    const results = await Promise.all([world.begin(), world.begin(), world.begin()])

    expect(world.store.rows(FormSubmission)).toHaveLength(1)
    expect(new Set(results.map((result) => result.view.submission.id)).size).toBe(1)
    expect(results.every((result) => result.accessToken.length > 0)).toBe(true)
  })

  it('resumes the unfinished response when the invitee comes back', async () => {
    const world = setup()
    const first = await world.begin()
    const second = await world.begin(world.readInvitation())

    expect(second.view.submission.id).toBe(first.view.submission.id)
    expect(world.submissionService.start).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['revoked', { status: 'revoked' }, 'GONE'],
    ['submitted', { status: 'submitted' }, 'GONE'],
    ['expired', { expiresAt: NOW }, 'GONE'],
    ['erased', { tokenHash: null }, 'NOT_FOUND'],
  ])('refuses to start once the invitation has been %s', async (_state, changes, code) => {
    const world = setup()
    const seen = { ...world.invitation }
    const committed = world.commit(changes)

    await expect(world.begin(seen)).rejects.toMatchObject({ code })
    expect(world.store.rows(FormSubmission)).toHaveLength(0)
    expect(world.readInvitation()).toEqual(committed)
  })

  it('reports a start that did not link its invitation', async () => {
    const world = setup()
    await expect(world.service.beginAnonymous({
      distribution: world.distribution as unknown as FormDistribution,
      invitation: world.invitation as unknown as FormInvitation,
      startSubmission: async () => ({ submission: { id: randomUUID() }, actors: [] }) as never,
    })).rejects.toThrow('[internal]')
  })
})

describe('opening a personal invitation', () => {
  it('marks a sent invitation opened once', async () => {
    const world = setup({ status: 'sent' })
    const { invitation } = await world.service.resolveByToken(TOKEN)
    await world.service.resolveByToken(TOKEN)

    expect(invitation.status).toBe('opened')
    expect(world.readInvitation()).toMatchObject({ status: 'opened', openedAt: NOW })
    expect(world.emitEvent).toHaveBeenCalledTimes(1)
  })

  it('keeps a revoke that is committed while the invitation is being opened', async () => {
    const world = setup({ status: 'sent' })
    const acquire = world.store.acquire.bind(world.store)
    jest.spyOn(world.store, 'acquire').mockImplementationOnce(async () => {
      world.commit({ status: 'revoked' })
      return acquire()
    })

    await expect(world.service.resolveByToken(TOKEN)).rejects.toMatchObject({ code: 'GONE' })
    expect(world.readInvitation().status).toBe('revoked')
    expect(world.emitEvent).not.toHaveBeenCalled()
  })
})
