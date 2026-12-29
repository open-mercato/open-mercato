export const REFERENCE_UNIT_CODES = ['kg', 'l', 'm', 'm2', 'm3', 'pc'] as const;
export type BuiltInReferenceUnitCode = (typeof REFERENCE_UNIT_CODES)[number];
export type ReferenceUnitCode = BuiltInReferenceUnitCode | (string & {});

const REFERENCE_UNIT_CODE_PATTERN = /^[a-z0-9][a-z0-9._/-]{0,49}$/i;

const LEGACY_UNIT_CODE_ALIASES: Record<string, string> = {
  qty: "pc",
};

export function canonicalizeUnitCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed.length) return null;
  const alias = LEGACY_UNIT_CODE_ALIASES[trimmed.toLowerCase()];
  return alias ?? trimmed.toLowerCase();
}

export function isValidReferenceUnitCode(value: unknown): value is ReferenceUnitCode {
  const canonical = canonicalizeUnitCode(value);
  if (!canonical) return false;
  return REFERENCE_UNIT_CODE_PATTERN.test(canonical);
}

export function toUnitLookupKey(value: unknown): string | null {
  return canonicalizeUnitCode(value);
}
