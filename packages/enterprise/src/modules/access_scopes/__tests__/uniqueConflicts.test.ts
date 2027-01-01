/** @jest-environment node */

import { describe, expect, test } from '@jest/globals'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { OPTIMISTIC_LOCK_CONFLICT_CODE } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { concurrentCreateConflict, withUniqueViolationAs } from '../lib/uniqueConflicts'

function uniqueViolation(): Error {
  return Object.assign(new Error('duplicate key value violates unique constraint "access_scope_record_shares_live_uidx"'), { code: '23505' })
}

describe('withUniqueViolationAs', () => {
  test('returns the result of a write that succeeds', async () => {
    await expect(withUniqueViolationAs(async () => 'ok', concurrentCreateConflict)).resolves.toBe('ok')
  })

  test('maps a unique violation from a concurrent create to the given 409', async () => {
    const result = withUniqueViolationAs(async () => {
      throw uniqueViolation()
    }, concurrentCreateConflict)
    await expect(result).rejects.toBeInstanceOf(CrudHttpError)
    await expect(result).rejects.toMatchObject({ status: 409, body: { code: OPTIMISTIC_LOCK_CONFLICT_CODE } })
  })

  test('rethrows any other error unchanged', async () => {
    const failure = new Error('connection reset')
    await expect(withUniqueViolationAs(async () => {
      throw failure
    }, concurrentCreateConflict)).rejects.toBe(failure)
  })
})
