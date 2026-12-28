import { describe, expect, it } from '@jest/globals'
import {
  IMMUTABLE_UNACCENT_FUNCTION,
  buildAccentInsensitiveContainsPatternSql,
  buildAccentInsensitivePatternSql,
  buildAccentInsensitiveSearchExpression,
  buildImmutableUnaccentFunctionSql,
} from '../accentInsensitiveSearch'

describe('accent-insensitive search SQL', () => {
  it('builds a NULL-safe, space-separated concatenation wrapped in the immutable unaccent function', () => {
    expect(buildAccentInsensitiveSearchExpression(['title', 'sku'])).toBe(
      `${IMMUTABLE_UNACCENT_FUNCTION}(coalesce("title", '') || ' ' || coalesce("sku", ''))`,
    )
  })

  it('wraps a single column without a separator', () => {
    expect(buildAccentInsensitiveSearchExpression(['title'])).toBe(
      `${IMMUTABLE_UNACCENT_FUNCTION}(coalesce("title", ''))`,
    )
  })

  it('rejects an empty column list rather than emitting an unparsable call', () => {
    expect(() => buildAccentInsensitiveSearchExpression([])).toThrow()
  })

  it('qualifies every column when a valid tableAlias is provided', () => {
    expect(buildAccentInsensitiveSearchExpression(['title', 'sku'], 'b')).toBe(
      `${IMMUTABLE_UNACCENT_FUNCTION}(coalesce("b"."title", '') || ' ' || coalesce("b"."sku", ''))`,
    )
    expect(buildAccentInsensitiveSearchExpression(['title'], 'catalog_products')).toBe(
      `${IMMUTABLE_UNACCENT_FUNCTION}(coalesce("catalog_products"."title", ''))`,
    )
  })

  it.each(['', '1bad', 'b; drop table users', 'b"x', 'public.b', 'b space'])(
    'rejects invalid tableAlias %j with TypeError',
    (badAlias) => {
      expect(() => buildAccentInsensitiveSearchExpression(['title'], badAlias)).toThrow(TypeError)
    },
  )

  it.each(['', '1col', 'title; drop table users', 'title"x', 'b.title'])(
    'rejects invalid column name %j with TypeError',
    (badColumn) => {
      expect(() => buildAccentInsensitiveSearchExpression([badColumn])).toThrow(TypeError)
    },
  )

  it('unaccents the bound pattern with the same function, so both sides of the comparison match', () => {
    expect(buildAccentInsensitivePatternSql()).toBe(`${IMMUTABLE_UNACCENT_FUNCTION}(?)`)
  })

  // unaccent folds fullwidth ％ ＿ ＼ into ASCII LIKE metacharacters, so the raw
  // term must be folded first and escaped afterwards (#6465).
  it('escapes LIKE metacharacters after unaccent folds the raw term, backslash first', () => {
    const sql = buildAccentInsensitiveContainsPatternSql()
    expect(sql).toBe(
      `'%' || replace(replace(replace(${IMMUTABLE_UNACCENT_FUNCTION}(?), chr(92), chr(92) || chr(92)), '%', chr(92) || '%'), '_', chr(92) || '_') || '%'`,
    )
    expect(sql.split('?')).toHaveLength(2)
    expect(sql).not.toContain('\\')
  })

  // The wrapper may only be declared IMMUTABLE because the dictionary is pinned:
  // the single-argument unaccent() resolves it through search_path and is STABLE,
  // which PostgreSQL refuses inside an index expression.
  it('pins the text-search dictionary instead of relying on search_path', () => {
    const sql = buildImmutableUnaccentFunctionSql()
    expect(sql).toContain(`create or replace function ${IMMUTABLE_UNACCENT_FUNCTION}(text)`)
    expect(sql).toContain(`public.unaccent('public.unaccent'::regdictionary, $1)`)
    expect(sql).toContain('immutable')
  })
})
