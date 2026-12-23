import { registerAppDictionaryLoader } from '@open-mercato/shared/lib/i18n/server'
import { POST as publishDocument } from '../legal-documents/[id]/publish/route'
import polish from '../../i18n/pl.json'

jest.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers({ 'accept-language': 'pl' }),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => {
    throw new Error('[internal] Invalid inputs must be rejected before creating a request container')
  }),
}))

it('returns Polish error and field details when a publish request has invalid input', async () => {
  registerAppDictionaryLoader(async () => polish)
  const id = '33333333-3333-4333-8333-333333333333'
  const response = await publishDocument(
    new Request(`http://localhost/api/content/legal-documents/${id}/publish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ effectiveAt: 'tomorrow' }),
    }),
    { auth: { sub: 'user-1', tenantId: '11111111-1111-4111-8111-111111111111', orgId: null }, params: { id } },
  )

  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({
    error: 'Sprawdź przesłane wartości.',
    details: { fieldErrors: { effectiveAt: ['Podaj prawidłową wartość.'] } },
  })
})
