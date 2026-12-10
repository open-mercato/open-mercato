export const ACCESS_SUBJECT_REQUIRED_CODE = 'ACCESS_SUBJECT_REQUIRED'
export const ACCESS_FIELD_QUERY_DENIED_CODE = 'ACCESS_FIELD_QUERY_DENIED'
export const ACCESS_HOOK_CONTRACT_CODE = 'ACCESS_HOOK_CONTRACT'

export class AccessHookContractError extends Error {
  readonly code = ACCESS_HOOK_CONTRACT_CODE
  readonly registrationKey: string

  constructor(registrationKey: string) {
    super(`[internal] ${registrationKey} is registered but does not implement the hook contract`)
    this.name = 'AccessHookContractError'
    this.registrationKey = registrationKey
  }
}

export class AccessSubjectRequiredError extends Error {
  readonly code = ACCESS_SUBJECT_REQUIRED_CODE
  readonly entityId: string

  constructor(entityId: string) {
    super(`[internal] access subject required for ${entityId}`)
    this.name = 'AccessSubjectRequiredError'
    this.entityId = entityId
  }
}

export class AccessFieldQueryDeniedError extends Error {
  readonly code = ACCESS_FIELD_QUERY_DENIED_CODE
  readonly status = 403
  readonly entityId: string
  readonly fields: string[]

  constructor(entityId: string, fields: string[] = []) {
    super(`[internal] field query denied for ${entityId}`)
    this.name = 'AccessFieldQueryDeniedError'
    this.entityId = entityId
    this.fields = [...fields]
  }
}

export function isAccessFieldQueryDeniedError(error: unknown): error is AccessFieldQueryDeniedError {
  if (error instanceof AccessFieldQueryDeniedError) return true
  return (
    error instanceof Error
    && (error as { code?: unknown }).code === ACCESS_FIELD_QUERY_DENIED_CODE
  )
}

export function isAccessSubjectRequiredError(error: unknown): error is AccessSubjectRequiredError {
  if (error instanceof AccessSubjectRequiredError) return true
  return error instanceof Error && (error as { code?: unknown }).code === ACCESS_SUBJECT_REQUIRED_CODE
}
