import { detectCustomersPersonMapping } from '../column-detector'

describe('sync_excel column detector', () => {
  it('suggests customers.person mappings with dedupe semantics for known Zoho lead headers', () => {
    const mapping = detectCustomersPersonMapping([
      'Record Id',
      'First Name',
      'Last Name',
      'Email',
      'Lead Status',
      'Offer sent',
    ])

    expect(mapping.matchStrategy).toBe('externalId')
    expect(mapping.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({
        externalField: 'Record Id',
        externalColumnIndex: 0,
        localField: 'person.externalId',
        mappingKind: 'external_id',
        dedupeRole: 'primary',
      }),
      expect.objectContaining({
        externalField: 'Email',
        externalColumnIndex: 3,
        localField: 'person.primaryEmail',
        mappingKind: 'core',
        dedupeRole: 'secondary',
      }),
      expect.objectContaining({
        externalField: 'Lead Status',
        externalColumnIndex: 4,
        localField: 'person.status',
        mappingKind: 'core',
      }),
    ]))
    expect(mapping.unmappedColumns).toEqual(['Offer sent'])
    expect(mapping.unmappedColumnIndices).toEqual([5])
  })

  it('assigns distinct column positions and leaves duplicate target headers unmapped', () => {
    const mapping = detectCustomersPersonMapping(['Id', 'Email', 'Email'])

    expect(mapping.fields).toEqual([
      expect.objectContaining({
        externalField: 'Email',
        externalColumnIndex: 1,
        localField: 'person.primaryEmail',
      }),
    ])
    expect(mapping.unmappedColumns).toEqual(['Id', 'Email'])
    expect(mapping.unmappedColumnIndices).toEqual([0, 2])
  })
})
