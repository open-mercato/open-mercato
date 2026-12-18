import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { readBoundedRequestBytes, WebhookBodyTooLargeError } from '@open-mercato/shared/lib/webhooks/body'

export const CART_REQUEST_BODY_MAX_BYTES = 1024 * 1024

export async function readCartRequestJson(request: Request): Promise<Record<string, unknown>> {
  let bytes: Uint8Array
  try {
    bytes = await readBoundedRequestBytes(request, { maxBytes: CART_REQUEST_BODY_MAX_BYTES, awaitCancellation: false })
  } catch (error) {
    if (!(error instanceof WebhookBodyTooLargeError)) throw error
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(413, {
      error: translate('cart.errors.payload_too_large', 'Request body is too large.'),
      code: 'cart_payload_too_large',
    })
  }
  if (!bytes.byteLength) return {}
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes))
    return (parsed ?? {}) as Record<string, unknown>
  } catch {
    return {}
  }
}
