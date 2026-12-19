import {
  resolveSyncExcelMapping,
  assertResolvedSyncExcelMapping,
  hasDuplicateCsvHeaders,
  findDuplicateHeaderLabels,
  SyncExcelMappingError,
} from '../source-mapping'

describe('sync_excel source-mapping', () => {
  it('resolves unique legacy name-based mappings by column position', () => {
    const resolved = resolveSyncExcelMapping(['Record Id', 'First Name', 'Email'], {
      fields: [
        { externalField: 'Record Id', localField: 'person.externalId', mappingKind: 'external_id' },
        { externalField: 'Email', localField: 'person.primaryEmail', mappingKind: 'core' },
        { externalField: 'Absent Column', localField: 'person.description', mappingKind: 'core' },
      ],
    })

    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return
    expect(resolved.fields.map((entry) => [entry.field.localField, entry.columnIndex])).toEqual([
      ['person.externalId', 0],
      ['person.primaryEmail', 2],
      ['person.description', null],
    ])
  })

  it('rejects ambiguous legacy mappings with conflicting 1-based positions', () => {
    const resolved = resolveSyncExcelMapping(['Id', 'Email', 'Email'], {
      fields: [{ externalField: 'Email', localField: 'person.primaryEmail', mappingKind: 'core' }],
    })

    expect(resolved.ok).toBe(false)
    if (resolved.ok) return
    expect(resolved.error).toContain('Ambiguous column mapping for "Email" (columns 2, 3)')
    expect(resolved.conflicts).toEqual([
      {
        externalField: 'Email',
        localField: 'person.primaryEmail',
        columnIndices: [1, 2],
        positions: [2, 3],
        reason: 'ambiguous_header',
      },
    ])
  })

  it('detects collisions after trimming and blank generated labels in both directions', () => {
    expect(hasDuplicateCsvHeaders(['Id', ' Email ', 'Email'])).toBe(true)
    expect(Array.from(findDuplicateHeaderLabels(['Id', ' Email ', 'Email']))).toEqual(['Email'])

    const blankFirst = resolveSyncExcelMapping(['Id', '', 'Column 2'], {
      fields: [{ externalField: 'Column 2', localField: 'person.description', mappingKind: 'core' }],
    })
    expect(blankFirst.ok).toBe(false)
    if (!blankFirst.ok) {
      expect(blankFirst.conflicts[0]).toMatchObject({ columnIndices: [1, 2], positions: [2, 3], reason: 'ambiguous_header' })
    }

    const literalFirst = resolveSyncExcelMapping(['Id', 'Column 3', ''], {
      fields: [{ externalField: 'Column 3', localField: 'person.description', mappingKind: 'core' }],
    })
    expect(literalFirst.ok).toBe(false)
    if (!literalFirst.ok) {
      expect(literalFirst.conflicts[0]).toMatchObject({ columnIndices: [1, 2], positions: [2, 3], reason: 'ambiguous_header' })
    }
  })

  it('resolves explicit positional mappings for duplicate headers and allows skipping either duplicate', () => {
    const firstSelected = assertResolvedSyncExcelMapping(['Id', 'Email', 'Email'], {
      fields: [
        { externalField: 'Email', externalColumnIndex: 1, localField: 'person.primaryEmail', mappingKind: 'core' },
        { externalField: 'Email', externalColumnIndex: 2, localField: 'person.primaryEmail', mappingKind: 'ignore' },
      ],
    })
    expect(firstSelected.fields.map((entry) => [entry.field.mappingKind, entry.columnIndex])).toEqual([
      ['core', 1],
      ['ignore', 2],
    ])

    const secondSelected = assertResolvedSyncExcelMapping(['Id', 'Email', 'Email'], {
      fields: [
        { externalField: 'Email', externalColumnIndex: 1, localField: 'person.primaryEmail', mappingKind: 'ignore' },
        { externalField: 'Email', externalColumnIndex: 2, localField: 'person.primaryEmail', mappingKind: 'core' },
      ],
    })
    expect(secondSelected.fields.map((entry) => [entry.field.mappingKind, entry.columnIndex])).toEqual([
      ['ignore', 1],
      ['core', 2],
    ])
  })

  it('rejects out-of-range, duplicate-index, and header-mismatch positional selections', () => {
    expect(() =>
      assertResolvedSyncExcelMapping(['Id', 'Email'], {
        fields: [{ externalField: 'Email', externalColumnIndex: 5, localField: 'person.primaryEmail' }],
      }),
    ).toThrow(SyncExcelMappingError)

    const duplicateIdx = resolveSyncExcelMapping(['Id', 'Email'], {
      fields: [
        { externalField: 'Email', externalColumnIndex: 1, localField: 'person.primaryEmail' },
        { externalField: 'Email', externalColumnIndex: 1, localField: 'person.description' },
      ],
    })
    expect(duplicateIdx.ok).toBe(false)
    if (!duplicateIdx.ok) {
      expect(duplicateIdx.conflicts[0]?.reason).toBe('duplicate_column_index')
    }

    const mismatch = resolveSyncExcelMapping(['Id', 'Phone', 'Email'], {
      fields: [{ externalField: 'Email', externalColumnIndex: 1, localField: 'person.primaryEmail' }],
    })
    expect(mismatch.ok).toBe(false)
    if (!mismatch.ok) {
      expect(mismatch.conflicts[0]?.reason).toBe('header_mismatch')
      expect(mismatch.error).toContain('header "Phone" instead of "Email"')
    }
  })

  it('rejects duplicate localField targets across distinct column positions and blank legacy names', () => {
    const duplicateTarget = resolveSyncExcelMapping(['Id', 'Email', 'Email'], {
      fields: [
        { externalField: 'Email', externalColumnIndex: 1, localField: 'person.primaryEmail', mappingKind: 'core' },
        { externalField: 'Email', externalColumnIndex: 2, localField: 'person.primaryEmail', mappingKind: 'core' },
      ],
    })
    expect(duplicateTarget.ok).toBe(false)
    if (!duplicateTarget.ok) {
      expect(duplicateTarget.conflicts[0]).toMatchObject({
        localField: 'person.primaryEmail',
        columnIndices: [1, 2],
        positions: [2, 3],
        reason: 'duplicate_target_field',
      })
    }

    const blankLegacyWithBlankHeader = resolveSyncExcelMapping(['Id', '', 'Notes'], {
      fields: [{ externalField: '   ', localField: 'person.description', mappingKind: 'core' }],
    })
    expect(blankLegacyWithBlankHeader.ok).toBe(false)
    if (!blankLegacyWithBlankHeader.ok) {
      expect(blankLegacyWithBlankHeader.conflicts[0]).toMatchObject({
        columnIndices: [1],
        positions: [2],
        reason: 'ambiguous_header',
      })
    }

    const blankLegacyWithoutBlankHeader = resolveSyncExcelMapping(['Id', 'Email'], {
      fields: [{ externalField: '   ', localField: 'person.description', mappingKind: 'core' }],
    })
    expect(blankLegacyWithoutBlankHeader.ok).toBe(false)
    if (!blankLegacyWithoutBlankHeader.ok) {
      expect(blankLegacyWithoutBlankHeader.error).toContain('requires an explicit column position')
    }
  })
})
