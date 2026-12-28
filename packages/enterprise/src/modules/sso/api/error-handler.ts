import { NextResponse } from 'next/server'
import { SsoAdminAuthError } from './admin-context'
import { SsoConfigError } from '../services/ssoConfigService'
import { ScimTokenError } from '../services/scimTokenService'
import { ScimServiceError } from '../services/scimService'
import { scimJson, buildScimError } from '../lib/scim-response'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('sso')

interface SsoHttpError {
  message: string
  statusCode: number
}

function isSsoHttpError(err: unknown): err is SsoHttpError {
  return (
    err instanceof SsoAdminAuthError ||
    err instanceof SsoConfigError ||
    err instanceof ScimTokenError ||
    err instanceof ScimServiceError
  )
}

<<<<<<< HEAD
export function handleSsoAdminApiError(err: unknown, label: string): NextResponse {
=======
async function resolveSsoHttpErrorMessage(err: SsoHttpError): Promise<string> {
  const translation = readSsoErrorTranslation(err)
  if (!translation) return err.message
  const { translate } = await resolveTranslations()
  return translate(translation.key, err.message, translation.params)
}

export async function ssoErrorResponse(
  key: string,
  fallback: string,
  status: number,
  extra?: Record<string, unknown>,
): Promise<NextResponse> {
  const { translate } = await resolveTranslations()
  return NextResponse.json({ ...extra, error: translate(key, fallback) }, { status })
}

export async function handleSsoAdminApiError(err: unknown, label: string): Promise<NextResponse> {
  if (isCrudHttpError(err)) {
    return NextResponse.json(
      err.body,
      { status: err.status, ...(err.headers ? { headers: err.headers } : {}) },
    )
  }
>>>>>>> dc96b8ff31 (fix(security): scope custom API routes and SSO admin context to authorized organization (#13899) (#14600))
  if (isSsoHttpError(err)) {
    return NextResponse.json({ error: err.message }, { status: err.statusCode })
  }
  logger.error('SSO admin API error', { label, err })
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
}

export function handleScimApiError(err: unknown, label: string): Response {
  if (err instanceof ScimServiceError) {
    return scimJson(buildScimError(err.statusCode, err.message), err.statusCode)
  }
  logger.error('SCIM API error', { label, err })
  return scimJson(buildScimError(500, 'Internal server error'), 500)
}
