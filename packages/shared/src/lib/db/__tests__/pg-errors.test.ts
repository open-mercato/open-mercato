import {
  classifyReplicaReadFailure,
  getForeignKeyViolationConstraint,
  getUniqueViolationConstraint,
  isForeignKeyViolation,
  isTransientDbError,
  isTransientLockDbError,
  isUniqueViolation,
  readPgSqlState,
} from '../pg-errors'

describe('isTransientDbError', () => {
  it('is true for the max_connections SQLSTATE', () => {
    expect(isTransientDbError({ code: '53300' })).toBe(true)
  })

  it('is true for connection-family SQLSTATEs', () => {
    for (const code of ['53400', '57P01', '57P02', '57P03', '08000', '08001', '08003', '08006']) {
      expect(isTransientDbError({ code })).toBe(true)
    }
  })

  it('is true for driver/ORM-wrapped connection messages that drop the SQLSTATE', () => {
    expect(isTransientDbError(new Error('sorry, too many clients already'))).toBe(true)
    expect(isTransientDbError(new Error('Knex: Timeout acquiring a connection. The pool is probably full.'))).toBe(true)
    expect(isTransientDbError(new Error('Unable to acquire a connection'))).toBe(true)
    expect(isTransientDbError(new Error('timeout exceeded when trying to connect'))).toBe(true)
    expect(isTransientDbError(new Error('Connection terminated unexpectedly'))).toBe(true)
    expect(isTransientDbError(new Error('the database system is starting up'))).toBe(true)
  })

  it('is false for bare socket errors with no Postgres signal (avoids false positives)', () => {
    // Generic socket failures can come from any outbound connection (HTTP, cache,
    // queue), so they must NOT be attributed to the database.
    expect(isTransientDbError({ code: 'ECONNREFUSED' })).toBe(false)
    expect(isTransientDbError({ code: 'ETIMEDOUT' })).toBe(false)
    expect(isTransientDbError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))).toBe(false)
  })

  it('is false for a unique violation and other query-level errors', () => {
    expect(isTransientDbError({ code: '23505' })).toBe(false)
    expect(isTransientDbError({ code: '40P01' })).toBe(false) // deadlock — not a connection failure
    expect(isTransientDbError({ code: '40001' })).toBe(false) // serialization — not a connection failure
  })

  it('is false for non-DB and empty errors', () => {
    expect(isTransientDbError(new Error('something unrelated broke'))).toBe(false)
    expect(isTransientDbError(null)).toBe(false)
    expect(isTransientDbError(undefined)).toBe(false)
    expect(isTransientDbError('a string')).toBe(false)
  })

  it('does not overlap with isUniqueViolation', () => {
    const uniqueErr = { code: '23505', message: 'duplicate key value violates unique constraint' }
    expect(isUniqueViolation(uniqueErr)).toBe(true)
    expect(isTransientDbError(uniqueErr)).toBe(false)
  })
})

describe('isTransientLockDbError', () => {
  it('matches lock, statement and idle-in-transaction timeouts', () => {
    for (const code of ['55P03', '57014', '25P03']) {
      expect(isTransientLockDbError({ code })).toBe(true)
    }
  })

  it('matches the pg-pool acquire timeout and the node-postgres not-queryable error', () => {
    expect(isTransientLockDbError(new Error('timeout exceeded when trying to connect'))).toBe(true)
    expect(isTransientLockDbError(new Error('Client has encountered a connection error and is not queryable'))).toBe(true)
  })

  it('matches everything isTransientDbError matches', () => {
    for (const code of ['53300', '53400', '57P01', '57P02', '57P03', '08000', '08001', '08003', '08006']) {
      expect(isTransientLockDbError({ code })).toBe(true)
    }
    expect(isTransientLockDbError(new Error('sorry, too many clients already'))).toBe(true)
    expect(isTransientLockDbError(new Error('Connection terminated unexpectedly'))).toBe(true)
  })

  it('looks through cause and previous on every layer of the wrapper chain', () => {
    expect(isTransientLockDbError({ message: 'wrapped', cause: { code: '55P03' } })).toBe(true)
    expect(isTransientLockDbError({ message: 'wrapped', previous: { code: '57014' } })).toBe(true)
    expect(isTransientLockDbError({ message: 'outer', cause: { message: 'inner', previous: { code: '25P03' } } })).toBe(true)
    expect(isTransientLockDbError(new Error('commit failed', { cause: new Error('timeout exceeded when trying to connect') }))).toBe(true)
    expect(
      isTransientLockDbError({ message: 'wrapped', cause: new Error('Client has encountered a connection error and is not queryable') }),
    ).toBe(true)
    expect(isTransientLockDbError({ message: 'wrapped', previous: { code: '53300' } })).toBe(true)
  })

  it('is false for query-level conflicts, socket codes and non-DB errors', () => {
    expect(isTransientLockDbError({ code: '23505' })).toBe(false)
    expect(isTransientLockDbError({ code: '40P01' })).toBe(false)
    expect(isTransientLockDbError({ code: '40001' })).toBe(false)
    expect(isTransientLockDbError({ code: 'ECONNREFUSED' })).toBe(false)
    expect(isTransientLockDbError(new Error('something unrelated broke'))).toBe(false)
    expect(isTransientLockDbError(null)).toBe(false)
    expect(isTransientLockDbError(undefined)).toBe(false)
    expect(isTransientLockDbError('timeout exceeded when trying to connect')).toBe(false)
  })

  it('stops on cyclic or very deep wrapper chains', () => {
    const cyclic: Record<string, unknown> = { message: 'loop' }
    cyclic.cause = cyclic
    expect(isTransientLockDbError(cyclic)).toBe(false)
    const deep = { cause: { cause: { cause: { cause: { cause: { code: '55P03' } } } } } }
    expect(isTransientLockDbError(deep)).toBe(false)
  })

  it('leaves isTransientDbError unchanged for the lock-only signals', () => {
    for (const code of ['55P03', '57014', '25P03']) {
      expect(isTransientDbError({ code })).toBe(false)
    }
    expect(isTransientDbError(new Error('Client has encountered a connection error and is not queryable'))).toBe(false)
    expect(isTransientDbError({ message: 'wrapped', cause: { code: '53300' } })).toBe(false)
  })
})

describe('isUniqueViolation', () => {
  it('matches the 23505 SQLSTATE and the MikroORM exception name', () => {
    expect(isUniqueViolation({ code: '23505' })).toBe(true)
    expect(isUniqueViolation({ name: 'UniqueConstraintViolationException', message: 'insert failed' })).toBe(true)
  })

  it('matches a violation wrapped behind cause or previous', () => {
    expect(isUniqueViolation(new Error('flush failed', { cause: { code: '23505' } }))).toBe(true)
    expect(isUniqueViolation({ message: 'transaction failed', previous: { name: 'UniqueConstraintViolationException' } })).toBe(true)
  })

  it('falls back to the exact Postgres message when the driver drops the code', () => {
    expect(isUniqueViolation(new Error('duplicate key value violates unique constraint "rules_rule_id_unique"'))).toBe(true)
  })

  it('is false for a non-DB error that only mentions a unique constraint', () => {
    expect(isUniqueViolation(new Error('Field "slug" has no unique constraint configured'))).toBe(false)
    expect(isUniqueViolation(new Error('duplicate key value in payload'))).toBe(false)
  })

  it('is false for other SQLSTATEs and non-objects', () => {
    expect(isUniqueViolation({ code: '23503', message: 'violates foreign key constraint' })).toBe(false)
    expect(isUniqueViolation('duplicate key value violates unique constraint')).toBe(false)
    expect(isUniqueViolation(null)).toBe(false)
  })
})

describe('isForeignKeyViolation', () => {
  it('is true for the foreign_key_violation SQLSTATE', () => {
    expect(isForeignKeyViolation({ code: '23503' })).toBe(true)
  })

  it('is true for ORM-wrapped messages that drop the SQLSTATE', () => {
    expect(
      isForeignKeyViolation(
        new Error('update or delete on table "users" violates foreign key constraint "sidebar_variants_user_id_foreign" on table "sidebar_variants"'),
      ),
    ).toBe(true)
  })

  it('looks through MikroORM wrapper chains (cause / previous), including re-wrapped errors', () => {
    expect(isForeignKeyViolation({ message: 'wrapped', cause: { code: '23503' } })).toBe(true)
    expect(isForeignKeyViolation({ message: 'wrapped', previous: { code: '23503' } })).toBe(true)
    expect(isForeignKeyViolation({ message: 'outer', cause: { message: 'inner', previous: { code: '23503' } } })).toBe(true)
  })

  it('stops on cyclic or very deep wrapper chains', () => {
    const cyclic: Record<string, unknown> = { message: 'loop' }
    cyclic.cause = cyclic
    expect(isForeignKeyViolation(cyclic)).toBe(false)
    const deep = { cause: { cause: { cause: { cause: { cause: { code: '23503' } } } } } }
    expect(isForeignKeyViolation(deep)).toBe(false)
  })

  it('is false for unique violations, transient errors and non-DB errors', () => {
    expect(isForeignKeyViolation({ code: '23505' })).toBe(false)
    expect(isForeignKeyViolation({ code: '53300' })).toBe(false)
    expect(isForeignKeyViolation(new Error('something unrelated broke'))).toBe(false)
    expect(isForeignKeyViolation(null)).toBe(false)
  })
})

describe('getForeignKeyViolationConstraint', () => {
  const driverMessage = 'update or delete on table "users" violates foreign key constraint "sidebar_variants_user_id_foreign" on table "sidebar_variants"'

  it('reads the pg constraint field from the top-level error', () => {
    expect(getForeignKeyViolationConstraint({ code: '23503', constraint: 'user_roles_user_id_foreign' })).toBe('user_roles_user_id_foreign')
  })

  it('reads the constraint from a wrapped driver error', () => {
    expect(getForeignKeyViolationConstraint({ message: 'wrapped', previous: { code: '23503', constraint: 'sessions_user_id_foreign' } })).toBe('sessions_user_id_foreign')
    expect(getForeignKeyViolationConstraint({ message: 'wrapped', cause: { code: '23503', constraint: 'user_acls_user_id_foreign' } })).toBe('user_acls_user_id_foreign')
  })

  it('falls back to the quoted constraint in the driver message', () => {
    expect(getForeignKeyViolationConstraint(new Error(driverMessage))).toBe('sidebar_variants_user_id_foreign')
  })

  it('is null when nothing identifies the constraint', () => {
    expect(getForeignKeyViolationConstraint({ code: '23503' })).toBeNull()
    expect(getForeignKeyViolationConstraint(new Error('something unrelated broke'))).toBeNull()
    expect(getForeignKeyViolationConstraint(null)).toBeNull()
  })
})

describe('getUniqueViolationConstraint', () => {
  const driverMessage = 'duplicate key value violates unique constraint "channel_thread_mappings_ext_conv_uq"'

  it('reads the pg constraint field from the top-level error', () => {
    expect(getUniqueViolationConstraint({ code: '23505', constraint: 'external_messages_channel_external_uq' })).toBe('external_messages_channel_external_uq')
  })

  it('reads the constraint from a wrapped driver error', () => {
    expect(getUniqueViolationConstraint({ message: 'wrapped', previous: { code: '23505', constraint: 'channel_thread_mappings_ext_conv_uq' } })).toBe('channel_thread_mappings_ext_conv_uq')
    expect(getUniqueViolationConstraint({ message: 'wrapped', cause: { code: '23505', constraint: 'message_channel_links_message_uq' } })).toBe('message_channel_links_message_uq')
  })

  it('falls back to the quoted constraint in the driver message', () => {
    expect(getUniqueViolationConstraint(new Error(driverMessage))).toBe('channel_thread_mappings_ext_conv_uq')
  })

  it('is null for an error that is not a unique violation, even when it names a constraint', () => {
    expect(getUniqueViolationConstraint({ code: '23503', constraint: 'user_roles_user_id_foreign' })).toBeNull()
    expect(getUniqueViolationConstraint(new Error('something unrelated broke'))).toBeNull()
    expect(getUniqueViolationConstraint(null)).toBeNull()
  })

  it('is null when nothing identifies the constraint', () => {
    expect(getUniqueViolationConstraint({ code: '23505' })).toBeNull()
  })
})

describe('readPgSqlState', () => {
  it('reads a 5-character SQLSTATE off the top-level error', () => {
    expect(readPgSqlState({ code: '42P01' })).toBe('42P01')
  })

  it('reads a SQLSTATE from a nested cause', () => {
    expect(readPgSqlState({ message: 'wrapped', cause: { code: '23505' } })).toBe('23505')
  })

  it('is null for a Node system error code, which is not a 5-character SQLSTATE', () => {
    expect(readPgSqlState({ code: 'ECONNREFUSED' })).toBeNull()
  })

  it('is null for a Node internal error code', () => {
    expect(readPgSqlState({ code: 'ERR_INVALID_ARG_TYPE' })).toBeNull()
  })

  it('is null for five-letter Node errno codes, which are not a 5-character SQLSTATE', () => {
    expect(readPgSqlState({ code: 'EPIPE' })).toBeNull()
    expect(readPgSqlState({ code: 'EPERM' })).toBeNull()
    expect(readPgSqlState({ code: 'EBUSY' })).toBeNull()
  })

  it('is null for non-DB and empty errors', () => {
    expect(readPgSqlState(new Error('something unrelated broke'))).toBeNull()
    expect(readPgSqlState(null)).toBeNull()
    expect(readPgSqlState(undefined)).toBeNull()
  })
})

describe('classifyReplicaReadFailure', () => {
  test.each([
    [{ code: 'ECONNREFUSED' }, 'connection'],
    [{ code: 'ECONNRESET' }, 'connection'],
    [{ code: 'ETIMEDOUT' }, 'connection'],
    [{ code: 'EHOSTUNREACH' }, 'connection'],
    [{ code: 'ENETUNREACH' }, 'connection'],
    [{ code: 'ENOTFOUND' }, 'connection'],
    [{ code: 'EAI_AGAIN', message: 'getaddrinfo EAI_AGAIN standby' }, 'connection'],
    [{ code: 'EPIPE' }, 'connection'],
    [{ code: '57P01' }, 'connection'],
    [{ code: '57P03' }, 'connection'],
    [{ code: '08006' }, 'connection'],
    [{ message: 'timeout exceeded when trying to connect' }, 'connection'],
    [{ code: '40001', message: 'canceling statement due to conflict with recovery' }, 'recovery-conflict'],
    [{ code: '40P01', message: 'canceling statement due to conflict with recovery' }, 'recovery-conflict'],
    [{ code: '53300', message: 'sorry, too many clients already' }, 'connection'],
    [{ message: 'sorry, too many clients already' }, 'connection'],
    [{ code: '25006', message: 'cannot execute UPDATE in a read-only transaction' }, 'read-only'],
    [{ code: '40001', message: 'could not serialize access due to concurrent update' }, null],
    [{ code: '42601', message: 'syntax error' }, null],
    [{ code: '42501', message: 'permission denied' }, null],
    [{ code: '23505', message: 'duplicate key' }, null],
  ])('%j -> %s', (shape, expected) => {
    expect(classifyReplicaReadFailure(Object.assign(new Error(shape.message ?? 'x'), shape))).toBe(expected)
  })

  test('reads wrapped driver errors', () => {
    const cause = Object.assign(new Error('terminating connection'), { code: '57P01' })
    expect(classifyReplicaReadFailure(Object.assign(new Error('DriverException'), { previous: cause }))).toBe('connection')
  })
})
