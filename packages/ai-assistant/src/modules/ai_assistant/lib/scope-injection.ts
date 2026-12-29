import type { McpToolContext } from './types'

/**
 * Tenant/org scope for outgoing api.request() calls is derived strictly from the
 * operating context — never from sandbox (AI-authored) code. Any tenant/org scope
 * fields (and aliases) the sandbox placed in query/body (including nested objects
 * and arrays) are stripped first, then re-applied from ctx only when present.
 * When the ctx scope is null the fields stay removed (fail closed), so AI-supplied
 * scope can never survive regardless of whether the context is tenant-bound.
 *
 * Path safety (traversal, percent-encoded separators, embedded query strings/fragments)
 * is handled upstream by normalizeApiRequestPath / isUnsafeApiRequestPath in codemode-tools.
 */

const SCOPE_ALIAS_KEYS = new Set([
  'tenantid',
  'tenant_id',
  'tenantids',
  'tenant_ids',
  'organizationid',
  'organization_id',
  'organizationids',
  'organization_ids',
  'orgid',
  'org_id',
  'orgids',
  'org_ids',
])

// Dropped from any sandbox-supplied payload defensively so "__proto__" (etc.)
// can never ride along to a downstream handler that merges request data unsafely.
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

type ContextScope = Pick<McpToolContext, 'tenantId' | 'organizationId'>

function isDisallowedKey(key: string): boolean {
  return DANGEROUS_KEYS.has(key) || SCOPE_ALIAS_KEYS.has(key.toLowerCase())
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function sanitizeNestedValue(value: unknown, seen: WeakSet<object>): unknown {
  if (Array.isArray(value)) {
    if (seen.has(value)) return []
    seen.add(value)
    try {
      return value.map((entry) => sanitizeNestedValue(entry, seen))
    } finally {
      seen.delete(value)
    }
  }
  if (isPlainRecord(value)) {
    if (seen.has(value)) return {}
    seen.add(value)
    try {
      const cleaned: Record<string, unknown> = {}
      for (const [key, entry] of Object.entries(value)) {
        if (isDisallowedKey(key)) continue
        cleaned[key] = sanitizeNestedValue(entry, seen)
      }
      return cleaned
    } finally {
      seen.delete(value)
    }
  }
  return value
}

export function applyContextScopeToQuery(
  query: Record<string, string> | undefined,
  ctx: ContextScope
): Record<string, string> {
  const result: Record<string, string> = {}
  if (query && typeof query === 'object') {
    for (const [key, value] of Object.entries(query)) {
      if (isDisallowedKey(key)) continue
      result[key] = value
    }
  }
  if (ctx.tenantId) result.tenantId = ctx.tenantId
  if (ctx.organizationId) result.organizationId = ctx.organizationId
  return result
}

export function applyContextScopeToBody(
  body: Record<string, unknown> | undefined,
  ctx: ContextScope
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  if (body && typeof body === 'object') {
    const seen = new WeakSet<object>()
    seen.add(body)
    for (const [key, value] of Object.entries(body)) {
      if (isDisallowedKey(key)) continue
      result[key] = sanitizeNestedValue(value, seen)
    }
  }
  if (ctx.tenantId) result.tenantId = ctx.tenantId
  if (ctx.organizationId) result.organizationId = ctx.organizationId
  return result
}
