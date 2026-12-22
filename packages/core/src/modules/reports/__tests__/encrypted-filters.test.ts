import type { Dataset, FilterExpr } from '@open-mercato/shared/modules/reports/dsl'
import { resolveSearchConfig } from '@open-mercato/shared/lib/search/config'
import { assertEncryptedFiltersSupported, textMatchHasTokens } from '../lib/encrypted-filters'
import { FieldNotAggregatableError } from '../lib/sql/errors'
import { classifyRunError } from '../lib/run-errors'

const dataset = {
  entityType: 'customers:customer_entity',
  fields: [
    { key: 'id', labelKey: 'x', kind: 'id' },
    { key: 'kind', labelKey: 'x', kind: 'enum' },
    { key: 'primary_email', labelKey: 'x', kind: 'text', encrypted: true },
  ],
} as unknown as Pick<Dataset, 'fields' | 'entityType'>

const search = { ...resolveSearchConfig(), enabled: true }

async function check(filters: FilterExpr[]): Promise<unknown> {
  try {
    await assertEncryptedFiltersSupported({ dataset, tenantId: 't1', filters, searchConfig: search })
    return null
  } catch (err) {
    return err
  }
}

describe('QueryEngine flat lists refuse what they cannot apply on encrypted fields', () => {
  test('equality and ranges on an encrypted field answer 400 field_not_aggregatable (like the SQL engine)', async () => {
    for (const op of ['eq', 'ne', 'in', 'nin', 'gt'] as const) {
      const value = op === 'in' || op === 'nin' ? ['a@b.c'] : 'a@b.c'
      const err = await check([{ kind: 'literal', field: 'primary_email', op, value }])
      expect(err).toBeInstanceOf(FieldNotAggregatableError)
      expect(classifyRunError(err)?.error.code).toBe('field_not_aggregatable')
    }
  })

  test('SEC-06: a text match whose term yields no search token is refused, not dropped', async () => {
    expect(textMatchHasTokens('@', search)).toBe(false)
    const err = await check([{ kind: 'literal', field: 'primary_email', op: 'contains', value: '@' }])
    expect(err).toBeInstanceOf(FieldNotAggregatableError)
    expect(await check([{ kind: 'literal', field: 'primary_email', op: 'contains', value: 'copperleaf' }])).toBeNull()
  })

  test('null checks, plaintext fields and nested groups behave', async () => {
    expect(await check([{ kind: 'literal', field: 'primary_email', op: 'eq', value: null }])).toBeNull()
    expect(await check([{ kind: 'literal', field: 'primary_email', op: 'is_not_null' }])).toBeNull()
    expect(await check([{ kind: 'literal', field: 'kind', op: 'eq', value: 'person' }])).toBeNull()
    const nested = await check([{ kind: 'group', op: 'and', children: [{ kind: 'literal', field: 'primary_email', op: 'eq', value: 'x' }] }])
    expect(nested).toBeInstanceOf(FieldNotAggregatableError)
  })

  test('search switched off refuses every encrypted text match', async () => {
    const err = await assertEncryptedFiltersSupported({
      dataset,
      tenantId: 't1',
      filters: [{ kind: 'literal', field: 'primary_email', op: 'contains', value: 'copperleaf' }],
      searchConfig: { ...search, enabled: false },
    }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(FieldNotAggregatableError)
  })
})
