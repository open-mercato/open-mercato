import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'

export function resolveFulltextEncryptionPolicy() {
  const override = process.env.SEARCH_EXCLUDE_ENCRYPTED_FIELDS?.trim()
  const defaultValue = isTenantDataEncryptionEnabled()
  return {
    set: Boolean(override),
    value: parseBooleanWithDefault(override, defaultValue),
    default: defaultValue,
  }
}
