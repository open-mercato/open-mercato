const reportErrorMock = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: reportErrorMock }),
}))

import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { z } from 'zod'
import { runContactsImport } from '../../lib/contacts-import-runner'
import { ContactsAccessError } from '../../lib/contacts-access'
import { GraphApiError } from '../../lib/graph-request'
import {
  COMPANY_ID,
  IMPORT_ID,
  JOB_ID,
  ORGANIZATION_ID,
  OTHER_IMPORT_ID,
  OTHER_USER_ID,
  TENANT_ID,
  USER_ID,
  createHarness,
  graphContact,
  payload,
  type Harness,
} from './contacts-import-fakes'
import { contactsImportErrorFallback } from '../../lib/contacts-import-messages'

const OTHER_TENANT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const HOUR_MS = 60 * 60 * 1000

function createItem(contactId: string, name = 'Acme') {
  return { contactId, company: { action: 'create' as const, name } }
}

function noneItem(contactId: string, extra: Record<string, unknown> = {}) {
  return { contactId, company: { action: 'none' as const }, ...extra }
}

function linkItem(contactId: string, companyEntityId: string) {
  return { contactId, company: { action: 'link' as const, companyEntityId } }
}

function results(harness: Harness, importId: string = IMPORT_ID) {
  return harness.store.row(importId).resultItems ?? []
}

function commandIds(harness: Harness): string[] {
  return harness.bus.calls.map((call) => call.commandId)
}

describe('runContactsImport', () => {
  beforeEach(() => {
    reportErrorMock.mockReset()
  })

  describe('happy path and command context', () => {
    it('imports link, create and none decisions with the trusted system context and completes the job', async () => {
      const harness = createHarness()
      const linked = harness.crm.addCompany({ id: COMPANY_ID, domain: 'linked.example' })
      harness.store.addRow({
        requestItems: [linkItem('c-1', linked.id), createItem('c-2', 'Acme Corp'), noneItem('c-3')],
      })
      harness.graph.add(graphContact('c-1', { givenName: 'Anna', surname: 'Nowak', emails: ['anna@linked.example'] }))
      harness.graph.add(graphContact('c-2', { givenName: 'Jan', surname: 'Kowalski', emails: ['jan@gmail.com', 'jan@acme.example'] }))
      harness.graph.add(graphContact('c-3', { givenName: 'Ola', surname: 'Lis', emails: ['ola@gmail.com'] }))

      const result = await runContactsImport(payload(), harness.deps())

      expect(result).toEqual({ status: 'completed' })
      expect(commandIds(harness)).toEqual([
        'customers.people.create',
        'customers.companies.create',
        'customers.people.create',
        'customers.people.create',
      ])
      const [company] = harness.bus.inputs('customers.companies.create')
      expect(company).toEqual({
        tenantId: TENANT_ID,
        organizationId: ORGANIZATION_ID,
        displayName: 'Acme Corp',
        domain: 'acme.example',
        source: 'ms365_contacts',
        ownerUserId: USER_ID,
      })
      const people = harness.bus.inputs('customers.people.create')
      expect(people[0]).toEqual(expect.objectContaining({ companyEntityId: COMPANY_ID, ownerUserId: USER_ID, source: 'ms365_contacts' }))
      expect(people[1]).toEqual(expect.objectContaining({
        tenantId: TENANT_ID,
        organizationId: ORGANIZATION_ID,
        firstName: 'Jan',
        lastName: 'Kowalski',
        primaryEmail: 'jan@acme.example',
        ownerUserId: USER_ID,
        source: 'ms365_contacts',
      }))
      expect(people[2]).not.toHaveProperty('companyEntityId')

      const { ctx, metadata: auditMetadata } = harness.bus.calls[0].options
      expect(ctx).toEqual(expect.objectContaining({
        auth: null,
        systemActor: true,
        container: harness.container,
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: ORGANIZATION_ID,
          filterIds: [ORGANIZATION_ID],
          allowedIds: [ORGANIZATION_ID],
        },
        selectedOrganizationId: ORGANIZATION_ID,
        organizationIds: [ORGANIZATION_ID],
        syncOrigin: 'channel_ms365_contacts',
        auditCorrelation: { importId: IMPORT_ID },
      }))
      expect(auditMetadata).toEqual({
        tenantId: TENANT_ID,
        organizationId: ORGANIZATION_ID,
        actorUserId: null,
        context: { systemActor: 'system:trusted-context', reason: 'channel_ms365.contacts_import' },
      })

      expect(results(harness)).toEqual([
        expect.objectContaining({ index: 0, contactId: 'c-1', outcome: 'created', companyEntityId: COMPANY_ID, companyOutcome: 'linked' }),
        expect.objectContaining({ index: 1, contactId: 'c-2', outcome: 'created', companyOutcome: 'created' }),
        expect.objectContaining({ index: 2, contactId: 'c-3', outcome: 'created' }),
      ])
      expect(results(harness)[2]).not.toHaveProperty('companyOutcome')
      const row = harness.store.row()
      expect(row).toEqual(expect.objectContaining({ status: 'completed', requestItems: null, attemptId: null, createdCount: 3 }))
      expect(harness.store.link('c-1')).toEqual(expect.objectContaining({ state: 'done', companyEntityId: COMPANY_ID }))
      expect(harness.progress.mocks.startJob).toHaveBeenCalledWith(JOB_ID, { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID, userId: USER_ID })
      expect(harness.progress.mocks.updateProgress).toHaveBeenCalledWith(
        JOB_ID,
        { processedCount: 0, meta: { phase: 'importing' } },
        expect.anything(),
      )
      expect(harness.progress.mocks.incrementProgress).toHaveBeenCalledTimes(3)
      expect(harness.progress.mocks.completeJob).toHaveBeenCalledWith(
        JOB_ID,
        { resultSummary: { created: 3, skipped: 0, failed: 0 } },
        { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID, userId: USER_ID },
      )
      expect(harness.store.calls.indexOf('finish:completed')).toBeGreaterThan(-1)
      expect(harness.crm.sessions).toEqual([{ excludeDomains: ['own.example'] }])
      expect(harness.keepaliveStopped).toBe(1)
    })

    it('builds a context whose organizationScope carries the tenant, so a tenant mismatch is rejected', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [noneItem('c-1'), noneItem('c-2')] })
      harness.graph.add(graphContact('c-1', { emails: ['a@acme.example'] }))
      harness.graph.add(graphContact('c-2', { givenName: 'Eva', emails: ['b@acme.example'] }))
      let calls = 0
      harness.bus.handlers.set('customers.people.create', async (options) => {
        calls += 1
        const ctx: CommandRuntimeContext = options.ctx
        ensureOrganizationScope(ctx, ORGANIZATION_ID)
        ensureTenantScope(ctx, calls === 1 ? TENANT_ID : OTHER_TENANT_ID)
        return { entityId: `person-${calls}` }
      })

      await runContactsImport(payload(), harness.deps())

      expect(results(harness)).toEqual([
        expect.objectContaining({ index: 0, outcome: 'created', personEntityId: 'person-1' }),
        expect.objectContaining({ index: 1, outcome: 'failed', code: 'command_forbidden' }),
      ])
      expect(harness.store.link('c-2')).toBeUndefined()
    })
  })

  describe('item outcomes', () => {
    it('records skipped_not_found, name_missing, skipped_imported, skipped_existing and provider_unavailable', async () => {
      const harness = createHarness()
      const imported = harness.crm.addPerson({ email: 'old@acme.example' })
      const existing = harness.crm.addPerson({ email: 'known@acme.example' })
      harness.store.addLink({
        graphContactId: 'c-imported',
        state: 'done',
        personEntityId: imported.id,
        companyEntityId: COMPANY_ID,
        importId: OTHER_IMPORT_ID,
        updatedAt: new Date(harness.clock.now() - HOUR_MS),
      })
      harness.store.addRow({
        requestItems: [
          noneItem('c-missing'),
          noneItem('c-noname'),
          noneItem('c-imported'),
          noneItem('c-existing'),
          noneItem('c-throttled'),
        ],
      })
      harness.graph.add(graphContact('c-noname', { givenName: null, surname: null, emails: ['x@acme.example'] }))
      harness.graph.add(graphContact('c-imported', { emails: ['old@acme.example'] }))
      harness.graph.add(graphContact('c-existing', { emails: ['KNOWN@acme.example'] }))
      harness.graph.add(graphContact('c-throttled', { emails: ['t@acme.example'] }))
      harness.graph.failures.set('c-throttled', new ContactsAccessError('provider_unavailable', { retryAfterMs: 1000 }))

      await runContactsImport(payload(), harness.deps())

      expect(results(harness)).toEqual([
        { index: 0, contactId: 'c-missing', outcome: 'skipped_not_found' },
        { index: 1, contactId: 'c-noname', outcome: 'failed_validation', code: 'name_missing' },
        { index: 2, contactId: 'c-imported', outcome: 'skipped_imported', personEntityId: imported.id, companyEntityId: COMPANY_ID },
        { index: 3, contactId: 'c-existing', outcome: 'skipped_existing', personEntityId: existing.id },
        { index: 4, contactId: 'c-throttled', outcome: 'failed', code: 'provider_unavailable' },
      ])
      expect(harness.bus.calls).toHaveLength(0)
      expect(harness.store.row()).toEqual(expect.objectContaining({ status: 'completed', skippedCount: 3, failedCount: 2 }))
      expect(reportErrorMock).toHaveBeenCalledWith(expect.any(ContactsAccessError), {
        module: 'channel_ms365',
        code: 'channel_ms365.contacts_import_item_failed',
        attributes: { importId: IMPORT_ID, index: 4, itemCode: 'provider_unavailable' },
      })
    })

    it('skips a contact whose id Graph rejects as invalid and keeps importing the rest', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [noneItem('c-bad'), noneItem('c-good')] })
      harness.graph.add(graphContact('c-bad', { emails: ['bad@acme.example'] }))
      harness.graph.add(graphContact('c-good', { emails: ['good@acme.example'] }))
      harness.graph.failures.set('c-bad', new GraphApiError('Invalid id', 400, 'malformed', { code: 'ErrorInvalidIdMalformed' }))

      await runContactsImport(payload(), harness.deps())

      expect(results(harness)).toEqual([
        { index: 0, contactId: 'c-bad', outcome: 'skipped_unreadable' },
        expect.objectContaining({ index: 1, contactId: 'c-good', outcome: 'created' }),
      ])
      expect(harness.store.row()).toEqual(expect.objectContaining({ status: 'completed', skippedCount: 1 }))
      expect(reportErrorMock).toHaveBeenCalledWith(expect.any(GraphApiError), {
        module: 'channel_ms365',
        code: 'channel_ms365.contacts_import_item_failed',
        attributes: { importId: IMPORT_ID, index: 0, itemCode: 'skipped_unreadable' },
      })
    })

    it('drops the contact id from a skipped entry when the person is deleted before the append', async () => {
      const harness = createHarness()
      const existing = harness.crm.addPerson({ email: 'known@acme.example' })
      harness.store.addRow({ requestItems: [noneItem('c-existing')] })
      harness.graph.add(graphContact('c-existing', { emails: ['known@acme.example'] }))
      const matchService = { ...harness.crm.service(), filterLivePersonIds: async () => [] as string[] }

      await runContactsImport(payload(), harness.deps({ matchService }))

      expect(results(harness)).toEqual([
        { index: 0, outcome: 'skipped_existing', personEntityId: existing.id },
      ])
    })

    it('treats a done link whose person was deleted as absent and imports the contact again', async () => {
      const harness = createHarness()
      const gone = harness.crm.addPerson({ email: 'gone@acme.example', deleted: true })
      harness.store.addLink({
        graphContactId: 'c-1',
        state: 'done',
        personEntityId: gone.id,
        companyEntityId: null,
        importId: OTHER_IMPORT_ID,
        updatedAt: new Date(harness.clock.now() - HOUR_MS),
      })
      harness.store.addRow({ requestItems: [noneItem('c-1')] })
      harness.graph.add(graphContact('c-1', { emails: ['gone@acme.example'] }))

      await runContactsImport(payload(), harness.deps())

      expect(results(harness)).toEqual([expect.objectContaining({ outcome: 'created' })])
      expect(harness.store.link('c-1')).toEqual(expect.objectContaining({ state: 'done', importId: IMPORT_ID }))
    })

    it('fails a link decision whose company is gone and a create decision without a business domain, deleting the pending link', async () => {
      const harness = createHarness()
      harness.crm.addCompany({ id: COMPANY_ID, domain: 'acme.example', deleted: true })
      harness.store.addRow({ requestItems: [linkItem('c-1', COMPANY_ID), createItem('c-2'), createItem('c-3')] })
      harness.graph.add(graphContact('c-1', { emails: ['a@acme.example'] }))
      harness.graph.add(graphContact('c-2', { emails: ['b@gmail.com'] }))
      harness.graph.add(graphContact('c-3', { emails: ['c@own.example'] }))

      await runContactsImport(payload(), harness.deps())

      expect(results(harness)).toEqual([
        { index: 0, contactId: 'c-1', outcome: 'failed_validation', code: 'company_gone' },
        { index: 1, contactId: 'c-2', outcome: 'failed_validation', code: 'company_domain_missing' },
        { index: 2, contactId: 'c-3', outcome: 'failed_validation', code: 'company_domain_missing' },
      ])
      expect(harness.bus.calls).toHaveLength(0)
      expect(harness.store.links.size).toBe(0)
    })

    it('reuses a company that exists by the time of the create decision', async () => {
      const harness = createHarness()
      const existing = harness.crm.addCompany({ domain: 'acme.example' })
      harness.store.addRow({ requestItems: [createItem('c-1')] })
      harness.graph.add(graphContact('c-1', { emails: ['jan@acme.example'] }))

      await runContactsImport(payload(), harness.deps())

      expect(commandIds(harness)).toEqual(['customers.people.create'])
      expect(results(harness)).toEqual([
        expect.objectContaining({ outcome: 'created', companyEntityId: existing.id, companyOutcome: 'company_reused' }),
      ])
    })

    it.each([
      ['a CrudHttpError 400', new CrudHttpError(400, { error: 'Invalid' }), 'command_validation_failed'],
      ['a zod error', new z.ZodError([]), 'command_validation_failed'],
      ['a CrudHttpError 403', new CrudHttpError(403, { error: 'Forbidden' }), 'command_forbidden'],
      ['a CrudHttpError 404', new CrudHttpError(404, { error: 'Not found' }), 'company_gone'],
    ])('maps %s from the person command to %s, deletes the pending link and keeps the created company', async (_label, error, code) => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [createItem('c-1')] })
      harness.graph.add(graphContact('c-1', { emails: ['jan@acme.example'] }))
      harness.bus.handlers.set('customers.people.create', async () => {
        throw error
      })

      await runContactsImport(payload(), harness.deps())

      const [company] = Array.from(harness.crm.companies.values())
      expect(results(harness)).toEqual([
        { index: 0, contactId: 'c-1', outcome: 'failed', code, companyEntityId: company.id, companyOutcome: 'created' },
      ])
      expect(harness.store.link('c-1')).toBeUndefined()
      expect(harness.store.row()).toEqual(expect.objectContaining({ status: 'completed', failedCount: 1 }))
      expect(reportErrorMock).toHaveBeenCalledWith(error, expect.objectContaining({
        code: 'channel_ms365.contacts_import_item_failed',
        attributes: { importId: IMPORT_ID, index: 0, itemCode: code },
      }))
    })

    it('records finalize_failed and keeps the pending link when the command outcome is unknown', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [createItem('c-1')] })
      harness.graph.add(graphContact('c-1', { emails: ['jan@acme.example'] }))
      harness.bus.handlers.set('customers.people.create', async () => {
        throw new Error('connection reset')
      })

      await runContactsImport(payload(), harness.deps())

      const [company] = Array.from(harness.crm.companies.values())
      expect(results(harness)).toEqual([
        { index: 0, contactId: 'c-1', outcome: 'failed', code: 'finalize_failed', companyEntityId: company.id, companyOutcome: 'created' },
      ])
      expect(harness.store.link('c-1')).toEqual(expect.objectContaining({ state: 'pending', importId: IMPORT_ID }))
      expect(reportErrorMock).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
        code: 'channel_ms365.contacts_import_item_failed',
        attributes: { importId: IMPORT_ID, index: 0, itemCode: 'finalize_failed' },
      }))
    })

    it('records finalize_failed with the created ids when finalize fails after a committed command', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [noneItem('c-1')] })
      harness.graph.add(graphContact('c-1', { emails: ['jan@acme.example'] }))
      harness.store.failFinalize = new Error('deadlock')

      await runContactsImport(payload(), harness.deps())

      const [person] = Array.from(harness.crm.people.values())
      expect(results(harness)).toEqual([
        { index: 0, contactId: 'c-1', outcome: 'failed', code: 'finalize_failed', personEntityId: person.id },
      ])
      expect(harness.store.link('c-1')).toEqual(expect.objectContaining({ state: 'pending', personEntityId: null }))
      expect(harness.store.row().status).toBe('completed')
    })

    it('drops the contact id from a finalize_failed entry when the created person is already deleted', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [noneItem('c-1')] })
      harness.graph.add(graphContact('c-1', { emails: ['jan@acme.example'] }))
      harness.store.failFinalize = new Error('deadlock')
      const matchService = { ...harness.crm.service(), filterLivePersonIds: async () => [] as string[] }

      await runContactsImport(payload(), harness.deps({ matchService }))

      const [person] = Array.from(harness.crm.people.values())
      expect(results(harness)).toEqual([
        { index: 0, outcome: 'failed', code: 'finalize_failed', personEntityId: person.id },
      ])
      expect(harness.store.row()).toEqual(expect.objectContaining({ status: 'completed', failedCount: 1 }))
    })

    it('deletes the link instead of completing it when the person was deleted before finalize', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [noneItem('c-1')] })
      harness.graph.add(graphContact('c-1', { emails: ['jan@acme.example'] }))
      harness.bus.handlers.set('customers.people.create', async () => {
        const person = harness.crm.addPerson({ email: 'jan@acme.example', deleted: true })
        return { entityId: person.id }
      })

      await runContactsImport(payload(), harness.deps())

      expect(harness.store.link('c-1')).toBeUndefined()
      expect(results(harness)[0]).not.toHaveProperty('contactId')
      expect(results(harness)[0]).toEqual(expect.objectContaining({ outcome: 'created' }))
    })

    it('carries mapping notes on the result entry', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [noneItem('c-1')] })
      harness.graph.add({ ...graphContact('c-1', { emails: ['not-an-email', 'jan@acme.example'] }), mobilePhone: '12' })

      await runContactsImport(payload(), harness.deps())

      expect(results(harness)[0]).toEqual(expect.objectContaining({ outcome: 'created', notes: ['email_dropped', 'phone_dropped'] }))
    })
  })

  describe('row lifecycle and lease', () => {
    it('is a no-op for a terminal or missing row', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: null, status: 'cancelled' })

      expect(await runContactsImport(payload(), harness.deps())).toEqual({ status: 'skipped', reason: 'terminal' })
      expect(await runContactsImport(payload({ importId: OTHER_IMPORT_ID }), harness.deps()))
        .toEqual({ status: 'skipped', reason: 'not_found' })
      expect(harness.store.calls).toEqual(['acquire', 'readLeaseState', 'acquire', 'readLeaseState'])
      expect(harness.progress.mocks.startJob).not.toHaveBeenCalled()
      expect(harness.enqueueRecheck).not.toHaveBeenCalled()
    })

    it('exits when a queued import was cancelled through DELETE imports/:id before delivery', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [noneItem('c-1')] })
      harness.store.row().status = 'cancelled'
      harness.store.row().requestItems = null

      expect(await runContactsImport(payload(), harness.deps())).toEqual({ status: 'skipped', reason: 'terminal' })
      expect(harness.graph.reads).toEqual([])
    })

    it('skips a payload that does not validate', async () => {
      const harness = createHarness()
      expect(await runContactsImport({ importId: 'nope' }, harness.deps())).toEqual({ status: 'skipped', reason: 'invalid_payload' })
      expect(harness.store.calls).toEqual([])
    })

    it('enqueues exactly one delayed re-check for a stalled redelivery while the first attempt is alive', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [noneItem('c-1')], status: 'running', attemptId: 'live-attempt' })
      harness.clock.advance(30_000)

      const first = await runContactsImport(payload(), harness.deps())
      const recheck = await runContactsImport(payload({ recheck: true }), harness.deps())

      expect(first).toEqual({ status: 'skipped', reason: 'recheck_enqueued' })
      expect(recheck).toEqual({ status: 'skipped', reason: 'lease_held' })
      expect(harness.enqueueRecheck).toHaveBeenCalledTimes(1)
      expect(harness.enqueueRecheck).toHaveBeenCalledWith(payload())
      expect(harness.store.row()).toEqual(expect.objectContaining({ status: 'running', attemptId: 'live-attempt' }))
      expect(harness.graph.reads).toEqual([])
    })

    it('lets the re-check take over a dead attempt after 45 s without keepalive', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [noneItem('c-1')], status: 'running', attemptId: 'dead-attempt' })
      harness.graph.add(graphContact('c-1', { emails: ['jan@acme.example'] }))
      harness.clock.advance(46_000)

      const result = await runContactsImport(payload({ recheck: true }), harness.deps())

      expect(result).toEqual({ status: 'completed' })
      expect(harness.enqueueRecheck).not.toHaveBeenCalled()
      expect(results(harness)).toEqual([expect.objectContaining({ outcome: 'created' })])
    })

    it('reports a failed re-check enqueue and leaves the row to reconciliation', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [noneItem('c-1')], status: 'running', attemptId: 'live-attempt' })
      const failure = new Error('delayed delivery unsupported')
      harness.enqueueRecheck.mockRejectedValueOnce(failure)

      const result = await runContactsImport(payload(), harness.deps())

      expect(result).toEqual({ status: 'skipped', reason: 'recheck_failed' })
      expect(reportErrorMock).toHaveBeenCalledWith(failure, {
        module: 'channel_ms365',
        code: 'channel_ms365.contacts_import_recheck_failed',
        attributes: { importId: IMPORT_ID },
      })
      expect(harness.store.row()).toEqual(expect.objectContaining({ status: 'running', attemptId: 'live-attempt' }))
    })

    it('resumes a redelivered running row after the last recorded item', async () => {
      const harness = createHarness()
      harness.store.addRow({
        requestItems: [noneItem('c-1'), noneItem('c-2'), noneItem('c-3')],
        status: 'running',
        attemptId: 'dead-attempt',
        resultItems: [
          { index: 0, outcome: 'created', personEntityId: 'p-0' },
          { index: 1, contactId: 'c-2', outcome: 'skipped_existing', personEntityId: 'p-1' },
        ],
        createdCount: 1,
        skippedCount: 1,
      })
      harness.graph.add(graphContact('c-3', { emails: ['c@acme.example'] }))
      harness.clock.advance(60_000)

      await runContactsImport(payload(), harness.deps())

      expect(harness.graph.reads).toEqual(['c-3'])
      expect(results(harness)).toHaveLength(3)
      expect(harness.progress.mocks.updateProgress).toHaveBeenCalledWith(
        JOB_ID,
        { processedCount: 2, meta: { phase: 'importing' } },
        expect.anything(),
      )
      expect(harness.progress.mocks.completeJob).toHaveBeenCalledWith(
        JOB_ID,
        { resultSummary: { created: 2, skipped: 1, failed: 0 } },
        expect.anything(),
      )
    })

    it('stops writing when the lease is lost to another attempt', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [noneItem('c-1'), noneItem('c-2')] })
      harness.graph.add(graphContact('c-1', { emails: ['a@acme.example'] }))
      harness.graph.add(graphContact('c-2', { emails: ['b@acme.example'] }))
      harness.bus.handlers.set('customers.people.create', async () => {
        harness.store.row().attemptId = 'other-attempt'
        const person = harness.crm.addPerson({ email: 'a@acme.example' })
        return { entityId: person.id }
      })

      const result = await runContactsImport(payload(), harness.deps())

      expect(result).toEqual({ status: 'lease_lost' })
      expect(harness.bus.calls).toHaveLength(1)
      expect(harness.graph.reads).toEqual(['c-1'])
      expect(results(harness)).toEqual([])
      expect(harness.store.link('c-1')).toEqual(expect.objectContaining({ state: 'pending' }))
      expect(harness.store.row()).toEqual(expect.objectContaining({ status: 'running', attemptId: 'other-attempt' }))
      expect(harness.progress.mocks.completeJob).not.toHaveBeenCalled()
      expect(harness.progress.mocks.failJob).not.toHaveBeenCalled()
    })

    it('re-checks the lease right before the person command', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [createItem('c-1')] })
      harness.graph.add(graphContact('c-1', { emails: ['a@acme.example'] }))
      harness.bus.handlers.set('customers.companies.create', async () => {
        harness.store.row().attemptId = 'other-attempt'
        return { entityId: 'company-x' }
      })

      const result = await runContactsImport(payload(), harness.deps())

      expect(result).toEqual({ status: 'lease_lost' })
      expect(commandIds(harness)).toEqual(['customers.companies.create'])
    })

    it('touches the lease and the job heartbeat from the keepalive while a Graph call is slow', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [noneItem('c-1')] })
      harness.graph.add(graphContact('c-1', { emails: ['a@acme.example'] }))
      harness.graph.onRead = async () => {
        harness.clock.advance(40_000)
        await harness.tick()
        harness.clock.advance(40_000)
        await harness.tick()
      }

      const result = await runContactsImport(payload(), harness.deps())

      expect(result).toEqual({ status: 'completed' })
      expect(harness.progress.mocks.touchJobHeartbeat).toHaveBeenCalledTimes(2)
      expect(harness.progress.mocks.touchJobHeartbeat).toHaveBeenCalledWith(JOB_ID, {
        tenantId: TENANT_ID,
        organizationId: ORGANIZATION_ID,
        userId: USER_ID,
      })
      expect(harness.store.calls.filter((call) => call === 'touch').length).toBeGreaterThanOrEqual(3)
    })

    it('stops after the current item when the keepalive finds the lease lost', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [noneItem('c-1'), noneItem('c-2')] })
      harness.graph.add(graphContact('c-1', { emails: ['a@acme.example'] }))
      harness.graph.add(graphContact('c-2', { emails: ['b@acme.example'] }))
      harness.graph.onRead = async () => {
        harness.store.row().attemptId = 'other-attempt'
        await harness.tick()
      }

      const result = await runContactsImport(payload(), harness.deps())

      expect(result).toEqual({ status: 'lease_lost' })
      expect(harness.graph.reads).toEqual(['c-1'])
      expect(harness.bus.calls).toHaveLength(0)
    })

    it('reconciles and purges the organization after the keepalive started, and survives a purge failure', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [noneItem('c-1')] })
      harness.graph.add(graphContact('c-1', { emails: ['a@acme.example'] }))
      const failure = new Error('purge failed')
      harness.retention.mockImplementationOnce(async () => {
        expect(harness.keepaliveTicks).toHaveLength(1)
        throw failure
      })

      const result = await runContactsImport(payload(), harness.deps())

      expect(result).toEqual({ status: 'completed' })
      expect(harness.retention).toHaveBeenCalledWith(harness.em, { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID })
      expect(reportErrorMock).toHaveBeenCalledWith(failure, expect.objectContaining({
        code: 'channel_ms365.contacts_import_purge_failed',
      }))
    })

    it('reads request_items back from the decrypted string of an encrypted tenant', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: JSON.stringify([noneItem('c-1')]) })
      harness.graph.add(graphContact('c-1', { emails: ['a@acme.example'] }))

      await runContactsImport(payload(), harness.deps())

      expect(results(harness)).toEqual([expect.objectContaining({ outcome: 'created' })])
    })

    it('fails the job when the stored items do not validate', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [{ contactId: 'c-1' }] })

      const result = await runContactsImport(payload(), harness.deps())

      expect(result).toEqual({ status: 'failed', errorCode: 'unknown' })
      expect(harness.store.row()).toEqual(expect.objectContaining({ status: 'failed', errorCode: 'unknown', requestItems: null }))
      expect(reportErrorMock).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
        code: 'channel_ms365.contacts_import_items_invalid',
      }))
    })

    it('fails the row first, then the job, on an unexpected job-level error without rethrowing', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [noneItem('c-1')] })
      harness.graph.add(graphContact('c-1', { emails: ['a@acme.example'] }))
      const failure = new Error('database gone')
      const port = harness.store.port()
      const deps = harness.deps({
        store: { ...port, findContactImportLink: async () => { throw failure } },
      })
      harness.progress.mocks.failJob.mockImplementationOnce(async () => {
        expect(harness.store.row().status).toBe('failed')
        return {}
      })

      const result = await runContactsImport(payload(), deps)

      expect(result).toEqual({ status: 'failed', errorCode: 'unknown' })
      expect(harness.store.row()).toEqual(expect.objectContaining({ status: 'failed', errorCode: 'unknown', requestItems: null }))
      expect(harness.progress.mocks.failJob).toHaveBeenCalledWith(
        JOB_ID,
        { errorMessage: contactsImportErrorFallback('unknown'), resultSummary: { created: 0, skipped: 0, failed: 0 } },
        expect.anything(),
      )
      expect(reportErrorMock).toHaveBeenCalledWith(failure, {
        module: 'channel_ms365',
        code: 'channel_ms365.contacts_import_failed',
        attributes: { importId: IMPORT_ID },
      })
    })
  })

  describe('cancellation', () => {
    it('stops at the next item when the progress job is cancelled and marks both cancelled', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [noneItem('c-1'), noneItem('c-2')] })
      harness.graph.add(graphContact('c-1', { emails: ['a@acme.example'] }))
      harness.graph.add(graphContact('c-2', { emails: ['b@acme.example'] }))
      harness.store.onAppend = () => {
        harness.progress.cancelled = true
      }
      harness.progress.mocks.markCancelled.mockImplementationOnce(async () => {
        expect(harness.store.row().status).toBe('cancelled')
        return {}
      })

      const result = await runContactsImport(payload(), harness.deps())

      expect(result).toEqual({ status: 'cancelled' })
      expect(harness.graph.reads).toEqual(['c-1'])
      expect(harness.store.row()).toEqual(expect.objectContaining({ status: 'cancelled', requestItems: null }))
      expect(harness.progress.mocks.markCancelled).toHaveBeenCalledWith(JOB_ID, expect.anything())
      expect(harness.progress.mocks.completeJob).not.toHaveBeenCalled()
    })

    it('stops when the row has cancel_requested_at set by DELETE imports/:id', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [noneItem('c-1'), noneItem('c-2')] })
      harness.graph.add(graphContact('c-1', { emails: ['a@acme.example'] }))
      harness.graph.add(graphContact('c-2', { emails: ['b@acme.example'] }))
      harness.store.onAppend = () => {
        harness.store.row().cancelRequestedAt = new Date(harness.clock.now())
      }

      const result = await runContactsImport(payload(), harness.deps())

      expect(result).toEqual({ status: 'cancelled' })
      expect(harness.graph.reads).toEqual(['c-1'])
      expect(harness.progress.mocks.markCancelled).toHaveBeenCalledTimes(1)
    })
  })

  describe('worker-side gates', () => {
    it.each([
      ['channel_not_connected'],
      ['contacts_import_disabled'],
      ['contacts_scope_missing'],
      ['reauth_required'],
    ] as const)('fails the job with %s before any item', async (code) => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [noneItem('c-1')] })
      harness.access = { ok: false, code }

      const result = await runContactsImport(payload(), harness.deps())

      expect(result).toEqual({ status: 'failed', errorCode: code })
      expect(harness.store.row()).toEqual(expect.objectContaining({ status: 'failed', errorCode: code, requestItems: null }))
      expect(harness.progress.mocks.failJob).toHaveBeenCalledWith(JOB_ID, expect.objectContaining({ errorMessage: contactsImportErrorFallback(code) }), expect.anything())
      expect(harness.graph.reads).toEqual([])
      expect(harness.bus.calls).toEqual([])
      expect(reportErrorMock).toHaveBeenCalledWith(expect.any(Error), {
        module: 'channel_ms365',
        code: 'channel_ms365.contacts_import_gate_failed',
        attributes: { importId: IMPORT_ID, gateCode: code },
      })
    })

    it('fails with channel_changed when the user connected a different mailbox since the POST', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [noneItem('c-1')] })
      harness.access = {
        ok: true,
        channelId: 'another-channel',
        mailboxEmails: [],
        withClient: (operation) => operation(harness.graph.client()),
      }

      expect(await runContactsImport(payload(), harness.deps())).toEqual({ status: 'failed', errorCode: 'channel_changed' })
      expect(harness.graph.reads).toEqual([])
    })

    it('fails the job with reauth_required when Graph still answers 401 during the items', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [noneItem('c-1'), noneItem('c-2')] })
      harness.graph.failures.set('c-1', new ContactsAccessError('reauth_required'))

      const result = await runContactsImport(payload(), harness.deps())

      expect(result).toEqual({ status: 'failed', errorCode: 'reauth_required' })
      expect(harness.graph.reads).toEqual(['c-1'])
    })

    it('fails with crm_unavailable when the match service or the customers commands are missing', async () => {
      const withoutService = createHarness()
      withoutService.store.addRow({ requestItems: [noneItem('c-1')] })
      expect(await runContactsImport(payload(), withoutService.deps({ matchService: null })))
        .toEqual({ status: 'failed', errorCode: 'crm_unavailable' })

      const withoutCommand = createHarness()
      withoutCommand.store.addRow({ requestItems: [noneItem('c-1')] })
      withoutCommand.hasCommand.mockImplementation((id: string) => id !== 'customers.companies.create')
      expect(await runContactsImport(payload(), withoutCommand.deps()))
        .toEqual({ status: 'failed', errorCode: 'crm_unavailable' })
      expect(withoutCommand.graph.reads).toEqual([])
    })
  })

  describe('importer re-check', () => {
    it('requires customers.companies.manage only when an item creates a company', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [noneItem('c-1')] })
      harness.graph.add(graphContact('c-1', { emails: ['a@acme.example'] }))
      await runContactsImport(payload(), harness.deps())
      expect(harness.rbac.userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(
        harness.em,
        USER_ID,
        ['channel_ms365.contacts.import', 'customers.people.manage'],
        { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID },
      )

      const creating = createHarness()
      creating.store.addRow({ requestItems: [createItem('c-1')] })
      creating.graph.add(graphContact('c-1', { emails: ['a@acme.example'] }))
      await runContactsImport(payload(), creating.deps())
      expect(creating.rbac.userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(
        creating.em,
        USER_ID,
        ['channel_ms365.contacts.import', 'customers.people.manage', 'customers.companies.manage'],
        { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID },
      )
    })

    it.each([
      ['a required feature was removed', (harness: Harness) => {
        harness.grants.set(USER_ID, { features: ['channel_ms365.contacts.import', 'customers.people.manage'], organizations: null })
      }],
      ['organization access was narrowed', (harness: Harness) => {
        harness.grants.set(USER_ID, { features: ['*'], organizations: ['ffffffff-ffff-4fff-8fff-ffffffffffff'] })
      }],
      ['the user was soft-deleted', (harness: Harness) => {
        harness.importers.set(USER_ID, { tenantId: TENANT_ID, deletedAt: new Date() })
      }],
      ['the user no longer exists', (harness: Harness) => {
        harness.importers.delete(USER_ID)
      }],
      ['the user moved to another tenant', (harness: Harness) => {
        harness.importers.set(USER_ID, { tenantId: OTHER_TENANT_ID, deletedAt: null })
      }],
    ])('fails with permission_revoked when %s', async (_label, mutate) => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [createItem('c-1')] })
      harness.graph.add(graphContact('c-1', { emails: ['a@acme.example'] }))
      mutate(harness)

      const result = await runContactsImport(payload(), harness.deps())

      expect(result).toEqual({ status: 'failed', errorCode: 'permission_revoked' })
      expect(harness.store.row()).toEqual(expect.objectContaining({ status: 'failed', errorCode: 'permission_revoked', requestItems: null }))
      expect(harness.accessCalls).toEqual([])
      expect(harness.bus.calls).toEqual([])
    })

    it('fails closed with permission_revoked when the RBAC service is not available', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [noneItem('c-1')] })
      expect(await runContactsImport(payload(), harness.deps({ rbacService: null })))
        .toEqual({ status: 'failed', errorCode: 'permission_revoked' })
    })

    it('accepts wildcard grants', async () => {
      const harness = createHarness()
      harness.grants.set(USER_ID, { features: ['channel_ms365.*', 'customers.*'], organizations: [ORGANIZATION_ID] })
      harness.store.addRow({ requestItems: [createItem('c-1')] })
      harness.graph.add(graphContact('c-1', { emails: ['a@acme.example'] }))

      expect(await runContactsImport(payload(), harness.deps())).toEqual({ status: 'completed' })
    })

    it('reads tenant, organization and importer from the row, never from the payload', async () => {
      const harness = createHarness()
      harness.store.addRow({ requestItems: [noneItem('c-1')], userId: OTHER_USER_ID })
      harness.graph.add(graphContact('c-1', { emails: ['a@acme.example'] }))

      await runContactsImport(payload({ userId: USER_ID }), harness.deps())

      expect(harness.rbac.userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(
        expect.anything(),
        OTHER_USER_ID,
        expect.any(Array),
        { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID },
      )
      expect(harness.accessCalls).toEqual([OTHER_USER_ID])
      expect(harness.bus.inputs('customers.people.create')[0]).toEqual(expect.objectContaining({ ownerUserId: OTHER_USER_ID }))
      expect(harness.progress.mocks.completeJob).toHaveBeenCalledWith(JOB_ID, expect.anything(), {
        tenantId: TENANT_ID,
        organizationId: ORGANIZATION_ID,
        userId: OTHER_USER_ID,
      })
    })
  })

  describe('crash window and pending links', () => {
    function seedPendingLink(harness: Harness, contactId: string, importId: string = OTHER_IMPORT_ID) {
      return harness.store.addLink({
        graphContactId: contactId,
        state: 'pending',
        personEntityId: null,
        companyEntityId: null,
        importId,
        updatedAt: new Date(harness.clock.now()),
      })
    }

    it('completes a pending link as recovered when the email matches a person this importer created after the crash', async () => {
      const harness = createHarness()
      seedPendingLink(harness, 'c-1')
      harness.clock.advance(1000)
      const person = harness.crm.addPerson({ email: 'jan@acme.example', source: 'ms365_contacts' })
      harness.clock.advance(2 * HOUR_MS)
      harness.store.addRow({ requestItems: [noneItem('c-1')] })
      harness.graph.add(graphContact('c-1', { emails: ['jan@acme.example'] }))

      await runContactsImport(payload(), harness.deps())

      expect(results(harness)).toEqual([
        { index: 0, contactId: 'c-1', outcome: 'created', code: 'recovered', personEntityId: person.id },
      ])
      expect(harness.store.link('c-1')).toEqual(expect.objectContaining({ state: 'done', personEntityId: person.id, importId: IMPORT_ID }))
      expect(harness.store.row().createdCount).toBe(1)
      expect(harness.bus.calls).toEqual([])
    })

    it('completes a pending link as skipped_existing when the matched person predates the pending state', async () => {
      const harness = createHarness()
      const person = harness.crm.addPerson({ email: 'jan@acme.example', source: 'ms365_contacts' })
      harness.clock.advance(1000)
      seedPendingLink(harness, 'c-1')
      harness.clock.advance(2 * HOUR_MS)
      harness.store.addRow({ requestItems: [noneItem('c-1')] })
      harness.graph.add(graphContact('c-1', { emails: ['jan@acme.example'] }))

      await runContactsImport(payload(), harness.deps())

      expect(results(harness)).toEqual([
        { index: 0, contactId: 'c-1', outcome: 'skipped_existing', personEntityId: person.id },
      ])
      expect(harness.store.link('c-1')).toEqual(expect.objectContaining({ state: 'done', personEntityId: person.id }))
    })

    it('never reports recovered for a person this same attempt created from another contact', async () => {
      const harness = createHarness()
      seedPendingLink(harness, 'c-2')
      harness.clock.advance(2 * HOUR_MS)
      harness.store.addRow({ requestItems: [noneItem('c-1'), noneItem('c-2')] })
      harness.graph.add(graphContact('c-1', { emails: ['jan@acme.example'] }))
      harness.graph.add(graphContact('c-2', { emails: ['jan@acme.example'] }))

      await runContactsImport(payload(), harness.deps())

      const [first, second] = results(harness)
      expect(first).toEqual(expect.objectContaining({ contactId: 'c-1', outcome: 'created' }))
      expect(second).toEqual({ index: 1, contactId: 'c-2', outcome: 'skipped_existing', personEntityId: first.personEntityId })
      expect(harness.store.row()).toEqual(expect.objectContaining({ createdCount: 1, skippedCount: 1 }))
    })

    it('reports possible_duplicate for a pending contact without an email match, and imports it once confirmed', async () => {
      const harness = createHarness()
      seedPendingLink(harness, 'c-1')
      seedPendingLink(harness, 'c-2')
      harness.clock.advance(2 * HOUR_MS)
      harness.store.addRow({ requestItems: [noneItem('c-1'), noneItem('c-2', { confirmNoDuplicate: true })] })
      harness.graph.add(graphContact('c-1', { emails: [] }))
      harness.graph.add(graphContact('c-2', { givenName: 'Eva', emails: [] }))

      await runContactsImport(payload(), harness.deps())

      expect(results(harness)).toEqual([
        { index: 0, contactId: 'c-1', outcome: 'failed', code: 'possible_duplicate' },
        expect.objectContaining({ index: 1, contactId: 'c-2', outcome: 'created' }),
      ])
      expect(harness.store.link('c-1')).toEqual(expect.objectContaining({ state: 'pending', importId: OTHER_IMPORT_ID }))
      expect(harness.store.link('c-2')).toEqual(expect.objectContaining({ state: 'done', importId: IMPORT_ID }))
      expect(harness.bus.calls).toHaveLength(1)
    })

    it('never bypasses a pending link left by this same import, even when confirmed', async () => {
      const harness = createHarness()
      seedPendingLink(harness, 'c-1', IMPORT_ID)
      harness.store.addRow({
        requestItems: [noneItem('c-1', { confirmNoDuplicate: true })],
        status: 'running',
        attemptId: 'dead-attempt',
      })
      harness.graph.add(graphContact('c-1', { emails: ['new@acme.example'] }))
      harness.clock.advance(60_000)

      await runContactsImport(payload(), harness.deps())

      expect(results(harness)).toEqual([{ index: 0, contactId: 'c-1', outcome: 'failed', code: 'possible_duplicate' }])
      expect(harness.bus.calls).toEqual([])
    })
  })

  describe('memo and parallel imports', () => {
    it('creates one company for two contacts sharing a new domain even when hashes cannot see it yet', async () => {
      const harness = createHarness()
      harness.crm.indexCreatedCompanies = false
      harness.store.addRow({ requestItems: [createItem('c-1'), createItem('c-2'), noneItem('c-3')] })
      harness.graph.add(graphContact('c-1', { emails: ['a@newco.example'] }))
      harness.graph.add(graphContact('c-2', { givenName: 'Eva', emails: ['b@newco.example'] }))
      harness.graph.add(graphContact('c-3', { givenName: 'Ida', emails: ['a@newco.example'] }))

      await runContactsImport(payload(), harness.deps())

      expect(harness.bus.inputs('customers.companies.create')).toHaveLength(1)
      const [company] = Array.from(harness.crm.companies.values())
      expect(results(harness)).toEqual([
        expect.objectContaining({ index: 0, outcome: 'created', companyEntityId: company.id, companyOutcome: 'created' }),
        expect.objectContaining({ index: 1, outcome: 'created', companyEntityId: company.id, companyOutcome: 'company_reused' }),
        expect.objectContaining({ index: 2, outcome: 'skipped_existing' }),
      ])
    })

    it('runs imports of two users of one organization in parallel without duplicating their own records', async () => {
      const harness = createHarness()
      harness.store.addRow({ id: IMPORT_ID, userId: USER_ID, requestItems: [createItem('c-1'), createItem('c-2')] })
      harness.store.addRow({ id: OTHER_IMPORT_ID, userId: OTHER_USER_ID, requestItems: [noneItem('d-1'), noneItem('d-2')] })
      harness.graph.add(graphContact('c-1', { emails: ['a@one.example'] }))
      harness.graph.add(graphContact('c-2', { givenName: 'Eva', emails: ['b@one.example'] }))
      harness.graph.add(graphContact('d-1', { givenName: 'Ida', emails: ['x@two.example'] }))
      harness.graph.add(graphContact('d-2', { givenName: 'Ola', emails: ['x@two.example'] }))

      const [first, second] = await Promise.all([
        runContactsImport(payload(), harness.deps()),
        runContactsImport(payload({ importId: OTHER_IMPORT_ID, userId: OTHER_USER_ID }), harness.deps()),
      ])

      expect(first).toEqual({ status: 'completed' })
      expect(second).toEqual({ status: 'completed' })
      expect(harness.bus.inputs('customers.companies.create')).toHaveLength(1)
      expect(results(harness, IMPORT_ID).map((entry) => entry.companyOutcome)).toEqual(['created', 'company_reused'])
      expect(results(harness, OTHER_IMPORT_ID).map((entry) => entry.outcome)).toEqual(['created', 'skipped_existing'])
      expect(harness.store.link('c-1', USER_ID)).toEqual(expect.objectContaining({ state: 'done', importId: IMPORT_ID }))
      expect(harness.store.link('d-1', OTHER_USER_ID)).toEqual(expect.objectContaining({ state: 'done', importId: OTHER_IMPORT_ID }))
      expect(harness.crm.people.size).toBe(3)
    })
  })
})
