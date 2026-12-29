/**
 * SQL text for accent-insensitive `ILIKE` matching in PostgreSQL.
 *
 * A query predicate and the expression index backing it must be spelled
 * identically or the planner silently ignores the index, so both sides build
 * their SQL from the helpers here instead of repeating the literal. These are
 * pure string builders — they assume nothing about which migration installed
 * the function, only that both sides agree on its name.
 *
 * The function itself is created by a migration (currently
 * `packages/core/src/modules/catalog/migrations/`); promote that migration to a
 * platform-level one when a second module needs the same matching.
 */

/**
 * Schema-qualified name of the IMMUTABLE `unaccent()` wrapper the expressions
 * below call.
 *
 * PostgreSQL's built-in `unaccent()` is STABLE, because the single-argument form
 * resolves its text-search dictionary through `search_path`, and a STABLE
 * function cannot appear in an index expression. The wrapper pins the dictionary
 * with `'public.unaccent'::regdictionary` so it is genuinely immutable rather
 * than merely declared so — but the wrapper's own *call site* is still resolved
 * through `search_path` unless it is schema-qualified too, so both the index
 * expression and the runtime query predicate reference `public.` explicitly
 * rather than relying on the caller's `search_path` containing it.
 */
export const IMMUTABLE_UNACCENT_FUNCTION = 'public.om_immutable_unaccent'

/** DDL creating the wrapper. Kept here so the migration and the query agree. */
export const buildImmutableUnaccentFunctionSql = (): string =>
  `create or replace function ${IMMUTABLE_UNACCENT_FUNCTION}(text)
returns text as $$
  select public.unaccent('public.unaccent'::regdictionary, $1)
$$ language sql immutable parallel safe strict;`

const SQL_IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/

/**
 * `unaccent`ed concatenation of `columns`, NULL-safe and space-separated.
 *
 * When `tableAlias` is omitted, column names are quoted without table qualification
 * (matching expression-index DDL). When `tableAlias` is supplied, every column is
 * qualified as `"tableAlias"."column"` so the expression remains unambiguous in
 * joined queries while still matching the base table's expression index in PostgreSQL.
 */
export const buildAccentInsensitiveSearchExpression = (
  columns: readonly string[],
  tableAlias?: string,
): string => {
  if (!columns.length) {
    throw new Error('[internal] buildAccentInsensitiveSearchExpression requires at least one column')
  }
  if (tableAlias !== undefined && !SQL_IDENTIFIER_PATTERN.test(tableAlias)) {
    throw new TypeError(`[internal] buildAccentInsensitiveSearchExpression: invalid SQL table alias "${tableAlias}"`)
  }
  const concatenated = columns
    .map((column) => {
      if (typeof column !== 'string' || !SQL_IDENTIFIER_PATTERN.test(column)) {
        throw new TypeError(`[internal] buildAccentInsensitiveSearchExpression: invalid SQL column name "${String(column)}"`)
      }
      const qualified = tableAlias ? `"${tableAlias}"."${column}"` : `"${column}"`
      return `coalesce(${qualified}, '')`
    })
    .join(` || ' ' || `)
  return `${IMMUTABLE_UNACCENT_FUNCTION}(${concatenated})`
}

/**
 * Right-hand side of the comparison: the bound pattern, unaccented the same way.
 *
 * @deprecated `unaccent` folds look-alikes such as fullwidth `％ ＿ ＼` into the
 * ASCII LIKE metacharacters, so a pattern escaped before this call comes out of
 * it with live wildcards (#6465). Use `buildAccentInsensitiveContainsPatternSql`,
 * which binds the raw term and escapes it after folding.
 */
export const buildAccentInsensitivePatternSql = (): string => `${IMMUTABLE_UNACCENT_FUNCTION}(?)`

const escapeLikeMetacharactersSql = (expression: string): string =>
  `replace(replace(replace(${expression}, chr(92), chr(92) || chr(92)), '%', chr(92) || '%'), '_', chr(92) || '_')`

/**
 * Right-hand side of a "contains" comparison for a RAW (unescaped) search term
 * bound as the single `?`: the term is unaccented first and only then
 * LIKE-escaped, so characters that `unaccent` folds into `%`, `_` or `\` are
 * matched literally. `chr(92)` spells the backslash independently of
 * `standard_conforming_strings`.
 */
export const buildAccentInsensitiveContainsPatternSql = (): string =>
  `'%' || ${escapeLikeMetacharactersSql(`${IMMUTABLE_UNACCENT_FUNCTION}(?)`)} || '%'`
