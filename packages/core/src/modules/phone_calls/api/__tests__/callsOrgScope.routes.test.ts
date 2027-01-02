import { NextResponse } from 'next/server'
import { GET as getCallDetail } from '../calls/[id]/route'
import { GET as getCallTranscript } from '../calls/[id]/transcript/route'
import { DELETE as eraseCallTranscripts } from '../calls/[id]/transcripts/route'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { CLEAR_SELECTED_ORG_COOKIE } from '../../lib/callReadScope'

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn().mockResolvedValue([]),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
  isSelectionRejectedByFeatureScope: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn(),
}))

const VALID_CALL_ID = '11111111-1111-4111-8111-111111111111'
const auth = { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-a' }

describe('phone_calls [id] routes authorized organization scope', () => {
  const emFork = { fork: () => emFork }
  const execute = jest.fn()
  const mockContainer = {
    resolve: jest.fn((name: string) => {
      if (name === 'em') return { fork: () => emFork }
      if (name === 'commandBus') return { execute }
      return null
    }),
  }

  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(resolveTranslations).mockResolvedValue({
      translate: (_key: string, fallback?: string) => fallback ?? _key,
    } as Awaited<ReturnType<typeof resolveTranslations>>)
    jest.mocked(createRequestContainer).mockResolvedValue(mockContainer as never)
    jest.mocked(isSelectionRejectedByFeatureScope).mockReturnValue(false)
    jest.mocked(getAuthFromRequest).mockResolvedValue(auth as never)
  })

  it('rejects stale selection with 422 and clears cookie on GET routes (even with malformed params), but does NOT clear cookie on DELETE', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: 'org-a',
      filterIds: ['org-a'],
      allowedIds: ['org-a'],
      tenantId: 'tenant-1',
      selectionRejected: true,
    })

    const detailRes = await getCallDetail(
      new Request('http://localhost/api/phone_calls/calls/not-a-uuid', { method: 'GET' }),
      { params: { id: 'not-a-uuid' } },
    )
    expect(detailRes.status).toBe(422)
    expect(detailRes.headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)
    expect(await detailRes.json()).toMatchObject({ code: 'organization_selection_invalid' })

    const transcriptRes = await getCallTranscript(
      new Request('http://localhost/api/phone_calls/calls/not-a-uuid/transcript?version=bad', { method: 'GET' }),
      { params: { id: 'not-a-uuid' } },
    )
    expect(transcriptRes.status).toBe(422)
    expect(transcriptRes.headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)
    expect(await transcriptRes.json()).toMatchObject({ code: 'organization_selection_invalid' })

    const eraseRes = await eraseCallTranscripts(
      new Request(`http://localhost/api/phone_calls/calls/${VALID_CALL_ID}/transcripts`, { method: 'DELETE' }),
      { params: { id: VALID_CALL_ID } },
    )
    expect(eraseRes.status).toBe(422)
    expect(eraseRes.headers.get('set-cookie')).toBeNull()
    expect(await eraseRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(execute).not.toHaveBeenCalled()
  })

  it('returns 403 without clearing cookie on feature-rejected selection across all three routes', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: ['org-b'],
      tenantId: 'tenant-1',
      selectionRejected: true,
    })
    jest.mocked(isSelectionRejectedByFeatureScope).mockReturnValue(true)

    const responses = await Promise.all([
      getCallDetail(new Request(`http://localhost/api/phone_calls/calls/${VALID_CALL_ID}`), { params: { id: VALID_CALL_ID } }),
      getCallTranscript(new Request(`http://localhost/api/phone_calls/calls/${VALID_CALL_ID}/transcript`), { params: { id: VALID_CALL_ID } }),
      eraseCallTranscripts(new Request(`http://localhost/api/phone_calls/calls/${VALID_CALL_ID}/transcripts`, { method: 'DELETE' }), { params: { id: VALID_CALL_ID } }),
    ])

    for (const res of responses) {
      expect(res).toBeInstanceOf(NextResponse)
      expect(res.status).toBe(403)
      expect(res.headers.get('set-cookie')).toBeNull()
    }
    expect(findOneWithDecryption).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('returns 404 (no existence oracle) when record is out of authorized org scope across all three routes', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: 'org-b',
      filterIds: ['org-b'],
      allowedIds: ['org-b'],
      tenantId: 'tenant-1',
    })
    jest.mocked(findOneWithDecryption).mockResolvedValue(null)

    const responses = await Promise.all([
      getCallDetail(new Request(`http://localhost/api/phone_calls/calls/${VALID_CALL_ID}`), { params: { id: VALID_CALL_ID } }),
      getCallTranscript(new Request(`http://localhost/api/phone_calls/calls/${VALID_CALL_ID}/transcript`), { params: { id: VALID_CALL_ID } }),
      eraseCallTranscripts(new Request(`http://localhost/api/phone_calls/calls/${VALID_CALL_ID}/transcripts`, { method: 'DELETE' }), { params: { id: VALID_CALL_ID } }),
    ])

    for (const res of responses) {
      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({ error: 'Phone call not found' })
    }
    expect(execute).not.toHaveBeenCalled()
  })

  it('fails closed on unresolved sentinel scope across all three routes', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: null,
    })

    const responses = await Promise.all([
      getCallDetail(new Request(`http://localhost/api/phone_calls/calls/${VALID_CALL_ID}`), { params: { id: VALID_CALL_ID } }),
      getCallTranscript(new Request(`http://localhost/api/phone_calls/calls/${VALID_CALL_ID}/transcript`), { params: { id: VALID_CALL_ID } }),
      eraseCallTranscripts(new Request(`http://localhost/api/phone_calls/calls/${VALID_CALL_ID}/transcripts`, { method: 'DELETE' }), { params: { id: VALID_CALL_ID } }),
    ])

    for (const res of responses) {
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ code: 'organization_scope_required' })
    }
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })
})
