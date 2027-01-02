const apiCallMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: (...args: unknown[]) => apiCallMock(...args) }))

import { createAnonymousRuntimeClient, createAuthRuntimeClient } from '../ui/public/state/runtime-client'

type ClientArgs = Parameters<typeof createAnonymousRuntimeClient>[0]

describe('anonymous form runtime client', () => {
  beforeEach(() => apiCallMock.mockReset())

  it.each([401, 410])('reports an upload refused with %i as ended access', async (status) => {
    apiCallMock.mockResolvedValue({ ok: false, status, result: null })
    const client = createAnonymousRuntimeClient({
      context: {} as ClientArgs['context'],
      accessToken: 'access-token',
      mode: 'personal',
      token: 'invitation-token',
    })

    await expect(client.uploadAttachment('submission', 'scan', new Blob(['content']) as File)).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  })

  it('passes on why a submission was refused', async () => {
    apiCallMock.mockResolvedValue({ ok: false, status: 409, result: { error: 'ALREADY_SUBMITTED' } })
    const refused = { status: 409, result: null, error: 'ALREADY_SUBMITTED' }
    const anonymous = createAnonymousRuntimeClient({
      context: {} as ClientArgs['context'],
      accessToken: 'access-token',
      mode: 'personal',
      token: 'invitation-token',
    })
    const signedIn = createAuthRuntimeClient({ formKey: 'intake', subjectType: 'customer', subjectId: 'subject' })

    await expect(anonymous.submit('submission', { base_revision_id: 'revision' })).resolves.toEqual(refused)
    await expect(signedIn.submit('submission', { base_revision_id: 'revision' })).resolves.toEqual(refused)
  })

  it('keeps an invitee on the form when the access token is refused', async () => {
    apiCallMock.mockResolvedValue({ ok: false, status: 401, result: null })
    const client = createAnonymousRuntimeClient({
      context: {} as ClientArgs['context'],
      accessToken: 'access-token',
      mode: 'personal',
      token: 'invitation-token',
    })

    await expect(client.save('submission', { base_revision_id: 'revision', patch: {} })).resolves.toEqual({ status: 401, result: null })
    await expect(client.submit('submission', { base_revision_id: 'revision' })).resolves.toEqual({ status: 401, result: null })
    await expect(client.loadSubmissionDetail('submission')).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    for (const [, init] of apiCallMock.mock.calls) {
      expect(init.headers).toMatchObject({ 'x-om-unauthorized-redirect': '0' })
    }
    expect(apiCallMock).toHaveBeenCalledTimes(3)
  })
})
