import type { APIRequestContext, APIResponse } from '@playwright/test'
import { apiRequest } from '../api'
import { createPersonFixture } from '../crmFixtures'

jest.mock('../api', () => ({ apiRequest: jest.fn() }))

const mockedApiRequest = jest.mocked(apiRequest)
const request = {} as APIRequestContext
const person = { firstName: 'Ada', lastName: 'Lovelace', displayName: 'Ada Lovelace' }

function respondWith(status: number, body: unknown): void {
  mockedApiRequest.mockResolvedValue({
    ok: () => status < 400,
    status: () => status,
    text: async () => JSON.stringify(body),
  } as APIResponse)
}

async function failureMessage(): Promise<string> {
  const error = await createPersonFixture(request, 'token', person).then(
    () => null,
    (reason: Error) => reason,
  )
  return error?.message ?? ''
}

describe('CRM fixture creation failures', () => {
  it('includes the API error body in the failure message', async () => {
    respondWith(400, { error: 'displayName is already taken' })

    expect(await failureMessage()).toContain(
      'Failed POST /api/customers/people: 400 {"error":"displayName is already taken"}',
    )
  })

  it('truncates a long error body', async () => {
    respondWith(400, { error: `${'x'.repeat(5000)}end-of-body` })

    const message = await failureMessage()

    expect(message).toContain('x'.repeat(900))
    expect(message).not.toContain('end-of-body')
  })
})
