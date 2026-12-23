import { z } from 'zod'
import { readBoundedRequestBytes } from '../webhooks/body'

export { WebhookBodyTooLargeError as PublicRequestBodyTooLargeError } from '../webhooks/body'

export const PUBLIC_REQUEST_BODY_LIMIT_BYTES = 1024 * 1024

export const publicRequestBodyTooLargeErrorSchema = z.object({
  error: z.literal('payload_too_large'),
})

export const publicRequestBodyTooLargeOkErrorSchema = z.object({
  ok: z.literal(false),
  error: z.literal('payload_too_large'),
})

export function readPublicRequestBytes(request: Request, maxBytes = PUBLIC_REQUEST_BODY_LIMIT_BYTES) {
  return readBoundedRequestBytes(request, { maxBytes, awaitCancellation: false })
}

export async function readPublicRequestText(request: Request, maxBytes?: number): Promise<string> {
  return new TextDecoder().decode(await readPublicRequestBytes(request, maxBytes))
}

export async function readPublicRequestJson(request: Request): Promise<unknown> {
  return JSON.parse(await readPublicRequestText(request))
}
