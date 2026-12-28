import {
  getRoleMutationErrorStatus,
  isStaleRoleMutationError,
  resolveRoleMutationErrorMessage,
} from '../roleMutationError'

const t = (_key: string, fallback?: string, params?: Record<string, string | number>) => {
  let text = fallback ?? _key
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{{${k}}}`, String(v))
    }
  }
  return text
}

describe('roleMutationError', () => {
  it('detects stale status codes (404, 409)', () => {
    expect(isStaleRoleMutationError({ status: 409 })).toBe(true)
    expect(isStaleRoleMutationError({ status: 404 })).toBe(true)
    expect(isStaleRoleMutationError({ status: 400 })).toBe(false)
    expect(isStaleRoleMutationError({ status: 403 })).toBe(false)
    expect(isStaleRoleMutationError({ status: 500 })).toBe(false)
    expect(isStaleRoleMutationError(new Error('network'))).toBe(false)
    expect(getRoleMutationErrorStatus(null)).toBeNull()
  })

  it('surfaces the server reason and refresh hint for 409 and 404', () => {
    const conflict = Object.assign(new Error('Role type already assigned for this entity'), { status: 409 })
    expect(resolveRoleMutationErrorMessage(conflict, 'Failed to assign role', t)).toBe(
      'Role type already assigned for this entity. Showing the latest assignments.',
    )

    const missing = Object.assign(new Error('Role not found'), { status: 404 })
    expect(resolveRoleMutationErrorMessage(missing, 'Failed to update role assignment.', t)).toBe(
      'Role not found. Showing the latest assignments.',
    )

    const withPeriod = Object.assign(new Error('Role already taken.'), { status: 409 })
    expect(resolveRoleMutationErrorMessage(withPeriod, 'Failed to assign role', t)).toBe(
      'Role already taken. Showing the latest assignments.',
    )
  })

  it('uses fallback with refresh hint when a 404/409 has no useful server message', () => {
    const generic = Object.assign(new Error('Request failed (404)'), { status: 404 })
    expect(resolveRoleMutationErrorMessage(generic, 'Failed to update role assignment.', t)).toBe(
      'Failed to update role assignment. Showing the latest assignments.',
    )
  })

  it('prefers specific fieldErrors when a 400 returns generic Validation failed (en or localized)', () => {
    const invalidRole = Object.assign(new Error('Validation failed'), {
      status: 400,
      fieldErrors: { roleType: 'Role type is not configured in the dictionary' },
    })
    expect(resolveRoleMutationErrorMessage(invalidRole, 'Failed to assign role', t)).toBe(
      'Role type is not configured in the dictionary',
    )

    const tPl = (key: string, fallback?: string) =>
      key === 'customers.errors.validationFailed' ? 'Walidacja nie powiodła się' : (fallback ?? key)
    const invalidRolePl = Object.assign(new Error('Walidacja nie powiodła się'), {
      status: 400,
      fieldErrors: { roleType: 'Typ roli nie jest skonfigurowany w słowniku' },
    })
    expect(resolveRoleMutationErrorMessage(invalidRolePl, 'Nie udało się przypisać roli', tPl)).toBe(
      'Typ roli nie jest skonfigurowany w słowniku',
    )
  })

  it('returns the fallback for 5xx, non-HTTP, and internal errors', () => {
    expect(resolveRoleMutationErrorMessage(new Error('assign failed'), 'Failed to assign role', t)).toBe(
      'Failed to assign role',
    )
    expect(
      resolveRoleMutationErrorMessage(Object.assign(new Error('boom'), { status: 500 }), 'Failed to assign role', t),
    ).toBe('Failed to assign role')
    expect(
      resolveRoleMutationErrorMessage(
        Object.assign(new Error('[internal] details'), { status: 400 }),
        'Failed to assign role',
        t,
      ),
    ).toBe('Failed to assign role')
  })

  it('maps optimistic-lock and record-lock conflicts to the localized recordModified copy instead of raw tokens (#8869)', () => {
    const optimisticLockError = Object.assign(new Error('record_modified'), {
      status: 409,
      body: {
        error: 'record_modified',
        code: 'optimistic_lock_conflict',
        currentUpdatedAt: '2026-12-01T10:00:05.000Z',
        expectedUpdatedAt: '2026-12-01T10:00:00.000Z',
      },
    })
    expect(resolveRoleMutationErrorMessage(optimisticLockError, 'Failed to update role assignment.', t)).toBe(
      'This record was modified by someone else. Refresh and try again.',
    )

    const recordLockError = Object.assign(new Error('record_lock_conflict'), {
      status: 409,
      body: { error: 'record_lock_conflict', code: 'record_lock_conflict' },
    })
    expect(resolveRoleMutationErrorMessage(recordLockError, 'Failed to update role assignment.', t)).toBe(
      'This record was modified by someone else. Refresh and try again.',
    )

    const bareTokenError = Object.assign(new Error('record_modified'), { status: 409 })
    expect(resolveRoleMutationErrorMessage(bareTokenError, 'Failed to update role assignment.', t)).toBe(
      'This record was modified by someone else. Refresh and try again.',
    )
  })
})
