export type ConsentAction = 'granted' | 'withdrawn'

export const CONSENT_SOURCES = [
  'onboarding',
  'admin',
  'portal',
  'api',
  'checkout',
  'system',
] as const

export type ConsentSource = (typeof CONSENT_SOURCES)[number]

export type ConsentTypeDefinition = {
  id: string
  labelKey: string
  documentKind?: 'terms' | 'privacy'
}

export const consentTypeDefinitions: readonly ConsentTypeDefinition[] = [
  { id: 'marketing_email', labelKey: 'auth.consents.types.marketing_email' },
  { id: 'terms', labelKey: 'auth.consents.types.terms', documentKind: 'terms' },
  { id: 'privacy', labelKey: 'auth.consents.types.privacy', documentKind: 'privacy' },
] as const

export type ConsentTypeId = (typeof consentTypeDefinitions)[number]['id']

export function findConsentTypeDefinition(id: string): ConsentTypeDefinition | undefined {
  return consentTypeDefinitions.find((entry) => entry.id === id)
}

export function isKnownConsentType(id: string): boolean {
  return consentTypeDefinitions.some((entry) => entry.id === id)
}

export type ConsentItem = {
  id: string
  consentType: string
  isGranted: boolean
  grantedAt: string | null
  withdrawnAt: string | null
  source: string | null
  ipAddress: string | null
  documentId?: string | null
  documentKind?: string | null
  documentVersion?: number | null
  documentContentHash?: string | null
  integrityValid: boolean
  createdAt: string
  updatedAt: string | null
}

export type ConsentEventItem = {
  labelKey?: string | null
  labelHash?: string | null
  id: string
  consentType: string
  action: ConsentAction
  occurredAt: string
  source: string | null
  documentId: string | null
  documentKind: string | null
  documentVersion: number | null
  documentContentHash: string | null
  integrityValid: boolean
  anonymizedAt: string | null
}
