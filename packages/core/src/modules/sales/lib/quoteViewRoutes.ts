import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { z } from 'zod'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { translateCrudErrorBody, type CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { isCrossSiteBrowserRequest } from '@open-mercato/shared/lib/url'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { hashAuthToken } from '../../auth/lib/tokenHash'
import { SalesQuote } from '../data/entities'
import { readBoundedJsonBody } from './quoteViewBody'

export type QuoteViewTranslate = (key: string, fallback?: string) => string

export type QuoteViewRouteContext = { auth?: AuthContext | null }

export function quoteViewRouteAuth(ctx: QuoteViewRouteContext | undefined): AuthContext {
  return ctx?.auth ?? null
}

export const QUOTE_VIEW_NO_STORE_HEADERS = { 'Cache-Control': 'no-store' } as const

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function quoteViewJson(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: QUOTE_VIEW_NO_STORE_HEADERS })
}

export function quoteViewCrudErrorJson(err: CrudHttpError, translate: QuoteViewTranslate): NextResponse {
  const headers = new Headers(err.headers)
  for (const [name, value] of Object.entries(QUOTE_VIEW_NO_STORE_HEADERS)) headers.set(name, value)
  return NextResponse.json(translateCrudErrorBody(err.body, translate), { status: err.status, headers })
}

export function quoteViewEncryptionUnavailableResponse(
  err: unknown,
  translate: QuoteViewTranslate,
  code: string,
): NextResponse | null {
  if (!isEncryptionUnavailableError(err)) return null
  getTelemetryRuntime()?.reportError(err, { module: 'sales', code })
  return quoteViewCrudErrorJson(err, translate)
}

export function quoteViewNoContent(): NextResponse {
  return new NextResponse(null, { status: 204, headers: QUOTE_VIEW_NO_STORE_HEADERS })
}

export function quoteViewError(translate: QuoteViewTranslate, status: number, key: string, fallback: string): NextResponse {
  return quoteViewJson({ error: translate(key, fallback) }, status)
}

export function quoteViewNotFound(translate: QuoteViewTranslate): NextResponse {
  return quoteViewError(translate, 404, 'sales.quotes.public.notFound', 'Quote not found.')
}

export function quoteViewChoiceNotSaved(translate: QuoteViewTranslate): NextResponse {
  return quoteViewError(
    translate,
    503,
    'sales.quotes.public.tracking.choiceNotSaved',
    'Your choice may not have been saved, please try again.',
  )
}

export function rejectCrossSiteQuoteViewRequest(req: Request, translate: QuoteViewTranslate): NextResponse | null {
  if (!isCrossSiteBrowserRequest(req)) return null
  return quoteViewError(translate, 403, 'sales.quote_views.errors.crossSite', 'Cross-site requests are not allowed.')
}

export type ParsedQuoteViewBody<T> = { ok: true; value: T } | { ok: false; response: NextResponse }

export async function readQuoteViewBody<Schema extends z.ZodTypeAny>(
  req: Request,
  schema: Schema,
  translate: QuoteViewTranslate,
): Promise<ParsedQuoteViewBody<z.infer<Schema>>> {
  const body = await readBoundedJsonBody(req)
  if (!body.ok) {
    return {
      ok: false,
      response: quoteViewError(translate, 413, 'sales.quote_views.errors.payloadTooLarge', 'Request body is too large.'),
    }
  }
  const parsed = schema.safeParse(body.value ?? {})
  if (!parsed.success) {
    return {
      ok: false,
      response: quoteViewError(translate, 400, 'sales.quote_views.errors.invalidPayload', 'Invalid request.'),
    }
  }
  return { ok: true, value: parsed.data }
}

export async function findQuoteByPublicToken(em: EntityManager, token: string): Promise<SalesQuote | null> {
  return findOneWithDecryption(em, SalesQuote, { acceptanceToken: hashAuthToken(token), deletedAt: null })
}

export function isQuoteViewUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value)
}

export function actorUserIdOrNull(subject: string | null | undefined): string | null {
  return isQuoteViewUuid(subject) ? subject : null
}
