import { collectDataExitDeclarations } from '@open-mercato/shared/modules/data-exit'
import attachments from '../modules/attachments/data-exit'
import queryIndex from '../modules/query_index/data-exit'

describe('core data-exit declarations', () => {
  it('validate against the shared contract', () => {
    const declarations = collectDataExitDeclarations([
      { moduleId: 'query_index', declaration: queryIndex },
      { moduleId: 'attachments', declaration: attachments },
    ])
    expect(declarations.map((entry) => entry.moduleId)).toEqual(['query_index', 'attachments'])
  })

  it('exclude every derived query index table', () => {
    expect(Object.keys(queryIndex.exclude ?? {})).toEqual(
      expect.arrayContaining(['query_index:entity_index_row', 'query_index:entity_index_coverage', 'query_index:search_token']),
    )
  })

  it('keeps attachment records and only drops operational reservations', () => {
    expect(Object.keys(attachments.exclude ?? {})).toEqual(['attachments:attachment_quota_reservation'])
  })
})
