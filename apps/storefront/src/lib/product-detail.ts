import type { StorefrontOptionDefinition, StorefrontPriceTier, StorefrontProductDetail, StorefrontQuantityRules, StorefrontVariant } from './types'

export type OptionSelection = Record<string, string>

function optionLabel(code: string): string {
  const words = code.replace(/[_-]+/g, ' ').trim()
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : code
}

/**
 * A product can carry variants without an option schema (the API then returns `optionSchema: null`).
 * The choices are read from the variants in that case, in the order the variants list them, so the buyer can still pick one.
 */
function optionsFromVariants(variants: StorefrontVariant[]): StorefrontOptionDefinition[] {
  const choicesByOption = new Map<string, string[]>()
  for (const variant of variants) {
    for (const [code, value] of Object.entries(variant.optionValues ?? {})) {
      if (!value) continue
      const known = choicesByOption.get(code) ?? []
      if (!known.includes(value)) known.push(value)
      choicesByOption.set(code, known)
    }
  }
  return Array.from(choicesByOption, ([code, values]) => ({
    code,
    label: optionLabel(code),
    inputType: 'select',
    isRequired: true,
    choices: values.map((value) => ({ code: value, label: value })),
  }))
}

export function selectableOptions(product: Pick<StorefrontProductDetail, 'optionSchema' | 'variants'>): StorefrontOptionDefinition[] {
  const declared = (product.optionSchema?.options ?? []).filter((option) => (option.choices?.length ?? 0) > 0)
  if (declared.length) return declared
  return product.variants.length > 1 ? optionsFromVariants(product.variants) : []
}

export function initialSelection(product: Pick<StorefrontProductDetail, 'variants' | 'selectedVariantId'>): OptionSelection {
  const variant = product.variants.find((entry) => entry.id === product.selectedVariantId) ?? product.variants.find((entry) => entry.isDefault)
  return { ...(variant?.optionValues ?? {}) }
}

export function resolveVariant(variants: StorefrontVariant[], options: StorefrontOptionDefinition[], selection: OptionSelection): StorefrontVariant | null {
  if (!variants.length) return null
  return variants.find((variant) => options.every((option) => variant.optionValues[option.code] === selection[option.code])) ?? null
}

function matchesOtherChoices(variant: StorefrontVariant, options: StorefrontOptionDefinition[], selection: OptionSelection, optionCode: string): boolean {
  return options.every((option) => option.code === optionCode || selection[option.code] === undefined || variant.optionValues[option.code] === selection[option.code])
}

/**
 * A choice is refused only when the combination with the other choices exists and cannot be fulfilled.
 * When that combination is not sold at all, the choice stays open as long as some variant with it can be
 * fulfilled: picking it moves the other choices to that variant (`selectChoice`), so the buyer never hits a dead end.
 */
export function isChoiceAvailable(variants: StorefrontVariant[], options: StorefrontOptionDefinition[], selection: OptionSelection, optionCode: string, choiceCode: string): boolean {
  const withChoice = variants.filter((variant) => variant.optionValues[optionCode] === choiceCode)
  const exact = withChoice.filter((variant) => matchesOtherChoices(variant, options, selection, optionCode))
  return (exact.length ? exact : withChoice).some((variant) => variant.availability.canFulfil)
}

/** The selection after picking a choice: kept as is when a variant matches, otherwise moved to a variant that has the choice. */
export function selectChoice(variants: StorefrontVariant[], options: StorefrontOptionDefinition[], selection: OptionSelection, optionCode: string, choiceCode: string): OptionSelection {
  const next = { ...selection, [optionCode]: choiceCode }
  if (resolveVariant(variants, options, next)) return next
  const withChoice = variants.filter((variant) => variant.optionValues[optionCode] === choiceCode)
  const fallback = withChoice.find((variant) => variant.availability.canFulfil) ?? withChoice[0]
  return fallback ? { ...fallback.optionValues } : next
}

export type QuantityLimits = { min: number; step: number; max: number | null }

export function resolveQuantityLimits(rules: StorefrontQuantityRules): QuantityLimits {
  const step = rules.quantityIncrement && rules.quantityIncrement > 0 ? rules.quantityIncrement : 1
  const min = Math.max(step, rules.minOrderQuantity && rules.minOrderQuantity > 0 ? rules.minOrderQuantity : step)
  const max = rules.maxOrderQuantity && rules.maxOrderQuantity >= min ? rules.maxOrderQuantity : null
  return { min, step, max }
}

export function findTier(tiers: StorefrontPriceTier[], quantity: number): StorefrontPriceTier | null {
  return tiers.find((tier) => quantity >= tier.minQuantity && (tier.maxQuantity === null || quantity <= tier.maxQuantity)) ?? null
}
