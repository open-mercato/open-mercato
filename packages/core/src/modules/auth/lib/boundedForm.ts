import { NextResponse } from 'next/server'
import { readBoundedRequestBytes, WebhookBodyTooLargeError } from '@open-mercato/shared/lib/webhooks/body'

export const AUTH_FORM_BODY_MAX_BYTES = 16 * 1024

export type BoundedAuthFormResult =
  | { ok: true; form: FormData }
  | { ok: false; response: NextResponse }

export async function readBoundedAuthForm(
  req: Request,
  maxBytes: number = AUTH_FORM_BODY_MAX_BYTES,
): Promise<BoundedAuthFormResult> {
  let body: Uint8Array<ArrayBuffer>
  try {
    body = new Uint8Array(await readBoundedRequestBytes(req, { maxBytes }))
  } catch (error) {
    if (error instanceof WebhookBodyTooLargeError) {
      return { ok: false, response: NextResponse.json({ ok: false, error: 'Payload too large' }, { status: 413 }) }
    }
    throw error
  }
  const form = await new Response(body, {
    headers: { 'content-type': req.headers.get('content-type') ?? '' },
  }).formData()
  return { ok: true, form }
}
