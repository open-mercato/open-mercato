import { NextResponse } from 'next/server'
import { resolveTranslations } from '../i18n/server'
import { translateCrudErrorBody, type CrudHttpError } from './errors'

/**
 * Answers a `CrudHttpError` the way `makeCrudRoute` does: its status, its body with `body.error`
 * translated for the request locale, and its headers (for example `Retry-After` on a 503). Use it
 * in a custom route's own catch so a typed error is never turned into a generic 500.
 */
export async function crudHttpErrorResponse(err: CrudHttpError): Promise<NextResponse> {
  let body: Record<string, unknown> = err.body
  try {
    const { translate } = await resolveTranslations()
    body = translateCrudErrorBody(err.body, translate)
  } catch {
    body = err.body
  }
  return NextResponse.json(body, { status: err.status, ...(err.headers ? { headers: err.headers } : {}) })
}
