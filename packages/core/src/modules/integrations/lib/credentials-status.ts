import { isCredentialsEncryptionUnavailableError } from './credentials-service'

export type IntegrationCredentialsStatus = 'unreadable' | 'unavailable'

export function resolveCredentialsStatusFromError(error: unknown): IntegrationCredentialsStatus | null {
  if (!isCredentialsEncryptionUnavailableError(error)) return null
  return error.reason === 'no-dek' ? 'unavailable' : 'unreadable'
}
