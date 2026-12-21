import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import dimensionsDataExit from '../data-exit'
import dimensionsPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const ROW_ID = '33333333-3333-4333-8333-333333333333'
const LINE_ID = '44444444-4444-4444-8444-444444444444'
const DIM_ID = '55555555-5555-4555-8555-555555555555'

describe('journal_entry_line_dimensions data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract and preserves privacy registration', () => {
    const validated = validateDataExitDeclaration('journal_entry_line_dimensions', dimensionsDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'journal_entry_line_dimensions', declaration: dimensionsDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(dimensionsPrivacy.dataClasses).toEqual([])
    expect(Object.keys(dimensionsPrivacy.exemptTables ?? {})).toEqual(['journal_entry_line_dimensions'])
  })

  it('projects journal_entry_line_dimension rows while omitting tenant_id', () => {
    const policy = dimensionsDataExit.gdprReturn!.entities!['journal_entry_line_dimensions:journal_entry_line_dimension']
    const result = projectGdprReturnRecord(
      {
        id: ROW_ID,
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        journal_entry_line_id: LINE_ID,
        dimension_type: 'CostCenter',
        dimension_id: DIM_ID,
        writer: 'posting_rules',
        created_at: '2026-12-01T00:00:00.000Z',
        extra_unreviewed: 'omit-me',
      },
      policy,
    )
    expect(result.projected).toEqual({
      id: ROW_ID,
      organization_id: ORG_ID,
      journal_entry_line_id: LINE_ID,
      dimension_type: 'CostCenter',
      dimension_id: DIM_ID,
      writer: 'posting_rules',
      created_at: '2026-12-01T00:00:00.000Z',
    })
  })
})
