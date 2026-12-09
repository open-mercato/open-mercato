const findOneWithDecryptionMock = jest.fn()
const findWithDecryptionMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { UniqueConstraintViolationException } from '@mikro-orm/core'
import { Ms365ContactImport, Ms365ContactImportLink } from '../../data/entities'
import {
  CONTACT_IMPORT_LEASE_TAKEOVER_SECONDS,
  CONTACT_IMPORT_PENDING_LINK_RETENTION_DAYS,
  CONTACT_IMPORT_QUEUED_ABANDON_SECONDS,
  CONTACT_IMPORT_RUNNING_ABANDON_SECONDS,
  CONTACT_IMPORT_TERMINAL_RETENTION_DAYS,
  abandonContactImport,
  abandonContactImportAtOnce,
  acquireContactImportLease,
  appendContactImportResult,
  cancelQueuedContactImport,
  cancelStaleRunningContactImport,
  createContactImport,
  deleteContactImportLinksForPerson,
  failContactImportAttempt,
  failQueuedContactImport,
  finalizeContactImportItem,
  findActiveContactImportForUser,
  findContactImport,
  findContactImportLinksByContactIds,
  findLatestContactImportForUser,
  finishContactImportAttempt,
  hasOtherUserDoneContactImportLink,
  isContactImportLeaseHeld,
  listContactImportsForReconciliation,
  purgeExpiredContactImportData,
  purgeExpiredContactImportsBatch,
  purgeExpiredPendingContactImportLinksBatch,
  readContactImportLeaseState,
  readContactImportRequestItems,
  recordRejectedContactImportItem,
  resolvePendingContactImportLinkAsExisting,
  requestContactImportCancel,
  setContactImportProgressJob,
  touchContactImportLease,
  upsertPendingContactImportLink,
} from '../contact-import-store'
import { createFakeEm, normalizeSql } from './fake-kysely-em'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const IMPORT_ID = '44444444-4444-4444-8444-444444444444'
const ATTEMPT_ID = '55555555-5555-4555-8555-555555555555'
const PERSON_ID = '66666666-6666-4666-8666-666666666666'
const COMPANY_ID = '77777777-7777-4777-8777-777777777777'
const CHANNEL_ID = '88888888-8888-4888-8888-888888888888'
const SCOPE = { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID }
const REF = { ...SCOPE, importId: IMPORT_ID }
const ATTEMPT = { ...REF, attemptId: ATTEMPT_ID }

function onlyQuery(queries: ReturnType<typeof createFakeEm>['queries']) {
  expect(queries).toHaveLength(1)
  return { text: normalizeSql(queries[0].sql), params: queries[0].parameters }
}

function expectScoped(text: string, params: readonly unknown[]) {
  expect(text).toContain('tenant_id = $')
  expect(text).toContain('organization_id = $')
  expect(params).toContain(TENANT_ID)
  expect(params).toContain(ORGANIZATION_ID)
}

describe('contact-import-store', () => {
  beforeEach(() => {
    findOneWithDecryptionMock.mockReset()
    findWithDecryptionMock.mockReset()
  })

  it('never writes request_items from raw SQL except to clear it', () => {
    const source = readFileSync(join(__dirname, '..', 'contact-import-store.ts'), 'utf8')
    const assignments = Array.from(source.matchAll(/request_items\s*=\s*([^,\s]+)/g)).map((match) => match[1])
    expect(assignments.length).toBeGreaterThan(0)
    expect(new Set(assignments)).toEqual(new Set(['null']))
    expect(source).not.toMatch(/insert into channel_ms365_contact_imports/)
  })

  describe('ORM data access', () => {
    it('creates the import row through the ORM so request_items goes through the encryption subscriber', async () => {
      const { em } = createFakeEm()
      const created: Record<string, unknown>[] = []
      const flush = jest.fn(async () => undefined)
      const record = { id: IMPORT_ID }
      Object.assign(em as unknown as Record<string, unknown>, {
        create: jest.fn((_entity: unknown, data: Record<string, unknown>) => {
          created.push(data)
          return record
        }),
        persist: jest.fn(() => ({ flush })),
      })
      const items = [{ contactId: 'AAMk-1', company: { action: 'none' } }]

      const result = await createContactImport(em, { ...SCOPE, userId: USER_ID, channelId: CHANNEL_ID, items })

      expect(result).toEqual({ ok: true, record })
      expect(created[0]).toEqual(expect.objectContaining({
        tenantId: TENANT_ID,
        organizationId: ORGANIZATION_ID,
        userId: USER_ID,
        channelId: CHANNEL_ID,
        status: 'queued',
        itemCount: 1,
        requestItems: items,
      }))
      expect(flush).toHaveBeenCalledTimes(1)
    })

    it('maps a unique violation of the active-import index to import_in_progress', async () => {
      const { em } = createFakeEm()
      Object.assign(em as unknown as Record<string, unknown>, {
        create: jest.fn(() => ({})),
        persist: jest.fn(() => ({
          flush: jest.fn(async () => {
            throw new UniqueConstraintViolationException(new Error('duplicate key value violates unique constraint'))
          }),
        })),
      })

      const result = await createContactImport(em, { ...SCOPE, userId: USER_ID, channelId: CHANNEL_ID, items: [] })

      expect(result).toEqual({ ok: false, reason: 'import_in_progress' })
    })

    it('rethrows other insert failures', async () => {
      const { em } = createFakeEm()
      Object.assign(em as unknown as Record<string, unknown>, {
        create: jest.fn(() => ({})),
        persist: jest.fn(() => ({ flush: jest.fn(async () => { throw new Error('connection lost') }) })),
      })

      await expect(createContactImport(em, { ...SCOPE, userId: USER_ID, channelId: CHANNEL_ID, items: [] }))
        .rejects.toThrow('connection lost')
    })

    it('reads rows and links with decryption-aware helpers scoped to tenant and organization', async () => {
      const { em } = createFakeEm()
      findOneWithDecryptionMock.mockResolvedValue(null)
      findWithDecryptionMock.mockResolvedValue([])

      await findContactImport(em, REF)
      await findActiveContactImportForUser(em, { ...SCOPE, userId: USER_ID })
      await findContactImportLinksByContactIds(em, { ...SCOPE, userId: USER_ID, graphContactIds: ['a', 'a', 'b', ''] })

      expect(findOneWithDecryptionMock).toHaveBeenNthCalledWith(
        1,
        em,
        Ms365ContactImport,
        { id: IMPORT_ID, tenantId: TENANT_ID, organizationId: ORGANIZATION_ID },
        undefined,
        SCOPE,
      )
      expect(findOneWithDecryptionMock).toHaveBeenNthCalledWith(
        2,
        em,
        Ms365ContactImport,
        { ...SCOPE, userId: USER_ID, status: { $in: ['queued', 'running'] } },
        { orderBy: { createdAt: 'desc' } },
        SCOPE,
      )
      expect(findWithDecryptionMock).toHaveBeenCalledWith(
        em,
        Ms365ContactImportLink,
        { ...SCOPE, userId: USER_ID, graphContactId: { $in: ['a', 'b'] } },
        undefined,
        SCOPE,
      )
    })

    it('reads the caller\'s newest import in any status', async () => {
      const { em } = createFakeEm()
      findOneWithDecryptionMock.mockResolvedValue(null)

      expect(await findLatestContactImportForUser(em, { ...SCOPE, userId: USER_ID })).toBeNull()
      expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
        em,
        Ms365ContactImport,
        { ...SCOPE, userId: USER_ID },
        { orderBy: { createdAt: 'desc' } },
        SCOPE,
      )
    })

    it('skips the link lookup for an empty id list', async () => {
      const { em } = createFakeEm()
      expect(await findContactImportLinksByContactIds(em, { ...SCOPE, userId: USER_ID, graphContactIds: [] })).toEqual([])
      expect(findWithDecryptionMock).not.toHaveBeenCalled()
    })

    it('parses request_items that come back as a decrypted string', () => {
      const items = [{ contactId: 'AAMk-1', company: { action: 'create', name: 'Acme', domain: 'acme.example' } }]
      expect(readContactImportRequestItems({ requestItems: JSON.stringify(items) })).toEqual(items)
      expect(readContactImportRequestItems({ requestItems: items })).toEqual(items)
      expect(readContactImportRequestItems({ requestItems: null })).toBeNull()
    })
  })

  describe('lease', () => {
    it('acquires a live queued row or takes over a running row inside the 45 s to 5 min window', async () => {
      const { em, queries } = createFakeEm(() => [{ id: IMPORT_ID }])

      expect(await acquireContactImportLease(em, ATTEMPT)).toBe(true)

      const { text, params } = onlyQuery(queries)
      expect(text).toContain("set status = 'running', attempt_id = $1, updated_at = now()")
      expect(text).toContain("(status = 'queued' and created_at >= now() - make_interval(secs => $5))")
      expect(text).toContain(
        "status = 'running' and updated_at < now() - make_interval(secs => $6) and updated_at >= now() - make_interval(secs => $7)",
      )
      expect(params).toEqual([
        ATTEMPT_ID,
        IMPORT_ID,
        TENANT_ID,
        ORGANIZATION_ID,
        CONTACT_IMPORT_QUEUED_ABANDON_SECONDS,
        CONTACT_IMPORT_LEASE_TAKEOVER_SECONDS,
        CONTACT_IMPORT_RUNNING_ABANDON_SECONDS,
      ])
      expect(text).not.toContain('request_items')
    })

    it('reports a missed lease when no row matched', async () => {
      const { em } = createFakeEm(() => [])
      expect(await acquireContactImportLease(em, ATTEMPT)).toBe(false)
    })

    it('reads the lease state with the takeover bound and the dead-row bounds', async () => {
      const { em, queries } = createFakeEm(() => [
        {
          id: IMPORT_ID,
          user_id: USER_ID,
          status: 'running',
          attempt_id: ATTEMPT_ID,
          progress_job_id: 'job-1',
          cancel_requested_at: null,
          lease_expired: false,
          dead: false,
        },
      ])

      expect(await readContactImportLeaseState(em, REF)).toEqual({
        id: IMPORT_ID,
        userId: USER_ID,
        status: 'running',
        attemptId: ATTEMPT_ID,
        progressJobId: 'job-1',
        cancelRequestedAt: null,
        leaseExpired: false,
        dead: false,
      })
      const { text, params } = onlyQuery(queries)
      expect(text).toContain('(updated_at < now() - make_interval(secs => $1)) as lease_expired')
      expect(text).toContain("(status = 'queued' and created_at < now() - make_interval(secs => $2))")
      expect(text).toContain("or (status = 'running' and updated_at < now() - make_interval(secs => $3)) ) as dead")
      expect(params).toEqual([
        CONTACT_IMPORT_LEASE_TAKEOVER_SECONDS,
        CONTACT_IMPORT_QUEUED_ABANDON_SECONDS,
        CONTACT_IMPORT_RUNNING_ABANDON_SECONDS,
        IMPORT_ID,
        TENANT_ID,
        ORGANIZATION_ID,
      ])
    })

    it('reports a dead queued row older than the queued bound', async () => {
      const { em } = createFakeEm(() => [
        {
          id: IMPORT_ID,
          user_id: USER_ID,
          status: 'queued',
          attempt_id: null,
          progress_job_id: null,
          cancel_requested_at: null,
          lease_expired: true,
          dead: true,
        },
      ])

      expect(await readContactImportLeaseState(em, REF)).toEqual(expect.objectContaining({ status: 'queued', dead: true }))
    })

    it('checks the lease with attempt id and running status', async () => {
      const { em, queries } = createFakeEm(() => [])

      expect(await isContactImportLeaseHeld(em, ATTEMPT)).toBe(false)
      const { text, params } = onlyQuery(queries)
      expect(text).toContain("and attempt_id = $4 and status = 'running'")
      expect(params).toEqual([IMPORT_ID, TENANT_ID, ORGANIZATION_ID, ATTEMPT_ID])
    })

    it('keeps the lease alive only for the owning running attempt and returns the cancel flag', async () => {
      const cancelRequestedAt = '2026-12-02T10:00:00.000Z'
      const { em, queries } = createFakeEm(() => [{ cancel_requested_at: cancelRequestedAt, renewed: true }])

      expect(await touchContactImportLease(em, ATTEMPT)).toEqual({
        held: true,
        renewed: true,
        cancelRequestedAt: new Date(cancelRequestedAt),
      })
      const { text, params } = onlyQuery(queries)
      expect(text).toContain(
        'set updated_at = case when cancel_requested_at < now() - make_interval(secs => $1) then updated_at else now() end',
      )
      expect(text).toContain("and attempt_id = $5 and status = 'running' returning cancel_requested_at")
      expect(text).toContain(
        '(cancel_requested_at is null or cancel_requested_at >= now() - make_interval(secs => $6)) as renewed',
      )
      expect(params).toEqual([
        CONTACT_IMPORT_LEASE_TAKEOVER_SECONDS,
        IMPORT_ID,
        TENANT_ID,
        ORGANIZATION_ID,
        ATTEMPT_ID,
        CONTACT_IMPORT_LEASE_TAKEOVER_SECONDS,
      ])
    })

    it('stops renewing the lease once the cancel request is older than the takeover bound', async () => {
      const cancelRequestedAt = '2026-12-02T09:00:00.000Z'
      const { em } = createFakeEm(() => [{ cancel_requested_at: cancelRequestedAt, renewed: false }])

      expect(await touchContactImportLease(em, ATTEMPT)).toEqual({
        held: true,
        renewed: false,
        cancelRequestedAt: new Date(cancelRequestedAt),
      })
    })

    it('reports a lost lease from the keepalive', async () => {
      const { em } = createFakeEm(() => [])
      expect(await touchContactImportLease(em, ATTEMPT)).toEqual({ held: false })
    })
  })

  describe('route transitions', () => {
    it('stores the progress job id once', async () => {
      const { em, queries } = createFakeEm(() => [{ id: IMPORT_ID }])

      expect(await setContactImportProgressJob(em, { ...REF, progressJobId: 'job-1' })).toBe(true)
      const { text, params } = onlyQuery(queries)
      expect(text).toContain('set progress_job_id = $1')
      expect(text).toContain('and progress_job_id is null')
      expect(text).not.toContain('updated_at')
      expect(params).toEqual(['job-1', IMPORT_ID, TENANT_ID, ORGANIZATION_ID])
    })

    it('fails a queued row with a compensation code and clears request_items', async () => {
      const { em, queries } = createFakeEm(() => [{ id: IMPORT_ID }])

      expect(await failQueuedContactImport(em, { ...REF, errorCode: 'enqueue_failed' })).toBe(true)
      const { text, params } = onlyQuery(queries)
      expect(text).toContain("set status = 'failed', error_code = $1, request_items = null, attempt_id = null")
      expect(text).toContain("and status = 'queued'")
      expect(params).toEqual(['enqueue_failed', IMPORT_ID, TENANT_ID, ORGANIZATION_ID])
    })

    it('cancels a queued row in one conditional update and returns its job id', async () => {
      const { em, queries } = createFakeEm(() => [{ id: IMPORT_ID, progress_job_id: 'job-1' }])

      expect(await cancelQueuedContactImport(em, REF)).toEqual({ cancelled: true, progressJobId: 'job-1' })
      const { text, params } = onlyQuery(queries)
      expect(text).toContain("set status = 'cancelled', request_items = null, attempt_id = null")
      expect(text).toContain("and status = 'queued' returning id, progress_job_id")
      expect(params).toEqual([IMPORT_ID, TENANT_ID, ORGANIZATION_ID])
    })

    it('falls through when the queued cancel lost the race to the worker', async () => {
      const { em } = createFakeEm(() => [])
      expect(await cancelQueuedContactImport(em, REF)).toEqual({ cancelled: false, progressJobId: null })
    })

    it('cancels a running row at once only when it missed the takeover bound', async () => {
      const { em, queries } = createFakeEm(() => [{ id: IMPORT_ID, progress_job_id: 'job-1' }])

      expect(await cancelStaleRunningContactImport(em, REF)).toEqual({ cancelled: true, progressJobId: 'job-1' })
      const { text, params } = onlyQuery(queries)
      expectScoped(text, params)
      expect(text).toContain("set status = 'cancelled', request_items = null, attempt_id = null")
      expect(text).toContain('cancel_requested_at = coalesce(cancel_requested_at, now())')
      expect(text).toContain("and status = 'running' and updated_at < now() - make_interval(secs => $4) returning id, progress_job_id")
      expect(params).toEqual([IMPORT_ID, TENANT_ID, ORGANIZATION_ID, CONTACT_IMPORT_LEASE_TAKEOVER_SECONDS])
    })

    it('leaves a running row with a fresh keepalive to the cancel request', async () => {
      const { em } = createFakeEm(() => [])
      expect(await cancelStaleRunningContactImport(em, REF)).toEqual({ cancelled: false, progressJobId: null })
    })

    it('requests cancellation of a running row without touching the lease clock', async () => {
      const { em, queries } = createFakeEm(() => [{ id: IMPORT_ID }])

      expect(await requestContactImportCancel(em, REF)).toBe(true)
      const { text, params } = onlyQuery(queries)
      expect(text).toContain('set cancel_requested_at = coalesce(cancel_requested_at, now())')
      expect(text).toContain("and status = 'running'")
      expect(text).not.toContain('updated_at')
      expect(params).toEqual([IMPORT_ID, TENANT_ID, ORGANIZATION_ID])
    })
  })

  describe('worker writes', () => {
    it('finishes the attempt only under its own lease and clears request_items', async () => {
      const { em, queries } = createFakeEm(() => [{ id: IMPORT_ID }])

      expect(await finishContactImportAttempt(em, { ...ATTEMPT, status: 'failed', errorCode: 'permission_revoked' }))
        .toBe(true)
      const { text, params } = onlyQuery(queries)
      expect(text).toContain('set status = $1, error_code = $2, request_items = null, attempt_id = null')
      expect(text).toContain("and attempt_id = $6 and status = 'running'")
      expect(params).toEqual(['failed', 'permission_revoked', IMPORT_ID, TENANT_ID, ORGANIZATION_ID, ATTEMPT_ID])
    })

    it('fails the attempt with an error code under its own lease unless cancellation wins', async () => {
      const { em, queries } = createFakeEm(() => [{ status: 'failed' }])

      expect(await failContactImportAttempt(em, { ...ATTEMPT, errorCode: 'provider_unavailable', jobCancelRequested: false }))
        .toBe('failed')
      const { text, params } = onlyQuery(queries)
      expect(text).toContain(
        "set status = case when cancel_requested_at is not null or $1::boolean then 'cancelled' else 'failed' end",
      )
      expect(text).toContain('error_code = case when cancel_requested_at is not null or $2::boolean then null else $3 end')
      expect(text).toContain('request_items = null, attempt_id = null, completed_at = now(), updated_at = now()')
      expect(text).toContain("and attempt_id = $7 and status = 'running' returning status")
      expect(params).toEqual([false, false, 'provider_unavailable', IMPORT_ID, TENANT_ID, ORGANIZATION_ID, ATTEMPT_ID])
    })

    it('forwards the job cancel signal and reports the cancelled status', async () => {
      const { em, queries } = createFakeEm(() => [{ status: 'cancelled' }])

      expect(await failContactImportAttempt(em, { ...ATTEMPT, errorCode: 'internal_error', jobCancelRequested: true }))
        .toBe('cancelled')
      expect(queries[0].parameters.slice(0, 3)).toEqual([true, true, 'internal_error'])
    })

    it('reports a lost lease when the failing attempt no longer owns the row', async () => {
      const { em } = createFakeEm(() => [])
      expect(await failContactImportAttempt(em, { ...ATTEMPT, errorCode: 'internal_error', jobCancelRequested: false }))
        .toBeNull()
    })

    it('appends one result entry with counters under the lease and skips an index already recorded', async () => {
      const { em, queries } = createFakeEm(() => [{ id: IMPORT_ID }])
      const entry = { index: 3, outcome: 'skipped_existing', personEntityId: PERSON_ID }

      expect(await appendContactImportResult(em, { ...ATTEMPT, entry, counter: 'skipped' })).toBe(true)
      const { text, params } = onlyQuery(queries)
      expect(text).toContain("set result_items = coalesce(result_items, '[]'::jsonb) || $1::jsonb")
      expect(text).toContain('created_count = created_count + $2')
      expect(text).toContain('skipped_count = skipped_count + $3')
      expect(text).toContain('failed_count = failed_count + $4')
      expect(text).toContain("and attempt_id = $8 and status = 'running'")
      expect(text).toContain("and not (coalesce(result_items, '[]'::jsonb) @> $9::jsonb)")
      expect(params).toEqual([
        JSON.stringify([entry]),
        0,
        1,
        0,
        IMPORT_ID,
        TENANT_ID,
        ORGANIZATION_ID,
        ATTEMPT_ID,
        JSON.stringify([{ index: 3 }]),
      ])
    })

    it('writes the pending link in a transaction that first locks the row under the lease', async () => {
      const writtenAt = new Date('2026-12-02T10:00:00.000Z')
      const { em, queries, transactions } = createFakeEm((query) => {
        if (/for update/.test(query.sql)) return [{ id: IMPORT_ID, user_id: USER_ID }]
        return [{ id: 'link-1' }]
      })

      expect(await upsertPendingContactImportLink(em, { ...ATTEMPT, graphContactId: 'AAMk-1', now: writtenAt }))
        .toBe(true)
      expect(transactions).toEqual([0])
      expect(queries).toHaveLength(2)
      const lock = normalizeSql(queries[0].sql)
      expect(lock).toContain("and attempt_id = $4 and status = 'running' for update")
      const upsert = normalizeSql(queries[1].sql)
      expect(upsert).toContain('insert into channel_ms365_contact_import_links')
      expect(upsert).toContain("'pending', null, null, $5, $6, $7")
      expect(upsert).toContain('on conflict (tenant_id, organization_id, user_id, graph_contact_id) do update')
      expect(upsert).toContain(
        "set state = 'pending', person_entity_id = null, company_entity_id = null, import_id = excluded.import_id, updated_at = excluded.updated_at",
      )
      expect(queries[1].parameters).toEqual([TENANT_ID, ORGANIZATION_ID, USER_ID, 'AAMk-1', IMPORT_ID, writtenAt, writtenAt])
    })

    it('writes nothing when the pending-link transaction finds the lease lost', async () => {
      const { em, queries } = createFakeEm(() => [])

      expect(await upsertPendingContactImportLink(em, { ...ATTEMPT, graphContactId: 'AAMk-1' })).toBe(false)
      expect(queries).toHaveLength(1)
    })

    it('finalizes a live person: locks the row, completes the link, appends the entry in one transaction', async () => {
      const { em, queries, events } = createFakeEm((query) => {
        if (/for update/.test(query.sql)) return [{ id: IMPORT_ID, user_id: USER_ID }]
        return [{ id: 'row' }]
      })
      const entry = { index: 0, outcome: 'created', personEntityId: PERSON_ID }
      const isPersonLive = jest.fn(async () => true)

      const result = await finalizeContactImportItem(
        em,
        { ...ATTEMPT, graphContactId: 'AAMk-1', personEntityId: PERSON_ID, companyEntityId: COMPANY_ID, entry, counter: 'created' },
        isPersonLive,
      )

      expect(result).toEqual({ held: true, link: 'done', appended: true })
      expect(events).toEqual(['begin', 'query:0', 'query:1', 'query:2', 'commit'])
      expect(normalizeSql(queries[0].sql)).toContain('for update')
      const link = normalizeSql(queries[1].sql)
      expect(link).toContain("set state = 'done', person_entity_id = $1, company_entity_id = $2, updated_at = $3")
      expect(link).toContain('and import_id = $8')
      expect(queries[1].parameters.slice(0, 2)).toEqual([PERSON_ID, COMPANY_ID])
      expect(queries[1].parameters.slice(3)).toEqual([TENANT_ID, ORGANIZATION_ID, USER_ID, 'AAMk-1', IMPORT_ID])
      expect(queries[2].parameters[0]).toBe(JSON.stringify([entry]))
      expect(queries[2].parameters.slice(1, 4)).toEqual([1, 0, 0])
    })

    it('deletes the link instead of completing it and drops personEntityId when the person is gone', async () => {
      const { em, queries } = createFakeEm((query) => {
        if (/for update/.test(query.sql)) return [{ id: IMPORT_ID, user_id: USER_ID }]
        return [{ id: 'row' }]
      })
      const entry = { index: 0, outcome: 'created', personEntityId: PERSON_ID, companyEntityId: COMPANY_ID }

      const result = await finalizeContactImportItem(
        em,
        { ...ATTEMPT, graphContactId: 'AAMk-1', personEntityId: PERSON_ID, entry, counter: 'created' },
        async () => false,
      )

      expect(result).toEqual({ held: true, link: 'deleted', appended: true })
      expect(normalizeSql(queries[1].sql)).toContain('delete from channel_ms365_contact_import_links')
      expect(queries[2].parameters[0]).toBe(JSON.stringify([{ index: 0, outcome: 'created', companyEntityId: COMPANY_ID }]))
    })

    it('does not run the liveness check or write anything when the finalize lock finds the lease lost', async () => {
      const { em, queries } = createFakeEm(() => [])
      const isPersonLive = jest.fn(async () => true)

      const result = await finalizeContactImportItem(
        em,
        {
          ...ATTEMPT,
          graphContactId: 'AAMk-1',
          personEntityId: PERSON_ID,
          entry: { index: 0, outcome: 'created' },
          counter: 'created',
        },
        isPersonLive,
      )

      expect(result).toEqual({ held: false })
      expect(isPersonLive).not.toHaveBeenCalled()
      expect(queries).toHaveLength(1)
    })

    it('deletes only the pending link of this import for a rejected command and records the failure', async () => {
      const { em, queries } = createFakeEm((query) => {
        if (/for update/.test(query.sql)) return [{ id: IMPORT_ID, user_id: USER_ID }]
        return [{ id: 'row' }]
      })
      const entry = {
        index: 2,
        outcome: 'failed',
        code: 'command_validation_failed',
        companyEntityId: COMPANY_ID,
        companyOutcome: 'created',
      }

      expect(await recordRejectedContactImportItem(em, { ...ATTEMPT, graphContactId: 'AAMk-2', entry, counter: 'failed' }))
        .toEqual({ held: true, appended: true })
      const del = normalizeSql(queries[1].sql)
      expect(del).toContain('delete from channel_ms365_contact_import_links')
      expect(del).toContain("and import_id = $5 and state = 'pending'")
      expect(queries[1].parameters).toEqual([TENANT_ID, ORGANIZATION_ID, USER_ID, 'AAMk-2', IMPORT_ID])
      expect(queries[2].parameters.slice(1, 4)).toEqual([0, 0, 1])
    })
  })

  describe('pending link recovery', () => {
    it('deletes this import\'s pending link and appends the skipped_existing entry under the row lock', async () => {
      const { em, queries, events } = createFakeEm((query) => {
        if (/for update/.test(query.sql)) return [{ id: IMPORT_ID, user_id: USER_ID }]
        return [{ id: 'row' }]
      })
      const entry = { index: 1, outcome: 'skipped_existing', personEntityId: PERSON_ID }

      expect(await resolvePendingContactImportLinkAsExisting(em, {
        ...ATTEMPT,
        graphContactId: 'AAMk-1',
        pendingImportId: 'import-old',
        entry,
        counter: 'skipped',
      })).toEqual({ held: true, appended: true })
      expect(events).toEqual(['begin', 'query:0', 'query:1', 'query:2', 'commit'])
      const del = normalizeSql(queries[1].sql)
      expect(del).toContain('delete from channel_ms365_contact_import_links')
      expect(del).toContain("and import_id = $5 and state = 'pending'")
      expect(queries[1].parameters).toEqual([TENANT_ID, ORGANIZATION_ID, USER_ID, 'AAMk-1', 'import-old'])
      expect(queries[2].parameters[0]).toBe(JSON.stringify([entry]))
      expect(queries[2].parameters.slice(1, 4)).toEqual([0, 1, 0])
    })

    it('writes nothing when the lease is lost', async () => {
      const { em, queries } = createFakeEm(() => [])

      expect(await resolvePendingContactImportLinkAsExisting(em, {
        ...ATTEMPT,
        graphContactId: 'AAMk-1',
        pendingImportId: 'import-old',
        entry: { index: 1, outcome: 'skipped_existing' },
        counter: 'skipped',
      })).toEqual({ held: false })
      expect(queries).toHaveLength(1)
    })

    it('looks up another user\'s done link for the person with a decryption-aware scoped query', async () => {
      const { em } = createFakeEm()
      findOneWithDecryptionMock.mockResolvedValueOnce({ id: 'link-9' }).mockResolvedValueOnce(null)

      expect(await hasOtherUserDoneContactImportLink(em, { ...SCOPE, userId: USER_ID, personEntityId: PERSON_ID }))
        .toBe(true)
      expect(await hasOtherUserDoneContactImportLink(em, { ...SCOPE, userId: USER_ID, personEntityId: PERSON_ID }))
        .toBe(false)
      expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
        em,
        Ms365ContactImportLink,
        { ...SCOPE, personEntityId: PERSON_ID, state: 'done', userId: { $ne: USER_ID } },
        undefined,
        SCOPE,
      )
    })
  })

  describe('reconciliation', () => {
    it('lists the non-terminal rows of one user with staleness from the database clock', async () => {
      const { em, queries } = createFakeEm(() => [
        { id: IMPORT_ID, user_id: USER_ID, status: 'running', progress_job_id: 'job-1', cancel_requested_at: null, stale: true },
      ])

      expect(await listContactImportsForReconciliation(em, { ...SCOPE, userId: USER_ID })).toEqual([
        { id: IMPORT_ID, userId: USER_ID, status: 'running', progressJobId: 'job-1', cancelRequestedAt: null, stale: true },
      ])
      const { text, params } = onlyQuery(queries)
      expect(text).toContain("when status = 'running' then updated_at < now() - make_interval(secs => $1)")
      expect(text).toContain('else created_at < now() - make_interval(secs => $2)')
      expect(text).toContain("and user_id = $5 and status in ('queued', 'running')")
      expect(params).toEqual([
        CONTACT_IMPORT_RUNNING_ABANDON_SECONDS,
        CONTACT_IMPORT_QUEUED_ABANDON_SECONDS,
        TENANT_ID,
        ORGANIZATION_ID,
        USER_ID,
        500,
      ])
    })

    it('lists the whole organization when no user is given', async () => {
      const { em, queries } = createFakeEm(() => [])

      await listContactImportsForReconciliation(em, SCOPE)
      const { text, params } = onlyQuery(queries)
      expect(text).not.toContain('user_id = $')
      expect(params).toEqual([
        CONTACT_IMPORT_RUNNING_ABANDON_SECONDS,
        CONTACT_IMPORT_QUEUED_ABANDON_SECONDS,
        TENANT_ID,
        ORGANIZATION_ID,
        500,
      ])
    })

    it('abandons a stale running row with a compare-and-set on status and the 5-minute bound', async () => {
      const { em, queries } = createFakeEm(() => [{ status: 'failed', progress_job_id: 'job-1' }])

      expect(await abandonContactImport(em, { ...REF, seenStatus: 'running', jobCancelRequested: false }))
        .toEqual({ status: 'failed', progressJobId: 'job-1' })
      const { text, params } = onlyQuery(queries)
      expect(text).toContain(
        "set status = case when cancel_requested_at is not null or $1::boolean then 'cancelled' else 'failed' end",
      )
      expect(text).toContain("error_code = case when cancel_requested_at is not null or $2::boolean then null else 'abandoned' end")
      expect(text).toContain('request_items = null, attempt_id = null, completed_at = now(), updated_at = now()')
      expect(text).toContain('and status = $6 and updated_at < now() - make_interval(secs => $7)')
      expect(params).toEqual([false, false, IMPORT_ID, TENANT_ID, ORGANIZATION_ID, 'running', CONTACT_IMPORT_RUNNING_ABANDON_SECONDS])
    })

    it('bounds a queued row by created_at with the 24-hour bound and forwards the job cancel signal', async () => {
      const { em, queries } = createFakeEm(() => [{ status: 'cancelled', progress_job_id: null }])

      expect(await abandonContactImport(em, { ...REF, seenStatus: 'queued', jobCancelRequested: true }))
        .toEqual({ status: 'cancelled', progressJobId: null })
      const { text, params } = onlyQuery(queries)
      expect(text).toContain('and status = $6 and created_at < now() - make_interval(secs => $7)')
      expect(CONTACT_IMPORT_QUEUED_ABANDON_SECONDS).toBe(24 * 60 * 60)
      expect(params).toEqual([true, true, IMPORT_ID, TENANT_ID, ORGANIZATION_ID, 'queued', CONTACT_IMPORT_QUEUED_ABANDON_SECONDS])
    })

    it('returns null when a keepalive or takeover refreshed the row first', async () => {
      const { em } = createFakeEm(() => [])
      expect(await abandonContactImport(em, { ...REF, seenStatus: 'running', jobCancelRequested: false })).toBeNull()
    })

    it('ends an abandoned job\'s row at once with a compare-and-set on status and attempt id, without a time bound', async () => {
      const { em, queries } = createFakeEm(() => [{ status: 'failed', progress_job_id: 'job-1' }])

      expect(await abandonContactImportAtOnce(em, {
        ...REF,
        seenStatus: 'running',
        seenAttemptId: ATTEMPT_ID,
        jobCancelRequested: false,
      })).toEqual({ status: 'failed', progressJobId: 'job-1' })
      const { text, params } = onlyQuery(queries)
      expect(text).toContain(
        "set status = case when cancel_requested_at is not null or $1::boolean then 'cancelled' else 'failed' end",
      )
      expect(text).toContain("error_code = case when cancel_requested_at is not null or $2::boolean then null else 'abandoned' end")
      expect(text).toContain('and status = $6 and attempt_id is not distinct from $7 returning status, progress_job_id')
      expect(text).not.toContain('make_interval')
      expect(params).toEqual([false, false, IMPORT_ID, TENANT_ID, ORGANIZATION_ID, 'running', ATTEMPT_ID])
    })

    it('matches a queued row without attempt id and reports a lost race as null', async () => {
      const { em, queries } = createFakeEm(() => [])

      expect(await abandonContactImportAtOnce(em, {
        ...REF,
        seenStatus: 'queued',
        seenAttemptId: null,
        jobCancelRequested: true,
      })).toBeNull()
      expect(queries[0].parameters).toEqual([true, true, IMPORT_ID, TENANT_ID, ORGANIZATION_ID, 'queued', null])
    })
  })

  describe('retention', () => {
    it('purges only terminal import rows older than 180 days, freezing ids in a materialized CTE', async () => {
      const { em, queries } = createFakeEm(() => [{ id: 'a' }, { id: 'b' }])

      expect(await purgeExpiredContactImportsBatch(em, SCOPE)).toBe(2)
      const { text, params } = onlyQuery(queries)
      expect(text).toContain('with expired as materialized ( select id from channel_ms365_contact_imports')
      expect(text).toContain("and status in ('completed', 'failed', 'cancelled')")
      expect(text).toContain('and updated_at < now() - make_interval(days => $3)')
      expect(text).toContain('limit $4 for update skip locked')
      expect(text).toContain('delete from channel_ms365_contact_imports where tenant_id = $5 and organization_id = $6')
      expect(text).toContain('and id in (select id from expired)')
      expect(text).not.toMatch(/'queued'|'running'/)
      expect(params).toEqual([TENANT_ID, ORGANIZATION_ID, CONTACT_IMPORT_TERMINAL_RETENTION_DAYS, 500, TENANT_ID, ORGANIZATION_ID])
    })

    it('purges only pending links older than 30 days', async () => {
      const { em, queries } = createFakeEm(() => [])

      expect(await purgeExpiredPendingContactImportLinksBatch(em, SCOPE)).toBe(0)
      const { text, params } = onlyQuery(queries)
      expect(text).toContain('with expired as materialized ( select id from channel_ms365_contact_import_links')
      expect(text).toContain("and state = 'pending'")
      expect(text).not.toContain("'done'")
      expect(text).toContain('and updated_at < now() - make_interval(days => $3)')
      expect(params).toEqual([TENANT_ID, ORGANIZATION_ID, CONTACT_IMPORT_PENDING_LINK_RETENTION_DAYS, 500, TENANT_ID, ORGANIZATION_ID])
    })

    it('rejects batch sizes outside 1..500', async () => {
      const { em } = createFakeEm()
      await expect(purgeExpiredContactImportsBatch(em, SCOPE, { batchSize: 501 })).rejects.toThrow('[internal]')
      await expect(purgeExpiredContactImportsBatch(em, SCOPE, { batchSize: 0 })).rejects.toThrow('[internal]')
    })

    it('keeps deleting in batches of 500 while batches come back full, bounded by maxBatches', async () => {
      const full = Array.from({ length: 500 }, (_, index) => ({ id: `id-${index}` }))
      const { em, queries } = createFakeEm((query, index) => {
        if (query.sql.includes('channel_ms365_contact_imports')) return index < 2 ? full : [{ id: 'last' }]
        return full
      })

      const result = await purgeExpiredContactImportData(em, SCOPE, { maxBatches: 3 })

      expect(result).toEqual({ importsDeleted: 1001, linksDeleted: 1500 })
      const importQueries = queries.filter((query) => query.sql.includes('from channel_ms365_contact_imports'))
      const linkQueries = queries.filter((query) => query.sql.includes('from channel_ms365_contact_import_links'))
      expect(importQueries).toHaveLength(3)
      expect(linkQueries).toHaveLength(3)
      for (const query of queries) expect(query.parameters[3]).toBe(500)
    })

    it('stops after one partial batch', async () => {
      const { em, queries } = createFakeEm(() => [{ id: 'one' }])

      expect(await purgeExpiredContactImportData(em, SCOPE, { maxBatches: 2 })).toEqual({ importsDeleted: 1, linksDeleted: 1 })
      expect(queries).toHaveLength(2)
    })

    it('scopes every purge statement to the organization', async () => {
      const { em, queries } = createFakeEm(() => [])

      await purgeExpiredContactImportData(em, SCOPE, { maxBatches: 1 })
      for (const query of queries) expectScoped(normalizeSql(query.sql), query.parameters)
    })
  })

  describe('person deletion', () => {
    it('deletes only the person\'s links in one scoped statement and never touches import rows', async () => {
      const { em, queries, transactions } = createFakeEm(() => [{ id: 'link-1' }, { id: 'link-2' }])

      expect(await deleteContactImportLinksForPerson(em, { ...SCOPE, personEntityId: PERSON_ID })).toBe(2)
      const { text, params } = onlyQuery(queries)
      expect(text).toContain('delete from channel_ms365_contact_import_links')
      expect(text).toContain('and person_entity_id = $3 returning id')
      expect(text).not.toContain('channel_ms365_contact_imports ')
      expect(text).not.toContain('result_items')
      expectScoped(text, params)
      expect(params).toEqual([TENANT_ID, ORGANIZATION_ID, PERSON_ID])
      expect(transactions).toEqual([])
    })

    it('is idempotent: a repeat deletes nothing', async () => {
      const { em, queries } = createFakeEm(() => [])

      expect(await deleteContactImportLinksForPerson(em, { ...SCOPE, personEntityId: PERSON_ID })).toBe(0)
      expect(queries).toHaveLength(1)
    })
  })
})
