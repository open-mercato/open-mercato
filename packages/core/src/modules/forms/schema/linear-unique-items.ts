/**
 * Linear-time JSON Schema `uniqueItems` validation.
 *
 * AJV's built-in `uniqueItems` keyword performs O(n^2) pairwise deep-equality
 * comparisons on object/array items, allowing ~18,000 small objects inside a
 * 256 KB submission payload to block the event loop for seconds (#14958).
 *
 * This module canonicalizes each JSON value iteratively (zero recursion, so
 * deeply nested payloads cannot overflow the call stack) and tracks seen keys
 * in a `Map<string, number>`, achieving O(total payload bytes) validation with
 * exact JSON Schema structural equality semantics.
 */

export type DuplicateArrayItemIndices = {
  /** Index of the first occurrence in the array. */
  firstIndex: number
  /** Index of the duplicate occurrence in the array (`duplicateIndex > firstIndex`). */
  duplicateIndex: number
}

type CanonicalFrame =
  | { kind: 'value'; value: unknown }
  | { kind: 'literal'; text: string }
  | { kind: 'leave'; ref: object }

function canonicalizeContainer(root: object): string {
  const parts: string[] = []
  const stack: CanonicalFrame[] = [{ kind: 'value', value: root }]
  const active = new Set<object>()

  while (stack.length > 0) {
    const frame = stack.pop()!
    if (frame.kind === 'literal') {
      parts.push(frame.text)
      continue
    }
    if (frame.kind === 'leave') {
      active.delete(frame.ref)
      continue
    }

    const value = frame.value
    if (value === null) {
      parts.push('null')
      continue
    }
    if (value === undefined) {
      parts.push('undefined')
      continue
    }
    const valueType = typeof value
    if (valueType === 'boolean') {
      parts.push(value ? 'true' : 'false')
      continue
    }
    if (valueType === 'number') {
      parts.push(value === 0 ? '0' : String(value))
      continue
    }
    if (valueType === 'string') {
      parts.push(JSON.stringify(value))
      continue
    }
    if (valueType !== 'object') {
      parts.push(`${valueType}:${String(value)}`)
      continue
    }

    const obj = value as object
    if (active.has(obj)) {
      parts.push('[Circular]')
      continue
    }

    if (Array.isArray(obj)) {
      active.add(obj)
      parts.push('[')
      stack.push({ kind: 'leave', ref: obj })
      stack.push({ kind: 'literal', text: ']' })
      for (let index = obj.length - 1; index >= 0; index -= 1) {
        stack.push({ kind: 'value', value: obj[index] })
        if (index > 0) {
          stack.push({ kind: 'literal', text: ',' })
        }
      }
      continue
    }

    const record = obj as Record<string, unknown>
    const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    active.add(obj)
    parts.push('{')
    stack.push({ kind: 'leave', ref: obj })
    stack.push({ kind: 'literal', text: '}' })
    for (let index = keys.length - 1; index >= 0; index -= 1) {
      const key = keys[index]
      stack.push({ kind: 'value', value: record[key] })
      stack.push({ kind: 'literal', text: `${JSON.stringify(key)}:` })
      if (index > 0) {
        stack.push({ kind: 'literal', text: ',' })
      }
    }
  }

  return parts.join('')
}

/**
 * Produces an unambiguous canonical key for any JSON value.
 *
 * Distinct JSON types always produce disjoint keys (`1` vs `"1"`, `true` vs
 * `1`, `null` vs `false` vs `0` vs `""`), `-0` normalizes to `0`, and objects
 * compare equal regardless of property insertion order.
 */
export function canonicalizeJsonValue(value: unknown): string {
  if (value === null) return 'n'
  if (value === undefined) return 'u'
  const valueType = typeof value
  if (valueType === 'boolean') return value ? 't' : 'f'
  if (valueType === 'number') return `d:${value === 0 ? '0' : String(value)}`
  if (valueType === 'string') return `s:${value}`
  if (valueType === 'object') return `c:${canonicalizeContainer(value as object)}`
  return `x:${valueType}:${String(value)}`
}

/**
 * Finds the first duplicate pair `(i, j)` in `items` in linear time relative
 * to the total serialized size of `items`, or returns `null` when all items
 * are unique.
 */
export function findDuplicateArrayItemIndices(
  items: readonly unknown[],
): DuplicateArrayItemIndices | null {
  if (items.length <= 1) return null
  const seen = new Map<string, number>()
  for (let index = 0; index < items.length; index += 1) {
    const key = canonicalizeJsonValue(items[index])
    const firstIndex = seen.get(key)
    if (firstIndex !== undefined) {
      return { firstIndex, duplicateIndex: index }
    }
    seen.set(key, index)
  }
  return null
}
