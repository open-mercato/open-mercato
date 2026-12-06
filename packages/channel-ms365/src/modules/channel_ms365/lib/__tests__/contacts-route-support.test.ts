/** @jest-environment node */

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

import { z } from 'zod'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  CONTACTS_FETCH_RATE_LIMIT,
  CONTACTS_IMPORT_RATE_LIMIT,
  computeContactsPaging,
  contactsStatusGate,
  decodeContactsCursor,
  encodeContactsCursor,
  handleContactsRouteError,
  validationErrorResponse,
  withNoStore,
} from '../contacts-route-support'

const translate = (_key: string, fallback?: string) => fallback ?? _key

describe('contacts cursor', () => {
  it('round-trips the raw Graph offset', () => {
    const cursor = encodeContactsCursor(150)
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(decodeContactsCursor(cursor)).toEqual({ v: 1, offset: 150 })
  })

  it.each([
    ['not base64url', '%%%'],
    ['not JSON', Buffer.from('nope').toString('base64url')],
    ['a Graph nextLink', Buffer.from('https://graph.microsoft.com/v1.0/me/contacts?$skip=10').toString('base64url')],
    ['a fractional offset', Buffer.from(JSON.stringify({ v: 1, offset: 1.5 })).toString('base64url')],
    ['an extra key', Buffer.from(JSON.stringify({ v: 1, offset: 0, skip: 9 })).toString('base64url')],
    ['a folder (Phase 3)', Buffer.from(JSON.stringify({ v: 1, offset: 0, folderId: 'AAMk' })).toString('base64url')],
  ])('rejects %s', (_label, raw) => {
    expect(decodeContactsCursor(raw)).toBeNull()
  })
})

describe('computeContactsPaging', () => {
  it('advances by pageSize when Graph returned the probe row', () => {
    const paging = computeContactsPaging({ offset: 0, pageSize: 50, fetchedCount: 51, hasMoreFromGraph: true })
    expect(paging).toEqual({ returnedCount: 50, hasMore: true, nextCursor: encodeContactsCursor(50) })
  })

  it('ends on a short page without a Graph nextLink', () => {
    expect(computeContactsPaging({ offset: 50, pageSize: 50, fetchedCount: 12, hasMoreFromGraph: false })).toEqual({
      returnedCount: 12,
      hasMore: false,
      nextCursor: null,
    })
  })

  it('follows Graph when it capped the page below pageSize, advancing by the rows consumed', () => {
    expect(computeContactsPaging({ offset: 10, pageSize: 50, fetchedCount: 20, hasMoreFromGraph: true })).toEqual({
      returnedCount: 20,
      hasMore: true,
      nextCursor: encodeContactsCursor(30),
    })
  })

  it('never loops on an empty page', () => {
    expect(computeContactsPaging({ offset: 10, pageSize: 50, fetchedCount: 0, hasMoreFromGraph: true }).hasMore).toBe(false)
  })

  it('stops past the Graph $skip ceiling', () => {
    expect(computeContactsPaging({ offset: 99_990, pageSize: 50, fetchedCount: 51, hasMoreFromGraph: true })).toEqual({
      returnedCount: 50,
      hasMore: false,
      nextCursor: null,
    })
  })
})

describe('validationErrorResponse', () => {
  it('keys field errors by issue path', async () => {
    const schema = z.object({ items: z.array(z.object({ contactId: z.string().min(1) })) }).strict()
    const parsed = schema.safeParse({ items: [{ contactId: '' }], extra: true })
    expect(parsed.success).toBe(false)
    const response = validationErrorResponse(translate, (parsed as { error: z.ZodError }).error)
    expect(response.status).toBe(400)
    const body = (await response.json()) as { code: string; fieldErrors: Record<string, string> }
    expect(body.code).toBe('validation_failed')
    expect(body.fieldErrors).toEqual({ body: 'unrecognized_keys', 'items.0.contactId': 'too_small' })
  })

  it('keeps the machine code of a custom issue instead of a zod message', async () => {
    const schema = z.object({ contactId: z.string() }).superRefine((_value, ctx) => {
      ctx.addIssue({ code: 'custom', path: ['contactId'], message: 'duplicate_contact_id' })
    })
    const parsed = schema.safeParse({ contactId: 'c-1' })
    const response = validationErrorResponse(translate, (parsed as { error: z.ZodError }).error, 'items')
    const body = (await response.json()) as { fieldErrors: Record<string, string> }
    expect(body.fieldErrors).toEqual({ 'items.contactId': 'duplicate_contact_id' })
  })
})

describe('no-store error responses', () => {
  it('copies a response with Cache-Control no-store and keeps status, headers and body', async () => {
    const original = Response.json({ error: 'Locked' }, { status: 423, headers: { 'X-Trace': 'abc' } })
    const copy = withNoStore(original)
    expect(copy.status).toBe(423)
    expect(copy.headers.get('Cache-Control')).toBe('no-store')
    expect(copy.headers.get('X-Trace')).toBe('abc')
    expect(await copy.json()).toEqual({ error: 'Locked' })
  })

  it('answers a CrudHttpError with its status, body and no-store', async () => {
    const response = await handleContactsRouteError(new CrudHttpError(409, { error: 'Conflict' }), 'test.code')
    expect(response.status).toBe(409)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await response.json()).toEqual({ error: 'Conflict' })
  })

  it('adds no-store to a thrown Response', async () => {
    const response = await handleContactsRouteError(Response.json({ error: 'Nope' }, { status: 403 }), 'test.code')
    expect(response.status).toBe(403)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
  })
})

describe('contactsStatusGate', () => {
  const denied = (code: 'channel_without_organization' | 'reauth_required') => ({
    ok: false as const,
    code,
    channel: null,
    mailboxEmails: [],
    contactsImportEnabled: true,
    scopeGranted: false,
  })

  it('reports crm_unavailable first, then the access gate, and null when everything passes', () => {
    expect(contactsStatusGate({ crmAvailable: false, access: denied('reauth_required') })).toEqual({ code: 'crm_unavailable' })
    expect(contactsStatusGate({ crmAvailable: true, access: denied('channel_without_organization') }))
      .toEqual({ code: 'channel_without_organization' })
    expect(contactsStatusGate({ crmAvailable: true, access: { ok: true } })).toBeNull()
  })

  it('carries the mailbox organization only for channel_in_other_organization', () => {
    const otherOrganization = '33333333-3333-4333-8333-333333333333'
    expect(contactsStatusGate({
      crmAvailable: true,
      access: {
        ok: false,
        code: 'channel_in_other_organization',
        organizationId: otherOrganization,
        channel: null,
        mailboxEmails: [],
        contactsImportEnabled: true,
        scopeGranted: false,
      },
    })).toEqual({ code: 'channel_in_other_organization', organizationId: otherOrganization })
  })
})

describe('rate limit defaults', () => {
  it('throttles the fetch at 30 and the import at 10 requests per minute per user', () => {
    expect(CONTACTS_FETCH_RATE_LIMIT).toMatchObject({ points: 30, duration: 60 })
    expect(CONTACTS_IMPORT_RATE_LIMIT).toMatchObject({ points: 10, duration: 60 })
  })
})
