import type { z } from 'zod'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type React from 'react'

export type MfaMethodRecord = {
  id: string
  type: string
  userId: string
  tenantId?: string
  organizationId?: string | null
  secret?: string | null
  providerMetadata?: Record<string, unknown> | null
}

export type MfaProviderSetupResult = {
  setupId: string
  clientData: Record<string, unknown>
}

export type MfaProviderConfirmResult = {
  metadata: Record<string, unknown>
  secret?: string | null
}

export type MfaVerifyContext = {
  challenge?: Record<string, unknown> | null
}

export type MfaProviderWebAuthnOverride = {
  rpId: string
  expectedOrigins: string[]
}

export type MfaProviderRuntimeContext = {
  request?: Request
  commandContext?: Pick<CommandRuntimeContext, 'auth' | 'container'>
  audience?: MfaProviderAudience
  webauthn?: MfaProviderWebAuthnOverride
}

export type MfaProviderUser = {
  id: string
  email?: string | null
  tenantId: string
  organizationId?: string | null
}

export interface MfaSetupComponentProps {
  clientData: Record<string, unknown>
  onConfirm: (payload: unknown) => Promise<void>
  onCancel: () => void
}

export interface MfaVerifyComponentProps {
  clientData?: Record<string, unknown>
  onVerify: (payload: unknown) => Promise<void>
  onCancel: () => void
  onResend?: () => Promise<void>
}

export interface MfaProviderInterface {
  readonly type: string
  readonly label: string
  readonly icon: string
  readonly allowMultiple: boolean
  readonly setupSchema: z.ZodSchema
  readonly verifySchema: z.ZodSchema

  resolveSetupPayload?(user: MfaProviderUser, payload: unknown): Promise<unknown> | unknown
  prepareSetup?(
    userId: string,
    payload: unknown,
    context?: MfaProviderRuntimeContext,
  ): Promise<() => MfaProviderSetupResult>
  setup(
    userId: string,
    payload: unknown,
    context?: MfaProviderRuntimeContext,
  ): Promise<MfaProviderSetupResult>
  confirmSetup(
    userId: string,
    setupId: string,
    payload: unknown,
    context?: MfaProviderRuntimeContext,
  ): Promise<MfaProviderConfirmResult>
  prepareChallenge(
    userId: string,
    method: MfaMethodRecord,
    context?: MfaProviderRuntimeContext,
  ): Promise<{ clientData?: Record<string, unknown>; verifyContext?: MfaVerifyContext }>
  verify(
    userId: string,
    method: MfaMethodRecord,
    payload: unknown,
    context?: MfaVerifyContext,
    runtimeContext?: MfaProviderRuntimeContext,
  ): Promise<boolean>
}

export type MfaProviderComponents = {
  setup?: string
  list?: string
  details?: string
  challenge?: string
}

export type MfaProviderAudience = 'backoffice' | 'portal'

export const ALL_MFA_PROVIDER_AUDIENCES: readonly MfaProviderAudience[] = ['backoffice', 'portal']

export type MfaProviderSetup = MfaProviderInterface & {
  readonly components?: MfaProviderComponents
  readonly audiences?: MfaProviderAudience[]
}

export function resolveMfaProviderAudiences(provider: Pick<MfaProviderSetup, 'audiences'>): MfaProviderAudience[] {
  return provider.audiences?.length ? [...provider.audiences] : [...ALL_MFA_PROVIDER_AUDIENCES]
}

export function mfaProviderSupportsAudience(
  provider: Pick<MfaProviderSetup, 'audiences'>,
  audience: MfaProviderAudience,
): boolean {
  return resolveMfaProviderAudiences(provider).includes(audience)
}

export function buildMfaProviderComponentHandles(providerType: string): Required<MfaProviderComponents> {
  return {
    setup: `section:security.mfa.setup.provider:${providerType}`,
    list: `section:security.mfa.providers.list-item:${providerType}`,
    details: `section:security.mfa.provider.details:${providerType}`,
    challenge: `section:security.mfa.challenge.provider:${providerType}`,
  }
}

export function createMfaProviderSetup(
  provider: MfaProviderInterface,
  components?: MfaProviderComponents,
  audiences?: MfaProviderAudience[],
): MfaProviderSetup {
  return {
    type: provider.type,
    label: provider.label,
    icon: provider.icon,
    allowMultiple: provider.allowMultiple,
    setupSchema: provider.setupSchema,
    verifySchema: provider.verifySchema,
    resolveSetupPayload: provider.resolveSetupPayload?.bind(provider),
    ...(provider.prepareSetup ? { prepareSetup: provider.prepareSetup.bind(provider) } : {}),
    setup: provider.setup.bind(provider),
    confirmSetup: provider.confirmSetup.bind(provider),
    prepareChallenge: provider.prepareChallenge.bind(provider),
    verify: provider.verify.bind(provider),
    components,
    ...(audiences?.length ? { audiences: [...audiences] } : {}),
  }
}

export function isMfaProviderSetup(value: unknown): value is MfaProviderSetup {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<MfaProviderSetup>
  return typeof candidate.type === 'string'
    && typeof candidate.label === 'string'
    && typeof candidate.icon === 'string'
    && typeof candidate.allowMultiple === 'boolean'
    && typeof candidate.setup === 'function'
    && typeof candidate.confirmSetup === 'function'
    && typeof candidate.prepareChallenge === 'function'
    && typeof candidate.verify === 'function'
}
