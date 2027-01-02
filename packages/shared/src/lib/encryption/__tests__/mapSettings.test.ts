import {
  clearDisallowedHashRules,
  findDisallowedHashRules,
  getDeclaredHashRules,
  isEncryptionSettingsLocked,
  resolveLockedEntityWriteRules,
} from '../mapSettings'

const declaredMaps = [
  { entityId: 'people:person', fields: [{ field: 'email', hashField: 'email_hash' }, { field: 'phone' }] },
  { entityId: 'people:team', fields: [{ field: 'name', hashField: 'name_hash' }] },
]

describe('isEncryptionSettingsLocked', () => {
  it.each(['audit_logs:action_log', 'audit_logs:anything', ' audit_logs:access_log ', 'AuditLogs:ActionLog', 'audit-logs:action_log'])(
    'locks %p',
    (entityId) => expect(isEncryptionSettingsLocked(entityId)).toBe(true),
  )

  it.each(['auth:user', 'my_audit_logs:entry', 'user:audit_logs', 'audit_log:entry', ''])(
    'leaves %p editable',
    (entityId) => expect(isEncryptionSettingsLocked(entityId)).toBe(false),
  )
})

describe('resolveLockedEntityWriteRules', () => {
  it('writes the declared rules and ignores stored additions', () => {
    expect(resolveLockedEntityWriteRules(
      [{ field: 'extra', hashField: 'other' }],
      [{ field: 'payload' }, { field: 'context', hashField: 'context_hash' }],
    )).toEqual([{ field: 'payload', hashField: null }, { field: 'context', hashField: 'context_hash' }])
  })

  it('keeps the stored fields encrypted without hash columns when nothing is declared', () => {
    expect(resolveLockedEntityWriteRules([{ field: 'payload', hashField: 'other' }], undefined))
      .toEqual([{ field: 'payload', hashField: null }])
  })
})

describe('hash rules', () => {
  const allowed = getDeclaredHashRules('people:person', declaredMaps)

  it('collects the declared pairs of one entity', () => {
    expect(allowed).toEqual([{ field: 'email', hashField: 'email_hash' }])
    expect(getDeclaredHashRules('user:custom', declaredMaps)).toEqual([])
  })

  it('accepts a declared pair in either spelling and rules without a hash column', () => {
    expect(findDisallowedHashRules([
      { field: 'email', hashField: 'emailHash' },
      { field: 'phone' },
      { field: 'name', hashField: null },
      { field: 'note', hashField: '  ' },
    ], allowed)).toEqual([])
  })

  it('reports a hash column of another field, another column and another entity', () => {
    const rules = [
      { field: 'phone', hashField: 'email_hash' },
      { field: 'email', hashField: 'id' },
      { field: 'name', hashField: 'name_hash' },
    ]
    expect(findDisallowedHashRules(rules, allowed)).toEqual(rules)
  })

  it('clears only the hash columns that are not allowed', () => {
    expect(clearDisallowedHashRules([
      { field: 'email', hashField: 'email_hash' },
      { field: 'phone', hashField: 'id' },
    ], allowed)).toEqual([{ field: 'email', hashField: 'email_hash' }, { field: 'phone', hashField: null }])
  })
})
