import { readBoundedRequestBytes } from '../webhooks/body'

export { WebhookBodyTooLargeError as PublicRequestBodyTooLargeError } from '../webhooks/body'

const PUBLIC_REQUEST_BODY_LIMIT_BYTES = 1024 * 1024

export function readPublicRequestBytes(request: Request, maxBytes = PUBLIC_REQUEST_BODY_LIMIT_BYTES) {
  return readBoundedRequestBytes(request, { maxBytes, awaitCancellation: false })
}

export async function readPublicRequestText(request: Request, maxBytes?: number): Promise<string> {
  return new TextDecoder().decode(await readPublicRequestBytes(request, maxBytes))
}

export async function readPublicRequestJson(request: Request): Promise<unknown> {
  return JSON.parse(await readPublicRequestText(request))
}
