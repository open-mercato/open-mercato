export class CalendarVersionConflictError extends Error {
  readonly code = 'calendar_version_conflict'
  constructor(message = 'Calendar event version conflict') {
    super(message)
    this.name = 'CalendarVersionConflictError'
  }
}

export class CalendarAuthError extends Error {
  readonly code = 'calendar_auth_error'
  constructor(message = 'Calendar provider authentication failed') {
    super(message)
    this.name = 'CalendarAuthError'
  }
}

export class CalendarRateLimitError extends Error {
  readonly code = 'calendar_rate_limit'
  readonly retryAfter?: number
  constructor(message = 'Calendar provider rate limit exceeded', options?: { retryAfter?: number }) {
    super(message)
    this.name = 'CalendarRateLimitError'
    if (typeof options?.retryAfter === 'number' && Number.isFinite(options.retryAfter) && options.retryAfter >= 0) {
      this.retryAfter = options.retryAfter
    }
  }
}

export class CalendarNotFoundError extends Error {
  readonly code = 'calendar_not_found'
  constructor(message = 'Calendar resource not found') {
    super(message)
    this.name = 'CalendarNotFoundError'
  }
}

export class CalendarExpansionRestartRequiredError extends Error {
  readonly code = 'calendar_expansion_restart_required'
  constructor(message = 'Calendar series expansion page state requires restart') {
    super(message)
    this.name = 'CalendarExpansionRestartRequiredError'
  }
}

export class CalendarProviderUnavailableError extends Error {
  readonly code = 'calendar_provider_unavailable'
  constructor(message = 'Calendar provider temporarily unavailable') {
    super(message)
    this.name = 'CalendarProviderUnavailableError'
  }
}

export function isCalendarAuthError(err: unknown): err is CalendarAuthError {
  return err instanceof CalendarAuthError || (err instanceof Error && (err as { code?: unknown }).code === 'calendar_auth_error')
}

export function isCalendarRateLimitError(err: unknown): err is CalendarRateLimitError {
  return err instanceof CalendarRateLimitError || (err instanceof Error && (err as { code?: unknown }).code === 'calendar_rate_limit')
}

export function isCalendarVersionConflictError(err: unknown): err is CalendarVersionConflictError {
  return err instanceof CalendarVersionConflictError || (err instanceof Error && (err as { code?: unknown }).code === 'calendar_version_conflict')
}

export function isCalendarExpansionRestartRequiredError(err: unknown): err is CalendarExpansionRestartRequiredError {
  return err instanceof CalendarExpansionRestartRequiredError || (err instanceof Error && (err as { code?: unknown }).code === 'calendar_expansion_restart_required')
}

export function isCalendarProviderUnavailableError(err: unknown): err is CalendarProviderUnavailableError {
  return err instanceof CalendarProviderUnavailableError || (err instanceof Error && (err as { code?: unknown }).code === 'calendar_provider_unavailable')
}
