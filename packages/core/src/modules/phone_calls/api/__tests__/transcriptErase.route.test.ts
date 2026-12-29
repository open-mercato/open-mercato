import { DELETE } from '../calls/[id]/transcripts/route'
import { findReadablePhoneCall, resolvePhoneCallReadScope } from '../../lib/callReadScope'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { PHONE_CALL_RESOURCE_KIND } from '@open-mercato/shared/modules/phone_calls/types'

jest.mock('../../lib/callReadScope', () => ({
  findReadablePhoneCall: jest.fn(),
  resolvePhoneCallReadScope: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({ runRouteMutationGuards: jest.fn() }))

it('guards transcript erasure as an update to its scoped phone call', async () => {
  const call = {
    id: '11111111-1111-4111-8111-111111111111',
    tenantId: 'tenant',
    organizationId: 'organization',
  }
  const execute = jest.fn().mockResolvedValue({ result: { phoneCallId: call.id, versionCount: 1 } })
  const runAfterSuccess = jest.fn().mockResolvedValue(undefined)
  jest.mocked(resolvePhoneCallReadScope).mockResolvedValue({
    auth: { sub: 'staff' },
    container: { resolve: () => ({ execute }) },
  } as unknown as Awaited<ReturnType<typeof resolvePhoneCallReadScope>>)
  jest.mocked(findReadablePhoneCall).mockResolvedValue(call as Awaited<ReturnType<typeof findReadablePhoneCall>>)
  jest.mocked(runRouteMutationGuards).mockResolvedValue({ ok: true, runAfterSuccess })

  const request = new Request(`http://localhost/api/phone_calls/calls/${call.id}/transcripts`, { method: 'DELETE' })
  const response = await DELETE(request, { params: { id: call.id } })

  expect(response.status).toBe(200)
  expect(runRouteMutationGuards).toHaveBeenCalledWith(expect.objectContaining({
    auth: expect.objectContaining({ tenantId: call.tenantId, organizationId: call.organizationId, userId: 'staff' }),
    input: expect.objectContaining({ resourceKind: PHONE_CALL_RESOURCE_KIND, resourceId: call.id, operation: 'update' }),
  }))
  expect(execute).toHaveBeenCalledWith('phone_calls.transcript.erase', expect.objectContaining({
    input: { phoneCallId: call.id, tenantId: call.tenantId, organizationId: call.organizationId },
  }))
  expect(runAfterSuccess).toHaveBeenCalledWith(call.id)
})
