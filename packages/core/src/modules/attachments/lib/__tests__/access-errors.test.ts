/** @jest-environment node */

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { withAttachmentAccessErrors } from '../access-errors'

describe('withAttachmentAccessErrors', () => {
  it.each([
    ['header object', {
      'Set-Cookie': 'om_selected_org=; Path=/; Max-Age=0; SameSite=Lax',
      'Retry-After': '5',
      'Cache-Control': 'public, max-age=3600',
    }],
    ['Headers instance', new Headers({
      'Set-Cookie': 'om_selected_org=; Path=/; Max-Age=0; SameSite=Lax',
      'Retry-After': '5',
      'Cache-Control': 'public, max-age=3600',
    })],
  ] as const)('preserves typed-error recovery headers and enforces private caching with a %s', async (_label, originalHeaders) => {
    const body = { code: 'organization_selection_invalid', error: 'selected-organization-unavailable' }
    const error = new CrudHttpError(422, body, { headers: originalHeaders })
    const handler = withAttachmentAccessErrors(async () => { throw error })

    const response = await handler()

    expect(response.status).toBe(422)
    expect(await response.json()).toEqual(body)
    expect(response.headers.get('set-cookie')).toBe('om_selected_org=; Path=/; Max-Age=0; SameSite=Lax')
    expect(response.headers.get('retry-after')).toBe('5')
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(new Headers(originalHeaders).get('cache-control')).toBe('public, max-age=3600')
  })

  it('retains the status, body and private caching for a typed error without extra headers', async () => {
    const body = { error: 'attachment-not-found' }
    const handler = withAttachmentAccessErrors(async () => { throw new CrudHttpError(404, body) })

    const response = await handler()

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual(body)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(response.headers.get('set-cookie')).toBeNull()
  })

  it('keeps unexpected exceptions available to the route error boundary', async () => {
    const error = new Error('[internal] unexpected attachment lookup failure')
    const handler = withAttachmentAccessErrors(async () => { throw error })

    await expect(handler()).rejects.toBe(error)
  })
})
