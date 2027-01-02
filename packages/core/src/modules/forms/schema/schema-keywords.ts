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
 * arbitrary JSON Schema combinators to Ajv. `pattern` and `uniqueItems` stay
 * allowed because `compileAjv` replaces Ajv's built-in V8 `RegExp` `pattern`
 * and O(n^2) `uniqueItems` implementations with linear-time validators.
 *
 * Open Mercato `x-om-*` extension keywords are permitted on schema nodes and
 * validated separately by `OM_ROOT_VALIDATORS` / `OM_FIELD_VALIDATORS`, then
 * stripped before Ajv compilation.
 */
export const ALLOWED_FORM_JSON_SCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  '$schema',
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
 * Proven linear-time `ajv-formats` format names accepted when a schema declares
 * a JSON Schema `format` keyword. Backtracking or regex-compiling formats such
 * as `url`, `uri`, `uri-reference`, `uri-template`, `regex`, `ipv6`, `byte`,
 * `hostname`, and `email` are excluded (forms validate email/phone/website
 * through `x-om-type` and RE2 in `field-validation-service.ts`).
 */
export const ALLOWED_FORM_JSON_SCHEMA_FORMATS = [
  'date',
  'time',
  'date-time',
  'iso-time',
  'iso-date-time',
  'uuid',
  'ipv4',
] as const

const ALLOWED_FORM_JSON_SCHEMA_FORMAT_SET: ReadonlySet<string> = new Set(
  ALLOWED_FORM_JSON_SCHEMA_FORMATS,
)

/**
 * Subset of `ALLOWED_FORM_JSON_SCHEMA_KEYWORDS` forwarded to Ajv.
 *
 * `$schema` is metadata-only and omitted. `pattern` is retained because
 * `compileAjv` replaces Ajv's built-in V8 `RegExp` `pattern` keyword with a
 * linear-time RE2 implementation (`testLinearRegex`), and `uniqueItems` is
 * retained because `compileAjv` replaces Ajv's O(n^2) pairwise check with a
 * linear-time canonical-serialization validator.
 */
export const ALLOWED_AJV_SCHEMA_KEYWORDS: ReadonlySet<string> = new Set(
  Array.from(ALLOWED_FORM_JSON_SCHEMA_KEYWORDS).filter((keyword) => keyword !== '$schema'),
)

const RESERVED_PROPERTY_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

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

  if (node.format !== undefined) {
    if (typeof node.format !== 'string' || !ALLOWED_FORM_JSON_SCHEMA_FORMAT_SET.has(node.format)) {
      const violationPath = [...path, 'format']
      return {
        keyword: 'format',
        path: violationPath,
        message: `Unsupported JSON Schema format "${String(node.format)}" at "${violationPath.join('.')}".`,
      }
    }
  }

  if (node.uniqueItems !== undefined && typeof node.uniqueItems !== 'boolean') {
    const violationPath = [...path, 'uniqueItems']
    return {
      keyword: 'uniqueItems',
      path: violationPath,
      message: `Keyword "uniqueItems" at "${violationPath.join('.')}" must be a boolean.`,
    }
  }

  const properties = node.properties
  if (properties !== undefined) {
    if (!isPlainObject(properties)) {
      const violationPath = [...path, 'properties']
      return {
        keyword: 'properties',
        path: violationPath,
        message: `Keyword "properties" at "${violationPath.join('.')}" must be an object map.`,
      }
    }
    for (const [fieldKey, child] of Object.entries(properties)) {
      if (RESERVED_PROPERTY_KEYS.has(fieldKey)) {
        const violationPath = [...path, 'properties', fieldKey]
        return {
          keyword: fieldKey,
          path: violationPath,
          message: `Reserved property key "${fieldKey}" is not allowed at "${violationPath.join('.')}".`,
        }
      }
      if (!isPlainObject(child)) {
        const violationPath = [...path, 'properties', fieldKey]
        return {
          keyword: 'properties',
          path: violationPath,
          message: `Property schema at "${violationPath.join('.')}" must be an object.`,
        }
      }
      const violation = walkDisallowedKeywords(child, [...path, 'properties', fieldKey], depth + 1)
      if (violation) return violation
    }
  }

  const items = node.items
  if (items !== undefined && typeof items !== 'boolean') {
    if (isPlainObject(items)) {
      const violation = walkDisallowedKeywords(items, [...path, 'items'], depth + 1)
      if (violation) return violation
    } else if (Array.isArray(items)) {
      for (let index = 0; index < items.length; index += 1) {
        const entry = items[index]
        if (typeof entry === 'boolean') continue
        if (!isPlainObject(entry)) {
          const violationPath = [...path, 'items', String(index)]
          return {
            keyword: 'items',
            path: violationPath,
            message: `Array item schema at "${violationPath.join('.')}" must be a boolean or object.`,
          }
        }
        const violation = walkDisallowedKeywords(entry, [...path, 'items', String(index)], depth + 1)
        if (violation) return violation
      }
    } else {
      const violationPath = [...path, 'items']
      return {
        keyword: 'items',
        path: violationPath,
        message: `Keyword "items" at "${violationPath.join('.')}" must be a boolean, schema object, or array of schema objects.`,
      }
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
 * Keys inside `properties` maps are treated as field names (excluding reserved
 * prototype keys), never as JSON Schema keywords.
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

  if (node.pattern !== undefined) {
    const patternPath = [...path, 'pattern']
    if (typeof node.pattern !== 'string' || !testLinearRegex(node.pattern, '').ok) {
      return {
        path: patternPath,
        message: `Schema node at "${patternPath.join('.')}" has an invalid or unbounded regular expression pattern.`,
      }
    }
  }

  const omPattern = node['x-om-pattern']
  if (omPattern !== undefined) {
    const omPatternPath = [...path, 'x-om-pattern']
    if (typeof omPattern !== 'string' || omPattern.length === 0 || !testLinearRegex(omPattern, '').ok) {
      return {
        path: omPatternPath,
        message: `Schema node at "${omPatternPath.join('.')}" has an invalid or unbounded regular expression pattern.`,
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

  const overridePattern =
    typeof node['x-om-pattern'] === 'string' && node['x-om-pattern'].length > 0
      ? node['x-om-pattern']
      : null

  for (const [key, value] of Object.entries(node)) {
    if (!ALLOWED_AJV_SCHEMA_KEYWORDS.has(key)) continue
    if (value === undefined) continue

    if (key === 'pattern') {
      if (!overridePattern && typeof value === 'string' && value.length > 0) {
        sanitized.pattern = value
      }
      continue
    }

    if (key === 'format') {
      if (typeof value === 'string' && ALLOWED_FORM_JSON_SCHEMA_FORMAT_SET.has(value)) {
        sanitized.format = value
      }
      continue
    }

    if (key === 'uniqueItems') {
      if (typeof value === 'boolean') {
        sanitized.uniqueItems = value
      }
      continue
    }

    if (key === 'properties') {
      if (isPlainObject(value)) {
        const nextProperties: Record<string, unknown> = {}
        for (const [fieldKey, child] of Object.entries(value)) {
          if (RESERVED_PROPERTY_KEYS.has(fieldKey)) continue
          if (!isPlainObject(child)) continue
          Object.defineProperty(nextProperties, fieldKey, {
            value: sanitizeSchemaNodeForAjv(child, depth + 1),
            enumerable: true,
            writable: true,
            configurable: true,
          })
        }
        sanitized.properties = nextProperties
      }
      continue
    }

    if (key === 'items') {
      if (isPlainObject(value)) {
        sanitized.items = sanitizeSchemaNodeForAjv(value, depth + 1)
      } else if (Array.isArray(value)) {
        sanitized.items = value.map((entry) =>
          isPlainObject(entry)
            ? sanitizeSchemaNodeForAjv(entry, depth + 1)
            : typeof entry === 'boolean'
              ? entry
              : {},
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

  if (overridePattern) {
    sanitized.pattern = overridePattern
  }

  return sanitized
}

/**
 * Produces a deep-cloned JSON Schema containing only safe, allowlisted Ajv
 * keywords (`ALLOWED_AJV_SCHEMA_KEYWORDS`) and proven linear-time `format`
 * values. Strips `x-om-*`, `patternProperties`, and any other disallowed
 * keyword while preserving safe field names inside `properties` maps verbatim.
 */
export function sanitizeFormSchemaForAjv(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  return sanitizeSchemaNodeForAjv(schema, 0)
}
