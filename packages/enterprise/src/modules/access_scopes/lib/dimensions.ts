import { ACCESS_SCOPE_ALL, ACCESS_SCOPE_CUSTOM_DIMENSION_PREFIX } from '../data/validators'
import { compareCodeUnits, type RestrictionScope } from './resolution'

export type DimensionReach =
  | { unrestricted: true }
  | { unrestricted: false; values: string[] }

export type FeatureDimensionReach = {
  held: boolean
  restrictions: RestrictionScope
}

export type DimensionValueOption = { value: string; label: string }

export function isCustomDimensionCode(code: string): boolean {
  return code.startsWith(ACCESS_SCOPE_CUSTOM_DIMENSION_PREFIX) && code.length > ACCESS_SCOPE_CUSTOM_DIMENSION_PREFIX.length
}

export function resolveDimensionReach(
  perFeature: readonly FeatureDimensionReach[],
  code: string,
): DimensionReach {
  if (perFeature.length === 0 || perFeature.some((reach) => !reach.held)) {
    return { unrestricted: false, values: [] }
  }
  let values: string[] | null = null
  for (const reach of perFeature) {
    const restricted = reach.restrictions[code]
    if (restricted === undefined || restricted.includes(ACCESS_SCOPE_ALL)) continue
    if (values === null) {
      values = Array.from(new Set(restricted))
      continue
    }
    const allowed = new Set(restricted)
    values = values.filter((value) => allowed.has(value))
  }
  return values === null ? { unrestricted: true } : { unrestricted: false, values }
}

export function isValueWithinReach(reach: DimensionReach, value: string): boolean {
  return reach.unrestricted || reach.values.includes(value)
}

export function filterOptionsToReach(
  options: readonly DimensionValueOption[],
  reach: DimensionReach,
): DimensionValueOption[] {
  if (reach.unrestricted) return [...options]
  const allowed = new Set(reach.values)
  return options.filter((option) => allowed.has(option.value))
}

export function matchesSearch(option: DimensionValueOption, search: string | null | undefined): boolean {
  const needle = search?.trim().toLowerCase()
  if (!needle) return true
  return option.label.toLowerCase().includes(needle) || option.value.toLowerCase().includes(needle)
}

export function findUnknownDimensionCodes(
  codes: readonly string[],
  known: ReadonlySet<string>,
): string[] {
  return Array.from(new Set(codes.filter((code) => !known.has(code)))).sort(compareCodeUnits)
}
