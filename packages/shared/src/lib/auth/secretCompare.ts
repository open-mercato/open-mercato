import { timingSafeEqual } from 'node:crypto'

export function secretEqual(supplied: string | null | undefined, expected: string): boolean {
  if (typeof supplied !== 'string' || supplied.length === 0) return false
  if (typeof expected !== 'string' || expected.length === 0) return false
  const suppliedBytes = Buffer.from(supplied, 'utf8')
  const expectedBytes = Buffer.from(expected, 'utf8')
  if (suppliedBytes.length !== expectedBytes.length) return false
  return timingSafeEqual(suppliedBytes, expectedBytes)
}
