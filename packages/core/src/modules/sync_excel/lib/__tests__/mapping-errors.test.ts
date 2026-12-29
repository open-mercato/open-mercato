import { createFallbackTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { translateMappingConflicts } from '../mapping-errors'
import type { SyncExcelMappingConflict } from '../source-mapping'
import english from '../../i18n/en.json'
import polish from '../../i18n/pl.json'
import german from '../../i18n/de.json'
import spanish from '../../i18n/es.json'
import korean from '../../i18n/ko.json'

const reasons: SyncExcelMappingConflict['reason'][] = [
  'ambiguous_header', 'duplicate_column_index', 'invalid_column_index', 'header_mismatch', 'duplicate_target_field',
]

describe.each([english, polish, german, spanish, korean])('mapping conflict translations', (dictionary) => {
  it.each(reasons)('translates %s while preserving the original conflict', (reason) => {
    const conflict: SyncExcelMappingConflict = {
      externalField: 'Email', localField: 'person.primaryEmail', columnIndices: [1, 2], positions: [2, 3], reason,
    }
    const original = JSON.stringify(conflict)
    const message = translateMappingConflicts([conflict], createFallbackTranslator(dictionary))
    expect(message).toContain('2, 3')
    expect(message).not.toMatch(/\{|sync_excel\.errors/)
    expect(dictionary[`sync_excel.errors.mapping.${reason}`]).toBeTruthy()
    expect(JSON.stringify(conflict)).toBe(original)
  })

  it('translates missing column positions', () => {
    const message = translateMappingConflicts([{
      externalField: '', localField: 'person.primaryEmail', columnIndices: [], positions: [], reason: 'invalid_column_index',
    }], createFallbackTranslator(dictionary))
    expect(message).toBe(dictionary['sync_excel.errors.mapping.blank_column'])
  })
})
