import { filenameFromDisposition } from '../components/downloadFile'
import {
  evalSetImportFormatFromName,
  peekEvalSetAgentId,
  peekEvalSetFileOnlyFields,
  peekEvalSetMocks,
  readDowngradedAssertionKeys,
  readEvalSetImportResponse,
} from '../components/evalSetImport'

describe('eval-set import/export UI helpers', () => {
  describe('evalSetImportFormatFromName', () => {
    it('maps extensions to the import format and falls back to auto', () => {
      expect(evalSetImportFormatFromName('set.JSON')).toBe('json')
      expect(evalSetImportFormatFromName('set.yaml')).toBe('yaml')
      expect(evalSetImportFormatFromName('set.yml')).toBe('yaml')
      expect(evalSetImportFormatFromName('set.txt')).toBe('auto')
      expect(evalSetImportFormatFromName(undefined)).toBe('auto')
    })
  })

  describe('peekEvalSetAgentId', () => {
    it('reads agentId from JSON and YAML text', () => {
      expect(peekEvalSetAgentId('{"agentId":"content_review.validator","cases":[]}', 'auto')).toBe('content_review.validator')
      expect(peekEvalSetAgentId('format: open-mercato.agent-eval-set\nagentId: sales.quoter\n', 'yaml')).toBe('sales.quoter')
      expect(peekEvalSetAgentId('agentId: sales.quoter\n', 'auto')).toBe('sales.quoter')
    })

    it('returns null for empty, unparseable or agent-less text', () => {
      expect(peekEvalSetAgentId('   ', 'auto')).toBeNull()
      expect(peekEvalSetAgentId('{not json', 'json')).toBeNull()
      expect(peekEvalSetAgentId('- a\n- b\n', 'yaml')).toBeNull()
      expect(peekEvalSetAgentId('{"agentId":42}', 'auto')).toBeNull()
    })

    it('refuses YAML aliases instead of expanding them', () => {
      expect(peekEvalSetAgentId('base: &a x\nagentId: *a\n', 'yaml')).toBeNull()
    })
  })

  describe('peekEvalSetFileOnlyFields', () => {
    it('detects file-only fixtures, and lists mocked tools, in JSON and YAML text', () => {
      const json = JSON.stringify({
        agentId: 'sales.quoter',
        cases: [
          { key: 'case-f', input: {}, fixtures: { tools: 'fixtures/a.tools.json' } },
          { key: 'case-m', input: {}, mocks: { tools: [{ tool: 'x', output: 1 }] } },
          { key: 'case-clean', input: {} },
        ],
      })
      expect(peekEvalSetFileOnlyFields(json, 'json')).toEqual({
        fixtures: ['case-f'],
      })
      expect(peekEvalSetMocks(json, 'json')).toEqual([{ caseKey: 'case-m', tools: ['x'] }])

      const yaml = [
        'agentId: sales.quoter',
        'cases:',
        '  - key: yaml-both',
        '    input: {}',
        '    fixtures:',
        '      model: fixtures/m.model.json',
        '    mocks:',
        '      tools:',
        '        - tool: x',
        '          output: 1',
      ].join('\n')
      expect(peekEvalSetFileOnlyFields(yaml, 'yaml')).toEqual({
        fixtures: ['yaml-both'],
      })
      expect(peekEvalSetMocks(yaml, 'yaml')).toEqual([{ caseKey: 'yaml-both', tools: ['x'] }])
    })

    it('returns empty lists for invalid, empty, or alias-containing text', () => {
      expect(peekEvalSetFileOnlyFields('', 'auto')).toEqual({ fixtures: [] })
      expect(peekEvalSetFileOnlyFields('{bad', 'json')).toEqual({ fixtures: [] })
      expect(peekEvalSetFileOnlyFields('base: &a x\ncases: *a\n', 'yaml')).toEqual({ fixtures: [] })
    })
  })

  describe('readEvalSetImportResponse', () => {
    it('reads the counts of a successful import', () => {
      expect(
        readEvalSetImportResponse(200, {
          agentId: 'a.b',
          created: { cases: 2, assertions: 1 },
          updated: { cases: 1, assertions: 0 },
          unchanged: { cases: 0, assertions: 3 },
        }),
      ).toEqual({
        kind: 'imported',
        agentId: 'a.b',
        created: { cases: 2, assertions: 1 },
        updated: { cases: 1, assertions: 0 },
        unchanged: { cases: 0, assertions: 3 },
      })

      expect(
        readEvalSetImportResponse(200, {
          agentId: 'a.b',
          created: { cases: 1, assertions: 0 },
          updated: { cases: 0, assertions: 0 },
          unchanged: { cases: 0, assertions: 0 },
          omitted: { fixtures: ['case-1'] },
          warnings: [{ code: 'fixtures_omitted', caseKeys: ['case-1'], message: 'fixtures omitted' }],
        }),
      ).toEqual({
        kind: 'imported',
        agentId: 'a.b',
        created: { cases: 1, assertions: 0 },
        updated: { cases: 0, assertions: 0 },
        unchanged: { cases: 0, assertions: 0 },
        omitted: { fixtures: ['case-1'] },
        warnings: [{ code: 'fixtures_omitted', caseKeys: ['case-1'], message: 'fixtures omitted' }],
      })
    })

    it('keeps the field-level issues of a 422', () => {
      expect(
        readEvalSetImportResponse(422, {
          error: 'eval_set_file_invalid',
          issues: [{ code: 'unknown_scorer', path: 'assertions.0.scorerKey', message: 'unknown scorer' }, 'junk'],
        }),
      ).toEqual({
        kind: 'invalid',
        issues: [{ code: 'unknown_scorer', path: 'assertions.0.scorerKey', message: 'unknown scorer' }],
      })
      expect(readEvalSetImportResponse(422, null)).toEqual({ kind: 'invalid', issues: [] })
    })

    it('maps 413, 403 and other failures', () => {
      expect(readEvalSetImportResponse(413, { error: 'eval_set_too_large' })).toEqual({ kind: 'tooLarge' })
      expect(readEvalSetImportResponse(403, { error: 'Forbidden' })).toEqual({ kind: 'forbidden' })
      expect(readEvalSetImportResponse(403, { code: 'run_content_forbidden' })).toEqual({ kind: 'contentForbidden' })
      expect(readEvalSetImportResponse(409, { code: 'eval_set_cases_conflict', caseKeys: ['case-1'] }))
        .toEqual({ kind: 'conflict', caseKeys: ['case-1'] })
      expect(readEvalSetImportResponse(500, null)).toEqual({ kind: 'error' })
      expect(readEvalSetImportResponse(200, null)).toEqual({ kind: 'error' })
    })
  })

  describe('readDowngradedAssertionKeys', () => {
    it('decodes the URI-encoded, comma-separated header', () => {
      expect(readDowngradedAssertionKeys('tone,judge%2Cwith%20comma')).toEqual(['tone', 'judge,with comma'])
      expect(readDowngradedAssertionKeys(null)).toEqual([])
      expect(readDowngradedAssertionKeys('')).toEqual([])
      expect(readDowngradedAssertionKeys('%E0%A4%A')).toEqual(['%E0%A4%A'])
    })
  })

  describe('filenameFromDisposition', () => {
    it('reads the attachment filename or falls back', () => {
      expect(filenameFromDisposition('attachment; filename="eval-set-a-current.yaml"', 'x.yaml')).toBe('eval-set-a-current.yaml')
      expect(filenameFromDisposition(null, 'x.yaml')).toBe('x.yaml')
      expect(filenameFromDisposition('inline', 'x.yaml')).toBe('x.yaml')
    })
  })
})
