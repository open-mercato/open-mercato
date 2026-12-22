import { testLinearRegex } from '@open-mercato/shared/lib/regex/linear'

/**
 * Strict allowlist of JSON Schema keywords accepted on Open Mercato form
 * schemas (root, field nodes, and nested `items` / `properties` /
 * `additionalProperties` sub-schemas).
 *
 * Keywords outside this set (notably `patternProperties`, `propertyNames`,
 * `$ref`, `$defs`, `definitions`, `allOf`, `anyOf`, `oneOf`, `not`, `if`,
 * `then`, `else`, `dependentSchemas`, `dependencies`) are rejected so an
 * authored schema cannot pass unbounded backtracking regular expressions or
 * arbitrary JSON Schema combinators to Ajv.
 *
 * Open Mercato `x-om-*` extension keywords are permitted on schema nodes and
 * validated separately by `OM_ROOT_VALIDATORS` / `OM_FIELD_VALIDATORS`, then
 * stripped before Ajv compilation.
 */
export const ALLOWED_FORM_JSON_SCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'nullable',
  'minLength',
  'maxLength',
  'pattern',
  'format',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minItems',
  'maxItems',
  'uniqueItems',
  'minProperties',
  'maxProperties',
  'title',
  'description',
  'default',
  'examples',
  'readOnly',
  'writeOnly',
  '$comment',
])

/**
 * Subset of `ALLOWED_FORM_JSON_SCHEMA_KEYWORDS` forwarded to Ajv.
 *
 * `pattern` is intentionally excluded here because the forms runtime evaluates
 * `pattern` / `x-om-pattern` through the linear-time RE2 engine in
 * `field-validation-service.ts`, never through Ajv's native RegExp engine.
 */
export const ALLOWED_AJV_SCHEMA_KEYWORDS: ReadonlySet<string> = new Set(
  Array.from(ALLOWED_FORM_JSON_SCHEMA_KEYWORDS).filter((keyword) => keyword !== 'pattern'),
)

const MAX_FORM_SCHEMA_DEPTH = 16

export type DisallowedFormSchemaKeywordViolation = {
  keyword: string
  path: string[]
  message: string
}

export type InvalidFormSchemaPatternViolation = {
  path: string[]
  message: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isAllowedSchemaKeyword(keyword: string): boolean {
  return keyword.startsWith('x-om-') || ALLOWED_FORM_JSON_SCHEMA_KEYWORDS.has(keyword)
}

function walkDisallowedKeywords(
  node: Record<string, unknown>,
  path: string[],
  depth: number,
): DisallowedFormSchemaKeywordViolation | null {
  if (depth > MAX_FORM_SCHEMA_DEPTH) {
    return {
      keyword: '$depth',
      path,
      message: `Form schema exceeds maximum nesting depth (${MAX_FORM_SCHEMA_DEPTH}).`,
    }
  }

  for (const key of Object.keys(node)) {
    if (!isAllowedSchemaKeyword(key)) {
      const violationPath = [...path, key]
      return {
        keyword: key,
        path: violationPath,
        message: `Unsupported JSON Schema keyword "${key}" at "${violationPath.join('.')}".`,
      }
    }
  }

  const properties = node.properties
  if (isPlainObject(properties)) {
    for (const [fieldKey, child] of Object.entries(properties)) {
      if (!isPlainObject(child)) continue
      const violation = walkDisallowedKeywords(child, [...path, 'properties', fieldKey], depth + 1)
      if (violation) return violation
    }
  }

  const items = node.items
  if (isPlainObject(items)) {
    const violation = walkDisallowedKeywords(items, [...path, 'items'], depth + 1)
    if (violation) return violation
  } else if (Array.isArray(items)) {
    for (let index = 0; index < items.length; index += 1) {
      const entry = items[index]
      if (!isPlainObject(entry)) continue
      const violation = walkDisallowedKeywords(entry, [...path, 'items', String(index)], depth + 1)
      if (violation) return violation
    }
  }

  const additionalProperties = node.additionalProperties
  if (additionalProperties !== undefined && typeof additionalProperties !== 'boolean') {
    if (!isPlainObject(additionalProperties)) {
      const violationPath = [...path, 'additionalProperties']
      return {
        keyword: 'additionalProperties',
        path: violationPath,
        message: `Keyword "additionalProperties" at "${violationPath.join('.')}" must be a boolean or schema object.`,
      }
    }
    const violation = walkDisallowedKeywords(
      additionalProperties,
      [...path, 'additionalProperties'],
      depth + 1,
    )
    if (violation) return violation
  }

  return null
}

/**
 * Walks a form JSON Schema structurally and returns the first disallowed
 * keyword violation, or `null` when every schema node uses only allowlisted
 * JSON Schema keywords and `x-om-*` extensions.
 *
 * Keys inside `properties` maps are treated as field names, never as JSON
 * Schema keywords.
 */
export function findDisallowedFormSchemaKeyword(
  schema: unknown,
): DisallowedFormSchemaKeywordViolation | null {
  if (!isPlainObject(schema)) return null
  return walkDisallowedKeywords(schema, [], 0)
}

function walkInvalidPatterns(
  node: Record<string, unknown>,
  path: string[],
  depth: number,
): InvalidFormSchemaPatternViolation | null {
  if (depth > MAX_FORM_SCHEMA_DEPTH) return null

  if ('pattern' in node) {
    const patternPath = [...path, 'pattern']
    if (typeof node.pattern !== 'string' || !testLinearRegex(node.pattern, '').ok) {
      return {
        path: patternPath,
        message: `Schema node at "${patternPath.join('.')}" has an invalid or unbounded regular expression pattern.`,
      }
    }
  }

  const properties = node.properties
  if (isPlainObject(properties)) {
    for (const [fieldKey, child] of Object.entries(properties)) {
      if (!isPlainObject(child)) continue
      const violation = walkInvalidPatterns(child, [...path, 'properties', fieldKey], depth + 1)
      if (violation) return violation
    }
  }

  const items = node.items
  if (isPlainObject(items)) {
    const violation = walkInvalidPatterns(items, [...path, 'items'], depth + 1)
    if (violation) return violation
  } else if (Array.isArray(items)) {
    for (let index = 0; index < items.length; index += 1) {
      const entry = items[index]
      if (!isPlainObject(entry)) continue
      const violation = walkInvalidPatterns(entry, [...path, 'items', String(index)], depth + 1)
      if (violation) return violation
    }
  }

  const additionalProperties = node.additionalProperties
  if (isPlainObject(additionalProperties)) {
    const violation = walkInvalidPatterns(
      additionalProperties,
      [...path, 'additionalProperties'],
      depth + 1,
    )
    if (violation) return violation
  }

  return null
}

/**
 * Walks a form JSON Schema structurally and validates every `pattern` keyword
 * (top-level or nested) against the linear-time RE2 engine.
 */
export function findInvalidFormSchemaPattern(
  schema: unknown,
): InvalidFormSchemaPatternViolation | null {
  if (!isPlainObject(schema)) return null
  return walkInvalidPatterns(schema, [], 0)
}

function cloneJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  return JSON.parse(JSON.stringify(value)) as unknown
}

function sanitizeSchemaNodeForAjv(
  node: Record<string, unknown>,
  depth: number,
): Record<string, unknown> {
  if (depth > MAX_FORM_SCHEMA_DEPTH) return {}
  const sanitized: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(node)) {
    if (!ALLOWED_AJV_SCHEMA_KEYWORDS.has(key)) continue
    if (value === undefined) continue

    if (key === 'properties' && isPlainObject(value)) {
      const nextProperties: Record<string, unknown> = {}
      for (const [fieldKey, child] of Object.entries(value)) {
        if (fieldKey === '__proto__' || fieldKey === 'constructor' || fieldKey === 'prototype') {
          continue
        }
        Object.defineProperty(nextProperties, fieldKey, {
          value: isPlainObject(child)
            ? sanitizeSchemaNodeForAjv(child, depth + 1)
            : cloneJsonValue(child),
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
      sanitized.properties = nextProperties
      continue
    }

    if (key === 'items') {
      if (isPlainObject(value)) {
        sanitized.items = sanitizeSchemaNodeForAjv(value, depth + 1)
      } else if (Array.isArray(value)) {
        sanitized.items = value.map((entry) =>
          isPlainObject(entry) ? sanitizeSchemaNodeForAjv(entry, depth + 1) : cloneJsonValue(entry),
        )
      } else if (typeof value === 'boolean') {
        sanitized.items = value
      }
      continue
    }

    if (key === 'additionalProperties') {
      if (typeof value === 'boolean') {
        sanitized.additionalProperties = value
      } else if (isPlainObject(value)) {
        sanitized.additionalProperties = sanitizeSchemaNodeForAjv(value, depth + 1)
      }
      continue
    }

    sanitized[key] = cloneJsonValue(value)
  }

  return sanitized
}

/**
 * Produces a deep-cloned JSON Schema containing only safe, allowlisted Ajv
 * keywords (`ALLOWED_AJV_SCHEMA_KEYWORDS`). Strips `x-om-*`, `pattern`,
 * `patternProperties`, and any other disallowed keyword while preserving field
 * names inside `properties` maps verbatim.
 */
export function sanitizeFormSchemaForAjv(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  return sanitizeSchemaNodeForAjv(schema, 0)
}
