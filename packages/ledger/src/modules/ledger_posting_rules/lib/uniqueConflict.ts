import { conflict, isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'

export async function withUniqueConflict<T>(
  constraint: string,
  message: () => string,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run()
  } catch (err) {
    if (isUniqueViolation(err, constraint)) throw conflict(message())
    throw err
  }
}

export const COST_CENTER_CODE_UNIQUE = 'posting_rules_cost_centers_scope_code_unique'
export const DEFAULT_ACCOUNT_POSTING_RULE_SOURCE_UNIQUE = 'posting_rules_default_account_posting_rules_source_unique'
export const POSTING_RULES_SETTINGS_SCOPE_UNIQUE = 'posting_rules_settings_scope_unique'
