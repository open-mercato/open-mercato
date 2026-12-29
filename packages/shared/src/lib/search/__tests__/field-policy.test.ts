import {
  classifyFields,
  extractHashOnlyFields,
  extractSearchableFields,
} from '../field-policy'

describe('search field-policy alias normalization (#8136)', () => {
  it('matches camelCase hydrated keys against snake_case fieldPolicy.searchable entries', () => {
    const result = extractSearchableFields(
      {
        displayName: 'Acme Corp',
        jobTitle: 'Director',
        unlistedField: 'should drop',
      },
      {
        fieldPolicy: {
          searchable: ['display_name', 'job_title'],
        },
      },
    )

    expect(result).toEqual({
      displayName: 'Acme Corp',
      jobTitle: 'Director',
    })
  })

  it('matches snake_case keys against camelCase fieldPolicy.searchable entries', () => {
    const result = extractSearchableFields(
      {
        display_name: 'Acme Corp',
        secret_notes: 'drop',
      },
      {
        fieldPolicy: {
          searchable: ['displayName'],
        },
      },
    )

    expect(result).toEqual({
      display_name: 'Acme Corp',
    })
  })

  it('normalizes cf: and cf_ custom-field prefixes without cross-matching bare record keys', () => {
    const result = extractSearchableFields(
      {
        'cf:public_code': 'PUB-1',
        cf_internal_label: 'LBL-2',
        'cf:secretNote': 'hidden-1',
        cf_secret_hash: 'hidden-2',
        public_code: 'core-column-not-whitelisted',
      },
      {
        fieldPolicy: {
          searchable: ['cf_public_code', 'cf:internalLabel', 'cf:secret_note', 'cf:secret_hash'],
          excluded: ['cf_secret_note'],
          hashOnly: ['cf:secretHash'],
        },
      },
    )

    expect(result).toEqual({
      'cf:public_code': 'PUB-1',
      cf_internal_label: 'LBL-2',
    })
  })

  it('matches unprefixed custom-field maps against cf:/cf_ policies when customFieldKeys is true', () => {
    const result = extractSearchableFields(
      {
        publicLabel: 'Visible tag',
        secretNote: 'Do not expose',
        hashedCode: 'Hash only',
        encryptedNote: 'Encrypted value',
      },
      {
        customFieldKeys: true,
        encryptedFields: [{ field: 'cf:encrypted_note' }],
        fieldPolicy: {
          searchable: ['cf:public_label', 'cf:secret_note', 'cf:hashed_code', 'cf:encrypted_note'],
          excluded: ['cf_secret_note'],
          hashOnly: ['cf:hashed_code'],
        },
      },
    )

    expect(result).toEqual({
      publicLabel: 'Visible tag',
    })
  })

  it('enforces encrypted, excluded, and hashOnly precedence across snake_case/camelCase aliases', () => {
    const record = {
      displayName: 'Safe Name',
      primaryEmail: 'private@example.test',
      passwordHash: 'secret-hash',
      ssnNumber: '123-45-6789',
    }
    const config = {
      encryptedFields: [{ field: 'ssn_number' }],
      fieldPolicy: {
        searchable: ['display_name', 'primary_email', 'password_hash', 'ssn_number'],
        hashOnly: ['primary_email'],
        excluded: ['password_hash'],
      },
    }

    expect(extractSearchableFields(record, config)).toEqual({
      displayName: 'Safe Name',
    })
    expect(extractHashOnlyFields(record, config)).toEqual({
      primaryEmail: 'private@example.test',
    })
    expect(classifyFields(record, config)).toEqual({
      searchable: ['displayName'],
      hashOnly: ['primaryEmail'],
      excluded: ['passwordHash', 'ssnNumber'],
    })
  })
})
