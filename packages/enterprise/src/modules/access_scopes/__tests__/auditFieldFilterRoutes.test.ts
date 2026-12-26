/** @jest-environment node */

import { describe, expect, it } from '@jest/globals'
import { interceptors } from '../api/interceptors'

describe('audit-log field filter guard', () => {
  it('guards the action log list and its export', () => {
    const guarded = interceptors
      .filter((interceptor) => interceptor.id.endsWith('.field-filter-guard'))
      .map((interceptor) => ({ route: interceptor.targetRoute, scope: interceptor.scope, methods: interceptor.methods, hasBefore: typeof interceptor.before === 'function' }))
    expect(guarded).toEqual([
      { route: 'audit_logs/audit-logs/actions', scope: 'request', methods: ['GET'], hasBefore: true },
      { route: 'audit_logs/audit-logs/actions/export', scope: 'request', methods: ['GET'], hasBefore: true },
    ])
  })
})
