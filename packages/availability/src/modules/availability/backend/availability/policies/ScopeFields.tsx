"use client"
import * as React from 'react'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { AvailabilityProductSelect, AvailabilityVariantSelect, isUuid } from './ScopePickers'

export type PolicyScope = {
  productId: string
  variantId: string
  storeId: string
}

/**
 * Product/variant/store target fields, kept as controlled local state
 * (outside `CrudForm`'s own field list) so a value change can drive the live
 * resolution-chain preview immediately — `CrudForm` does not expose a
 * live-values callback. Rendered via `CrudForm`'s `contentHeader` slot.
 */
export function ScopeFields({ value, onChange, disabled }: { value: PolicyScope; onChange: (next: PolicyScope) => void; disabled?: boolean }) {
  const t = useT()
  const productInvalid = value.productId.length > 0 && !isUuid(value.productId)
  const variantInvalid = value.variantId.length > 0 && !isUuid(value.variantId)
  const storeInvalid = value.storeId.length > 0 && !isUuid(value.storeId)

  return (
    <div className="grid grid-cols-1 gap-4 rounded-md border p-4 sm:grid-cols-3">
      <div className="space-y-1.5">
        <Label htmlFor="availability-policy-product-id">{t('availability.policies.form.field.productId')}</Label>
        <AvailabilityProductSelect
          id="availability-policy-product-id"
          value={value.productId}
          disabled={disabled}
          aria-invalid={productInvalid || undefined}
          aria-describedby={productInvalid ? 'availability-policy-product-id-error' : undefined}
          onChange={(nextProductId) => {
            const clearedVariant = nextProductId !== value.productId ? '' : value.variantId
            onChange({ ...value, productId: nextProductId, variantId: clearedVariant })
          }}
        />
        {productInvalid ? (
          <p id="availability-policy-product-id-error" role="alert" className="text-xs text-destructive">
            {t('availability.policies.form.field.productId.invalidUuid')}
          </p>
        ) : null}
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="availability-policy-variant-id">{t('availability.policies.form.field.variantId')}</Label>
        <AvailabilityVariantSelect
          id="availability-policy-variant-id"
          productId={value.productId}
          value={value.variantId}
          disabled={disabled}
          aria-invalid={variantInvalid || undefined}
          aria-describedby={variantInvalid ? 'availability-policy-variant-id-error' : undefined}
          onChange={(nextVariantId) => onChange({ ...value, variantId: nextVariantId })}
        />
        {variantInvalid ? (
          <p id="availability-policy-variant-id-error" role="alert" className="text-xs text-destructive">
            {t('availability.policies.form.field.variantId.invalidUuid')}
          </p>
        ) : null}
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="availability-policy-store-id">{t('availability.policies.form.field.storeId')}</Label>
        <Input
          id="availability-policy-store-id"
          value={value.storeId}
          disabled={disabled}
          aria-invalid={storeInvalid || undefined}
          aria-describedby={storeInvalid ? 'availability-policy-store-id-error' : 'availability-policy-store-id-help'}
          onChange={(e) => onChange({ ...value, storeId: e.target.value.trim() })}
          placeholder={t('availability.policies.form.field.storeId.placeholder')}
        />
        {storeInvalid ? (
          <p id="availability-policy-store-id-error" role="alert" className="text-xs text-destructive">
            {t('availability.policies.form.field.storeId.invalidUuid')}
          </p>
        ) : (
          <p id="availability-policy-store-id-help" className="text-xs text-muted-foreground">
            {t('availability.policies.form.field.storeId.help')}
          </p>
        )}
      </div>
    </div>
  )
}
