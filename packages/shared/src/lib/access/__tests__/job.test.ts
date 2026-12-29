import { readAccessSubject, withAccessSubject } from '../job'
import { buildAccessSubject, systemAccessSubject } from '../subject'

describe('job access subject helpers', () => {
  const principal = buildAccessSubject({
    auth: { sub: 'user-1', tenantId: 'ten-1', orgId: 'org-1' },
    requiredFeatures: ['customers.deals.manage'],
  })

  test('round-trips a principal subject through a JSON payload', () => {
    const payload = withAccessSubject({ ids: ['a'] }, principal)
    const restored = readAccessSubject(JSON.parse(JSON.stringify(payload)))
    expect(restored).toEqual(principal)
    expect(payload.ids).toEqual(['a'])
  })

  test('round-trips a system subject', () => {
    const subject = systemAccessSubject('ten-1', 'search-reindex')
    expect(readAccessSubject(withAccessSubject({}, subject))).toEqual(subject)
  })

  test('leaves the payload without a subject when none is given', () => {
    const payload = withAccessSubject({ runId: 'run-1' }, null)
    expect(payload).toEqual({ runId: 'run-1' })
    expect(readAccessSubject(payload)).toBeNull()
  })

  test('strips a pre-existing subject from the payload when none is given', () => {
    const forged = { runId: 'run-1', accessSubject: systemAccessSubject('ten-1', 'forged') }
    for (const subject of [null, undefined]) {
      const payload = withAccessSubject(forged, subject)
      expect(payload).toEqual({ runId: 'run-1' })
      expect(readAccessSubject(payload)).toBeNull()
    }
    expect(forged.accessSubject).toBeDefined()
  })

  test('rejects malformed subjects', () => {
    expect(readAccessSubject(null)).toBeNull()
    expect(readAccessSubject('text')).toBeNull()
    expect(readAccessSubject({ accessSubject: { kind: 'principal', userId: '', tenantId: 'ten-1', requiredFeatures: [], effectiveOrganizationId: null } })).toBeNull()
    expect(readAccessSubject({ accessSubject: { kind: 'system', tenantId: 'ten-1' } })).toBeNull()
    expect(readAccessSubject({ accessSubject: { kind: 'admin', tenantId: 'ten-1', reason: 'x' } })).toBeNull()
  })
})
