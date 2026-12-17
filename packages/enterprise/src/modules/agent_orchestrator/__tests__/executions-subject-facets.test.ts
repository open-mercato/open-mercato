/** @jest-environment node */
import { readSubjectFacets } from '../lib/processes/subjectFacets'

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn(() => ({ GET: jest.fn() })),
}))

describe('readSubjectFacets', () => {
  it('parses the decrypted JSON text of the encrypted jsonb column', () => {
    expect(readSubjectFacets('{"subjectParty":"Acme Ltd","ownerLabel":"Adjudication Agent"}')).toEqual({
      subjectParty: 'Acme Ltd',
      ownerLabel: 'Adjudication Agent',
    })
  })

  it('passes a plaintext (legacy or ORM-parsed) object through', () => {
    expect(readSubjectFacets({ subjectParty: 'Legacy Co' })).toEqual({ subjectParty: 'Legacy Co' })
  })

  it.each([[null], [undefined], ['not json'], ['["a"]'], [['a']], [42]])('returns null for %p', (value) => {
    expect(readSubjectFacets(value)).toBeNull()
  })
})

describe('GET /api/agent_orchestrator/executions list', () => {
  it('returns subject_facets as an object when the query engine hands back decrypted JSON text', async () => {
    const { makeCrudRoute } = await import('@open-mercato/shared/lib/crud/factory')
    await import('../api/executions/route')
    const options = (makeCrudRoute as jest.Mock).mock.calls[0][0] as {
      list: { transformItem: (item: Record<string, unknown>) => Record<string, unknown> }
    }

    const item = options.list.transformItem({ id: 'exec-1', subject_facets: '{"subjectParty":"Acme Ltd"}' })

    expect(item.subject_facets).toEqual({ subjectParty: 'Acme Ltd' })
    expect(options.list.transformItem({ id: 'exec-2', subject_facets: null }).subject_facets).toBeNull()
  })
})
