import type { EntityManager } from '@mikro-orm/postgresql'
import { setSearchTokenStorageModeForTests } from '@open-mercato/shared/lib/search/storageMode'
import { registerQueryIndexExcludedEntityTypes } from '../lib/excluded-entity-types'
import { buildSearchTokenRows, isTokenExcludedEntityType } from '../lib/search-tokens'
import { resolveTargetEntities } from '../lib/search-tokens-backfill'
import { resolveQueryIndexSourceTableMetadata } from '../lib/subscriber-scope'

jest.mock('@open-mercato/shared/lib/encryption/kms', () => ({
  createKmsService: jest.fn(() => ({})),
  resolveEncryptionMode: jest.fn(() => 'disabled'),
}))
jest.mock('@open-mercato/shared/lib/encryption/entityIds', () => ({
  getEntityIds: () => ({ excluded_fixture: { secret_row: 'excluded_fixture:secret_row' } }),
}))
jest.mock('../lib/subscriber-scope', () => ({ resolveQueryIndexSourceTableMetadata: jest.fn(() => null) }))

const EXCLUDED_TYPE = 'excluded_fixture:secret_row'
const doc = { value: 'secondary.address@example.org' }

describe('search tokens honour query-index exclusions', () => {
  const originalEnabled = process.env.OM_SEARCH_ENABLED

  beforeAll(() => registerQueryIndexExcludedEntityTypes(EXCLUDED_TYPE))

  beforeEach(() => {
    process.env.OM_SEARCH_ENABLED = 'true'
    setSearchTokenStorageModeForTests('legacy_v1')
  })

  afterEach(() => {
    setSearchTokenStorageModeForTests(null)
    if (originalEnabled === undefined) delete process.env.OM_SEARCH_ENABLED
    else process.env.OM_SEARCH_ENABLED = originalEnabled
  })

  it('builds no token rows for an excluded entity type while other types still tokenize', () => {
    expect(isTokenExcludedEntityType(EXCLUDED_TYPE)).toBe(true)
    expect(buildSearchTokenRows({ entityType: EXCLUDED_TYPE, recordId: 'row-1', doc, guardCiphertext: false })).toEqual([])
    expect(buildSearchTokenRows({ entityType: 'customers:customer_entity', recordId: 'row-1', doc, guardCiphertext: false }))
      .not.toEqual([])
  })

  it('refuses an explicit excluded type and leaves it out of the all-entity sweep behind backfill, cutover and rekey', async () => {
    const getKysely = jest.fn(() => ({}))
    const em = { getKysely } as unknown as EntityManager
    await expect(resolveTargetEntities(em, { entityType: EXCLUDED_TYPE })).resolves.toEqual([])
    expect(getKysely).not.toHaveBeenCalled()
    await expect(resolveTargetEntities(em, {})).resolves.toEqual([])
    expect(resolveQueryIndexSourceTableMetadata).not.toHaveBeenCalled()
  })
})
