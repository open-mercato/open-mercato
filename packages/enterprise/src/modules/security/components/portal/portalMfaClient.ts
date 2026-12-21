'use client'

import { startAuthentication, startRegistration, type PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser'
import { isClientModuleEnabled } from '@open-mercato/ui/backend/modules/isClientModuleEnabled'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { isSafeRelativePortalPath } from '@open-mercato/core/modules/portal/lib/mfaRedirect'
import { buildMfaApiPath } from '../mfa-api-context'

export const PORTAL_MFA_API_BASE = '/api/security/portal/mfa'

export const PORTAL_TOTP_PROVIDER = 'totp'
export const PORTAL_PASSKEY_PROVIDER = 'passkey'
export const PORTAL_SUPPORTED_PROVIDER_TYPES: readonly string[] = [PORTAL_TOTP_PROVIDER, PORTAL_PASSKEY_PROVIDER]

export type PortalMfaReauth =
  | { currentPassword: string }
  | { methodType: 'totp'; payload: { code: string } }
  | { methodType: 'passkey'; challengeToken: string; payload: Record<string, unknown> }

export async function collectPortalPasskeyReauth(): Promise<PortalMfaReauth> {
  const { challengeToken, clientData } = await readApiResultOrThrow<{
    challengeToken: string
    clientData: PublicKeyCredentialRequestOptionsJSON
  }>(portalMfaPath('reauth', 'prepare'), { method: 'POST' })
  const response = await startAuthentication({ optionsJSON: clientData })
  return { methodType: 'passkey', challengeToken, payload: { response } }
}

export type PortalMfaStatus = {
  enrolled: boolean
  enforced: boolean
  deadline: string | null
  compliant: boolean
  canManage?: boolean
}

export type PortalMfaMethod = {
  id: string
  type: string
  label: string | null
  createdAt: string
  lastUsedAt: string | null
}

export type PortalMfaMethodsResponse = {
  methods: PortalMfaMethod[]
  recoveryCodesRemaining: number
}

export type PortalMfaProvider = {
  type: string
  label: string
  icon: string
  allowMultiple: boolean
}

export type PortalMfaProvidersResponse = {
  providers: PortalMfaProvider[]
  policy?: { enforced: boolean; allowedMethods: string[] | null; deadline: string | null }
}

export type PortalMfaSetupStart = {
  setupId: string
  clientData: Record<string, unknown>
}

export type PortalMfaConfirmResult = {
  ok: boolean
  recoveryCodes?: string[]
  redirect?: string
}

export type PortalTotpSetupData = {
  setupId: string
  secret: string | null
  qrDataUrl: string | null
}

export function portalMfaPath(segment: string, ...params: string[]): string {
  return buildMfaApiPath(PORTAL_MFA_API_BASE, segment, ...params)
}

export function readErrorStatus(error: unknown): number | null {
  if (!error || typeof error !== 'object' || !('status' in error)) return null
  const status = (error as { status?: unknown }).status
  return typeof status === 'number' ? status : null
}

export const PORTAL_MFA_PASSWORD_REQUIRED_CODE = 'password_required'

export function readErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object' || !('code' in error)) return null
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : null
}

export function readErrorMessage(error: unknown, fallback: string): string {
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string' && message.trim().length > 0) return message
  }
  return fallback
}

export function readAttemptsRemaining(error: unknown): number | null {
  if (!error || typeof error !== 'object' || !('attemptsRemaining' in error)) return null
  const value = (error as { attemptsRemaining?: unknown }).attemptsRemaining
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function isPortalMfaGraceActive(status: PortalMfaStatus | null, now: number = Date.now()): boolean {
  if (!status || !status.enforced || status.compliant || !status.deadline) return false
  const deadline = new Date(status.deadline).getTime()
  return Number.isFinite(deadline) && deadline > now
}

export function resolvePortalRedirect(value: unknown, fallback: string, orgSlug?: string | null): string {
  if (isClientModuleEnabled('portal') === false) return fallback
  return isSafeRelativePortalPath(value, orgSlug) ? value : fallback
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function readTotpSetup(start: PortalMfaSetupStart): PortalTotpSetupData {
  return {
    setupId: start.setupId,
    secret: readNonEmptyString(start.clientData.secret),
    qrDataUrl: readNonEmptyString(start.clientData.qrDataUrl),
  }
}

export async function startPortalMfaSetup(
  providerType: string,
  body: Record<string, unknown> = {},
): Promise<PortalMfaSetupStart> {
  const result = await readApiResultOrThrow<{ setupId?: string; clientData?: Record<string, unknown> }>(
    portalMfaPath('provider', providerType),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
  )
  const setupId = readNonEmptyString(result.setupId)
  if (!setupId) throw new Error('[internal] Missing setupId')
  return { setupId, clientData: result.clientData && typeof result.clientData === 'object' ? result.clientData : {} }
}

export async function confirmPortalMfaSetup(
  providerType: string,
  setupId: string,
  payload: Record<string, unknown>,
): Promise<PortalMfaConfirmResult> {
  return readApiResultOrThrow<PortalMfaConfirmResult>(portalMfaPath('provider', providerType), {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ setupId, payload }),
  })
}

export async function registerPortalPasskey(reauth?: PortalMfaReauth): Promise<PortalMfaConfirmResult> {
  const start = await startPortalMfaSetup(PORTAL_PASSKEY_PROVIDER, reauth ? { reauth } : {})
  const response = await startRegistration({ optionsJSON: start.clientData as never })
  return confirmPortalMfaSetup(PORTAL_PASSKEY_PROVIDER, start.setupId, { response })
}
