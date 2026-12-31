import type { EvaluationContext } from './expression-evaluator'

/**
 * Shared utilities for resolving values from context
 * Used by both expression-evaluator and action-executor
 */

/**
 * Strict allowlist of root context keys permitted in `{{...}}` template expressions.
 * Any other key (including runtime dependencies such as `em`, `rbacService`,
 * `container`, `cache`, `eventBus`, or any caller-attached service) is rejected
 * even if passed on an EvaluationContext / ActionContext object.
 */
export const ALLOWED_TEMPLATE_ROOT_KEYS: ReadonlySet<string> = new Set<string>([
  'data',
  'user',
  'tenant',
  'organization',
  'entityType',
  'entityId',
  'eventType',
  'ruleId',
  'ruleName',
  'today',
  'now',
])

// Runtime dependency keys explicitly rejected at template root as defense in depth
// alongside ALLOWED_TEMPLATE_ROOT_KEYS.
const BLOCKED_CONTEXT_ROOT_KEYS = new Set<string>([
  'em',
  'rbacService',
  'container',
  'openMercatoEndpointOptions',
  'ruleAuthorId',
  'signal',
  'triggerChain',
  'cache',
  'eventBus',
])

export function isAllowedTemplateRootKey(rootKey: string): boolean {
  return (
    rootKey.length > 0
    && ALLOWED_TEMPLATE_ROOT_KEYS.has(rootKey)
    && !BLOCKED_CONTEXT_ROOT_KEYS.has(rootKey)
  )
}

/**
 * Resolve special template values like {{today}}, {{user.id}}, etc.
 */
export function resolveSpecialValue(template: string, context: EvaluationContext): any {
  if (typeof template !== 'string' || !template.startsWith('{{') || !template.endsWith('}}')) {
    return undefined
  }

  const path = template.slice(2, -2).trim() // Remove {{ and }}
  if (!path) {
    return undefined
  }

  // Special date/time values
  if (path === 'today') {
    const today = context?.today instanceof Date && !Number.isNaN(context.today.getTime())
      ? context.today
      : new Date()
    return today.toISOString().split('T')[0] // YYYY-MM-DD
  }

  if (path === 'now') {
    const now = context?.now instanceof Date && !Number.isNaN(context.now.getTime())
      ? context.now
      : new Date()
    return now.toISOString()
  }

  if (!context || typeof context !== 'object') {
    return undefined
  }

  const rootKey = path.replace(/\[(\d+)\]/g, '.$1').split('.')[0]
  if (!isAllowedTemplateRootKey(rootKey)) {
    return undefined
  }

  // Context values (user.id, tenant.id, etc.)
  return getNestedValue(context, path)
}

// Field paths come from rule authors, so a segment could name a prototype key.
// Rejecting these — and requiring own-property access — keeps traversal on the
// caller's own data instead of the prototype chain.
const DANGEROUS_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype'])

/**
 * Get nested value from object using dot notation
 * Supports: 'user.name', 'items[0].quantity', 'data.values[2]'
 *
 * Segments naming a prototype key, or resolving to an inherited rather than an
 * own property, yield `undefined`.
 */
export function getNestedValue(obj: any, path: string): any {
  if (!obj || typeof path !== 'string' || !path) {
    return undefined
  }

  // Handle array notation: convert 'items[0]' to 'items.0'
  const normalizedPath = path.replace(/\[(\d+)\]/g, '.$1')

  const keys = normalizedPath.split('.')
  let result = obj

  for (const key of keys) {
    if (result === null || result === undefined || typeof result === 'function') {
      return undefined
    }

    if (DANGEROUS_KEYS.has(key)) {
      return undefined
    }

    if (!Object.prototype.hasOwnProperty.call(result, key)) {
      return undefined
    }

    result = result[key]
  }

  if (typeof result === 'function' || typeof result === 'symbol') {
    return undefined
  }

  return result
}
