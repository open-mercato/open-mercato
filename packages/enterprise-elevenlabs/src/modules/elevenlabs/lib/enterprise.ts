import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'

export const ENTERPRISE_MODULES_ENV = 'OM_ENABLE_ENTERPRISE_MODULES'

type EnvSource = Record<string, string | undefined>

/**
 * Runtime activation gate for the commercial ElevenLabs package. Fails closed: without
 * `OM_ENABLE_ENTERPRISE_MODULES=true` no DI service is registered and every route answers
 * `enterprise_disabled`. The flag is not a license; entitlement belongs to the Enterprise distribution.
 */
export function isElevenLabsEnterpriseEnabled(env: EnvSource = process.env): boolean {
  return parseBooleanToken(env[ENTERPRISE_MODULES_ENV] ?? '') === true
}
