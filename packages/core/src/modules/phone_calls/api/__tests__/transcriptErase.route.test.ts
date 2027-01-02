import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { DELETE } from '../calls/[id]/transcripts/route'
import { findReadablePhoneCall, resolvePhoneCallReadScope } from '../../lib/callReadScope'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { PHONE_CALL_RESOURCE_KIND } from '@open-mercato/shared/modules/phone_calls/types'

jest.mock('../../lib/callReadScope', () => {
  const actual = jest.requireActual('../../lib/callReadScope')
  return {
    ...actual,
    findReadablePhoneCall: jest.fn(),
    resolvePhoneCallReadScope: jest.fn(),
  }
})
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({ runRouteMutationGuards: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

describe('DELETE /api/phone_calls/calls/[id]/transcripts', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(resolveTranslations).mockResolvedValue({
      translate: (_key: string, fallback?: string) => fallback ?? _key,
    } as Awaited<ReturnType<typeof resolveTranslations>>)
  })

  it('guards transcript erasure as an update to its scoped phone call and passes narrowed scopedAuth', async () => {
    const call = {
      id: '11111111-1111-4111-8111-111111111111',
      tenantId: 'tenant-1',
      organizationId: 'org-b',
    }
    const execute = jest.fn().mockResolvedValue({ result: { phoneCallId: call.id, versionCount: 1 } })
    const runAfterSuccess = jest.fn().mockResolvedValue(undefined)
    jest.mocked(resolvePhoneCallReadScope).mockResolvedValue({
      auth: { sub: 'staff', tenantId: 'tenant-1', orgId: null },
      tenantId: 'tenant-1',
      organizationIds: ['org-b', 'org-c'],
      selectedOrganizationId: null,
      organizationScope: {
        selectedId: null,
        filterIds: ['org-b', 'org-c'],
        allowedIds: ['org-b', 'org-c'],
        tenantId: 'tenant-1',
      },
      container: { resolve: () => ({ execute }) },
    } as unknown as Awaited<ReturnType<typeof resolvePhoneCallReadScope>>)
    jest.mocked(findReadablePhoneCall).mockResolvedValue(call as Awaited<ReturnType<typeof findReadablePhoneCall>>)
    jest.mocked(runRouteMutationGuards).mockResolvedValue({ ok: true, runAfterSuccess })

    const request = new Request(`http://localhost/api/phone_calls/calls/${call.id}/transcripts`, { method: 'DELETE' })
    const response = await DELETE(request, { params: { id: call.id } })

    expect(response.status).toBe(200)
    expect(runRouteMutationGuards).toHaveBeenCalledWith(expect.objectContaining({
      auth: expect.objectContaining({
        tenantId: call.tenantId,
        organizationId: call.organizationId,
        userId: 'staff',
        organizationScope: expect.objectContaining({
          tenantId: call.tenantId,
          selectedId: call.organizationId,
          filterIds: [call.organizationId],
          allowedIds: [call.organizationId],
        }),
      }),
      input: expect.objectContaining({ resourceKind: PHONE_CALL_RESOURCE_KIND, resourceId: call.id, operation: 'update' }),
    }))
    expect(execute).toHaveBeenCalledWith('phone_calls.transcript.erase', expect.objectContaining({
      input: { phoneCallId: call.id, tenantId: call.tenantId, organizationId: call.organizationId },
      ctx: expect.objectContaining({
        auth: expect.objectContaining({ sub: 'staff', tenantId: call.tenantId, orgId: call.organizationId }),
        selectedOrganizationId: call.organizationId,
        organizationIds: [call.organizationId],
        organizationScope: expect.objectContaining({
          tenantId: call.tenantId,
          selectedId: call.organizationId,
          filterIds: [call.organizationId],
          allowedIds: [call.organizationId],
        }),
      }),
    }))
    expect(runAfterSuccess).toHaveBeenCalledWith(call.id)
  })

  it('preserves CrudHttpError headers when command execution throws a CrudHttpError', async () => {
    const call = {
      id: '11111111-1111-4111-8111-111111111111',
      tenantId: 'tenant-1',
      organizationId: 'org-b',
    }
    const execute = jest.fn().mockRejectedValue(
      new CrudHttpError(409, { error: 'Conflict', code: 'record_conflict' }, { headers: { 'x-conflict-source': 'test' } }),
    )
    jest.mocked(resolvePhoneCallReadScope).mockResolvedValue({
      auth: { sub: 'staff', tenantId: 'tenant-1', orgId: 'org-b' },
      tenantId: 'tenant-1',
      organizationIds: ['org-b'],
      selectedOrganizationId: 'org-b',
      organizationScope: { selectedId: 'org-b', filterIds: ['org-b'], allowedIds: ['org-b'], tenantId: 'tenant-1' },
      container: { resolve: () => ({ execute }) },
    } as unknown as Awaited<ReturnType<typeof resolvePhoneCallReadScope>>)
    jest.mocked(findReadablePhoneCall).mockResolvedValue(call as Awaited<ReturnType<typeof findReadablePhoneCall>>)
    jest.mocked(runRouteMutationGuards).mockResolvedValue({ ok: true, runAfterSuccess: jest.fn() })

    const request = new Request(`http://localhost/api/phone_calls/calls/${call.id}/transcripts`, { method: 'DELETE' })
    const response = await DELETE(request, { params: { id: call.id } })

    expect(response.status).toBe(409)
    expect(response.headers.get('x-conflict-source')).toBe('test')
    expect(await response.json()).toMatchObject({ error: 'Conflict', code: 'record_conflict' })
  })
})
