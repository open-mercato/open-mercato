import { z } from 'zod'

export const ANCHOR_ID_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z0-9-]+){2,}$/

export const anchorIdSchema = z.string().regex(ANCHOR_ID_PATTERN)

export type TourAnchorId = string

export type TourAnchorParamValue = string | number

export type TourAnchorParams = Record<string, TourAnchorParamValue>

export const tourAnchorParamsSchema = z.record(z.string(), z.union([z.string(), z.number()]))

export type TourAnchorProps = {
  'data-tour': TourAnchorId
  'data-tour-params'?: string
}

export function serializeTourParams(params: TourAnchorParams): string {
  const sorted: TourAnchorParams = {}
  for (const key of Object.keys(params).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))) {
    sorted[key] = params[key]
  }
  return JSON.stringify(sorted)
}

export function tourAnchorProps(id: TourAnchorId, params?: TourAnchorParams): TourAnchorProps {
  if (!params || Object.keys(params).length === 0) {
    return { 'data-tour': id }
  }
  return { 'data-tour': id, 'data-tour-params': serializeTourParams(params) }
}

export function parseTourParams(raw: string | null | undefined): TourAnchorParams | null {
  if (typeof raw !== 'string' || raw.length === 0) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  const result = tourAnchorParamsSchema.safeParse(parsed)
  return result.success ? result.data : null
}

export function paramsMatch(
  requested: TourAnchorParams | null | undefined,
  actual: TourAnchorParams | null | undefined,
): boolean {
  if (!requested) return true
  const requestedKeys = Object.keys(requested)
  if (requestedKeys.length === 0) return true
  if (!actual) return false
  return requestedKeys.every(
    (key) => Object.prototype.hasOwnProperty.call(actual, key) && actual[key] === requested[key],
  )
}
