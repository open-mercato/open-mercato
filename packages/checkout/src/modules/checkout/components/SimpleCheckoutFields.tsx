"use client"

import * as React from 'react'
import { ArrowDown, ArrowUp, Plus, ShoppingCart, Trash2, WalletCards } from 'lucide-react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatLocaleDecimalInput, parseLocaleDecimal } from '@open-mercato/shared/lib/number'
import { ComboboxInput, type ComboboxOption } from '@open-mercato/ui/backend/inputs'
import { useModuleEnabled } from '@open-mercato/ui/backend/modules/useModuleEnabled'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { CheckboxField } from '@open-mercato/ui/primitives/checkbox-field'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { CheckoutCurrencySelect } from './CheckoutCurrencySelect'

export type CartTemplateLineDraft = {
  key: string
  id?: string
  productId: string
  variantId: string | null
  name: string
  sku: string | null
  description: string | null
  imageUrl: string | null
  quantity: string
  unitPriceAmount: string
  currencyCode: string
  isQuantityEditable: boolean
}

type RemoteItem = Record<string, unknown>

type FieldErrors = Record<string, string>

let draftKeySequence = 0

function nextDraftKey(): string {
  draftKeySequence += 1
  return `line-${draftKeySequence}`
}

function readText(item: RemoteItem, ...keys: string[]): string {
  for (const key of keys) {
    const value = item[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return ''
}

function isRemoteItem(value: unknown): value is RemoteItem {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readFieldError(errors: FieldErrors, ...paths: string[]): string | undefined {
  for (const path of paths) {
    if (errors[path]) return errors[path]
    const nested = Object.entries(errors).find(([key]) => key.startsWith(`${path}.`))
    if (nested) return nested[1]
  }
  return undefined
}

async function loadRemoteOptions(path: string, params: Record<string, string>, toOption: (item: RemoteItem) => ComboboxOption | null) {
  const call = await apiCall<{ items?: unknown[] }>(`${path}?${new URLSearchParams(params).toString()}`, undefined, {
    fallback: { items: [] },
  })
  const items = call.ok && Array.isArray(call.result?.items) ? call.result.items : []
  return items.filter(isRemoteItem).map(toOption).filter((option): option is ComboboxOption => option !== null)
}

function toNamedOption(item: RemoteItem, labelKeys: string[], descriptionKey: string): ComboboxOption | null {
  const id = readText(item, 'id')
  if (!id) return null
  return { value: id, label: readText(item, ...labelKeys) || id, description: readText(item, descriptionKey) || null }
}

export function hydrateCartTemplateLines(value: unknown, locale?: string): CartTemplateLineDraft[] {
  if (!Array.isArray(value)) return []
  return value.filter(isRemoteItem).map((line) => {
    if (typeof line.key === 'string') return line as CartTemplateLineDraft
    const override = isRemoteItem(line.unitPriceOverride) ? line.unitPriceOverride : null
    const overrideAmount = override && typeof override.amount === 'string' ? override.amount : ''
    return {
      key: nextDraftKey(),
      id: readText(line, 'id') || undefined,
      productId: readText(line, 'productId'),
      variantId: readText(line, 'variantId') || null,
      name: readText(line, 'name'),
      sku: readText(line, 'sku') || null,
      description: readText(line, 'description') || null,
      imageUrl: readText(line, 'imageUrl') || null,
      quantity: typeof line.quantity === 'number' ? String(line.quantity) : '1',
      unitPriceAmount: overrideAmount ? formatLocaleDecimalInput(overrideAmount, locale) : '',
      currencyCode: readText(line, 'currencyCode').toUpperCase() || 'USD',
      isQuantityEditable: line.isQuantityEditable === true,
    }
  })
}

export function readCartTemplateLineDrafts(value: unknown): CartTemplateLineDraft[] {
  return Array.isArray(value) ? (value as CartTemplateLineDraft[]) : []
}

export function toCartTemplateLinesPayload(lines: CartTemplateLineDraft[], locale?: string) {
  return lines.map((line) => {
    const amount = line.unitPriceAmount.trim() ? parseLocaleDecimal(line.unitPriceAmount, locale) : null
    return {
      ...(line.id ? { id: line.id } : {}),
      ...(line.productId ? { productId: line.productId } : {}),
      variantId: line.variantId,
      name: line.name,
      description: line.description,
      sku: line.sku,
      quantity: Number(line.quantity),
      unitPriceOverride: amount === null ? null : { amount, currencyCode: line.currencyCode },
      currencyCode: line.currencyCode,
      imageUrl: line.imageUrl,
      isQuantityEditable: line.isQuantityEditable,
    }
  })
}

function FieldBlock({ label, hint, error, children }: { label: string; hint?: string; error?: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label>{label}</Label>
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
      {children}
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </div>
  )
}

export function CheckoutTypeSection({
  values,
  setValue,
  errors,
  onCheckoutTypeChange,
}: {
  values: Record<string, unknown>
  setValue: (id: string, value: unknown) => void
  errors: FieldErrors
  onCheckoutTypeChange: (checkoutType: string) => void
}) {
  const t = useT()
  const checkoutType = values.checkoutType === 'simple_checkout' ? 'simple_checkout' : 'pay_link'
  const salesChannelId = typeof values.salesChannelId === 'string' ? values.salesChannelId : ''
  const salesEnabled = useModuleEnabled('sales') !== false
  const loadChannels = React.useCallback(
    async (query?: string) => salesEnabled
      ? loadRemoteOptions('/api/sales/channels', { search: query?.trim() ?? '', pageSize: '50' }, (item) => toNamedOption(item, ['name'], 'code'))
      : [],
    [salesEnabled],
  )
  const resolveChannelLabel = React.useCallback(async (id: string) => {
    if (!salesEnabled) return id
    const [option] = await loadRemoteOptions('/api/sales/channels', { id, pageSize: '1' }, (item) => toNamedOption(item, ['name'], 'code'))
    return option?.label ?? id
  }, [salesEnabled])
  const flatRateError = readFieldError(errors, 'flatRateShipping', 'flatRateShippingAmount')

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        {([
          { id: 'pay_link', label: t('checkout.linkTemplateForm.checkoutType.options.payLink'), icon: WalletCards },
          { id: 'simple_checkout', label: t('checkout.linkTemplateForm.checkoutType.options.simpleCheckout'), icon: ShoppingCart },
        ] as const).map((option) => {
          const Icon = option.icon
          return (
            <Button
              key={option.id}
              type="button"
              size="sm"
              variant={checkoutType === option.id ? 'default' : 'outline'}
              aria-pressed={checkoutType === option.id}
              onClick={() => {
                setValue('checkoutType', option.id)
                onCheckoutTypeChange(option.id)
              }}
            >
              <Icon className="mr-2 h-4 w-4" />
              {option.label}
            </Button>
          )
        })}
      </div>
      <p className="text-xs text-muted-foreground">
        {t(checkoutType === 'simple_checkout'
          ? 'checkout.linkTemplateForm.checkoutType.hints.simpleCheckout'
          : 'checkout.linkTemplateForm.checkoutType.hints.payLink')}
      </p>
      {readFieldError(errors, 'checkoutType') ? <p className="text-xs text-destructive">{readFieldError(errors, 'checkoutType')}</p> : null}

      {checkoutType === 'simple_checkout' ? (
        <div className="grid gap-4 md:grid-cols-2">
          <div className="md:col-span-2">
            <FieldBlock
              label={t('checkout.linkTemplateForm.checkoutType.fields.salesChannel')}
              hint={t('checkout.linkTemplateForm.checkoutType.hints.salesChannel')}
              error={readFieldError(errors, 'salesChannelId')}
            >
              <ComboboxInput
                value={salesChannelId}
                onChange={(next) => setValue('salesChannelId', next.trim() || null)}
                loadSuggestions={loadChannels}
                resolveLabel={resolveChannelLabel}
                placeholder={t('checkout.linkTemplateForm.checkoutType.placeholders.salesChannel')}
                allowCustomValues={false}
                clearable
              />
            </FieldBlock>
          </div>
          <FieldBlock
            label={t('checkout.linkTemplateForm.checkoutType.fields.flatRateAmount')}
            hint={t('checkout.linkTemplateForm.checkoutType.hints.flatRate')}
            error={flatRateError}
          >
            <Input
              type="text"
              inputMode="decimal"
              value={typeof values.flatRateShippingAmount === 'string' ? values.flatRateShippingAmount : ''}
              onChange={(event) => setValue('flatRateShippingAmount', event.target.value)}
              aria-label={t('checkout.linkTemplateForm.checkoutType.fields.flatRateAmount')}
              aria-invalid={Boolean(flatRateError)}
            />
          </FieldBlock>
          <FieldBlock label={t('checkout.linkTemplateForm.checkoutType.fields.flatRateCurrency')}>
            <CheckoutCurrencySelect
              value={typeof values.flatRateShippingCurrencyCode === 'string' ? values.flatRateShippingCurrencyCode : 'USD'}
              onChange={(next) => setValue('flatRateShippingCurrencyCode', next)}
              placeholder={t('checkout.currencySelect.placeholder')}
            />
          </FieldBlock>
          <FieldBlock label={t('checkout.linkTemplateForm.checkoutType.fields.flatRateLabel')} error={readFieldError(errors, 'flatRateShippingLabel')}>
            <Input
              value={typeof values.flatRateShippingLabel === 'string' ? values.flatRateShippingLabel : ''}
              onChange={(event) => setValue('flatRateShippingLabel', event.target.value)}
              placeholder={t('checkout.delivery.flatRateLabel')}
              aria-label={t('checkout.linkTemplateForm.checkoutType.fields.flatRateLabel')}
            />
          </FieldBlock>
          <FieldBlock label={t('checkout.linkTemplateForm.checkoutType.fields.flatRateTaxRate')} error={readFieldError(errors, 'flatRateShippingTaxRate')}>
            <Input
              type="text"
              inputMode="decimal"
              value={typeof values.flatRateShippingTaxRate === 'string' ? values.flatRateShippingTaxRate : ''}
              onChange={(event) => setValue('flatRateShippingTaxRate', event.target.value)}
              placeholder="23"
              aria-label={t('checkout.linkTemplateForm.checkoutType.fields.flatRateTaxRate')}
            />
          </FieldBlock>
        </div>
      ) : null}
    </div>
  )
}

function CartTemplateLineRow({
  line,
  index,
  count,
  errors,
  onPatch,
  onMove,
  onRemove,
}: {
  line: CartTemplateLineDraft
  index: number
  count: number
  errors: FieldErrors
  onPatch: (patch: Partial<CartTemplateLineDraft>) => void
  onMove: (offset: -1 | 1) => void
  onRemove: () => void
}) {
  const t = useT()
  const position = { index: index + 1 }
  const path = `cartTemplateLines.${index}`
  const productOptions = React.useRef(new Map<string, ComboboxOption>())
  const variantOptions = React.useRef(new Map<string, ComboboxOption>())
  const catalogEnabled = useModuleEnabled('catalog') !== false
  const loadProducts = React.useCallback(async (query?: string) => {
    if (!catalogEnabled) return []
    const options = await loadRemoteOptions('/api/catalog/products', { search: query?.trim() ?? '', pageSize: '20' }, (item) => toNamedOption(item, ['title', 'name'], 'sku'))
    options.forEach((option) => productOptions.current.set(option.value, option))
    return options
  }, [catalogEnabled])
  const loadVariants = React.useCallback(async (query?: string) => {
    if (!catalogEnabled || !line.productId) return []
    const options = await loadRemoteOptions('/api/catalog/variants', { productId: line.productId, search: query?.trim() ?? '', pageSize: '20' }, (item) => toNamedOption(item, ['name', 'title'], 'sku'))
    options.forEach((option) => variantOptions.current.set(option.value, option))
    return options
  }, [catalogEnabled, line.productId])
  const resolveVariantLabel = React.useCallback(async (id: string) => {
    if (!catalogEnabled) return id
    const [option] = await loadRemoteOptions('/api/catalog/variants', { id, pageSize: '1' }, (item) => toNamedOption(item, ['name', 'title'], 'sku'))
    return option?.label ?? id
  }, [catalogEnabled])
  const productError = readFieldError(errors, `${path}.productId`, `${path}.name`, `${path}.id`)
  const priceError = readFieldError(errors, `${path}.unitPriceOverride`)
  const quantityError = readFieldError(errors, `${path}.quantity`)
  const currencyError = readFieldError(errors, `${path}.currencyCode`)

  return (
    <div className="space-y-3 rounded-lg border border-border p-3" data-testid="checkout-cart-template-line">
      <div className="flex items-start gap-2">
        <div className="grid min-w-0 flex-1 gap-3 md:grid-cols-2">
          <FieldBlock label={t('checkout.linkTemplateForm.cartLines.fields.product')} error={productError}>
            <ComboboxInput
              value={line.productId}
              seedOptions={line.productId ? [{ value: line.productId, label: line.name || line.productId, description: line.sku }] : undefined}
              loadSuggestions={loadProducts}
              onChange={(next) => {
                const option = productOptions.current.get(next)
                onPatch({ productId: next, variantId: null, name: option?.label ?? '', sku: option?.description ?? null })
              }}
              placeholder={t('checkout.linkTemplateForm.cartLines.placeholders.product')}
              allowCustomValues={false}
              aria-invalid={Boolean(productError)}
            />
          </FieldBlock>
          <FieldBlock label={t('checkout.linkTemplateForm.cartLines.fields.variant')} error={readFieldError(errors, `${path}.variantId`)}>
            <ComboboxInput
              key={line.productId}
              value={line.variantId ?? ''}
              loadSuggestions={loadVariants}
              resolveLabel={resolveVariantLabel}
              onChange={(next) => {
                const option = variantOptions.current.get(next)
                onPatch({ variantId: next || null, sku: option?.description ?? line.sku })
              }}
              placeholder={t('checkout.linkTemplateForm.cartLines.placeholders.variant')}
              disabled={!line.productId}
              allowCustomValues={false}
              clearable
            />
          </FieldBlock>
        </div>
        <div className="flex shrink-0 gap-1 pt-6">
          <IconButton type="button" variant="ghost" size="sm" disabled={index === 0} onClick={() => onMove(-1)} aria-label={t('checkout.linkTemplateForm.cartLines.actions.moveUp', position)}>
            <ArrowUp className="h-4 w-4" />
          </IconButton>
          <IconButton type="button" variant="ghost" size="sm" disabled={index === count - 1} onClick={() => onMove(1)} aria-label={t('checkout.linkTemplateForm.cartLines.actions.moveDown', position)}>
            <ArrowDown className="h-4 w-4" />
          </IconButton>
          <IconButton type="button" variant="ghost" size="sm" onClick={onRemove} aria-label={t('checkout.linkTemplateForm.cartLines.actions.remove', position)}>
            <Trash2 className="h-4 w-4" />
          </IconButton>
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <FieldBlock label={t('checkout.linkTemplateForm.cartLines.fields.quantity')} error={quantityError}>
          <Input
            type="number"
            min="1"
            step="1"
            value={line.quantity}
            onChange={(event) => onPatch({ quantity: event.target.value })}
            aria-label={t('checkout.linkTemplateForm.cartLines.aria.quantity', position)}
            aria-invalid={Boolean(quantityError)}
          />
        </FieldBlock>
        <FieldBlock label={t('checkout.linkTemplateForm.cartLines.fields.price')} error={priceError}>
          <Input
            type="text"
            inputMode="decimal"
            value={line.unitPriceAmount}
            onChange={(event) => onPatch({ unitPriceAmount: event.target.value })}
            placeholder={t('checkout.linkTemplateForm.cartLines.placeholders.price')}
            aria-label={t('checkout.linkTemplateForm.cartLines.aria.price', position)}
            aria-invalid={Boolean(priceError)}
          />
        </FieldBlock>
        <FieldBlock label={t('checkout.linkTemplateForm.cartLines.fields.currency')} error={currencyError}>
          <CheckoutCurrencySelect
            value={line.currencyCode}
            onChange={(next) => onPatch({ currencyCode: next })}
            placeholder={t('checkout.currencySelect.placeholder')}
          />
        </FieldBlock>
      </div>
      <CheckboxField
        label={t('checkout.linkTemplateForm.cartLines.fields.quantityEditable')}
        checked={line.isQuantityEditable}
        onCheckedChange={(checked) => onPatch({ isQuantityEditable: checked === true })}
      />
    </div>
  )
}

export function CartTemplateLinesField({
  value,
  onChange,
  errors,
  fallbackCurrencyCode,
}: {
  value: CartTemplateLineDraft[]
  onChange: (next: CartTemplateLineDraft[]) => void
  errors: FieldErrors
  fallbackCurrencyCode: string
}) {
  const t = useT()
  const locale = useLocale()
  const listError = errors.cartTemplateLines

  const move = (index: number, offset: -1 | 1) => {
    const target = index + offset
    if (target < 0 || target >= value.length) return
    const next = [...value]
    const [moved] = next.splice(index, 1)
    next.splice(target, 0, moved)
    onChange(next)
  }

  const addLine = () => {
    const [draft] = hydrateCartTemplateLines([{ quantity: 1, currencyCode: value[0]?.currencyCode ?? fallbackCurrencyCode }], locale)
    onChange([...value, draft])
  }

  return (
    <div className="space-y-3">
      <Alert status="information">
        <AlertDescription>{t('checkout.linkTemplateForm.cartLines.notices.singleCurrency')}</AlertDescription>
      </Alert>
      {listError ? <p className="text-xs text-destructive">{listError}</p> : null}
      {value.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('checkout.linkTemplateForm.cartLines.notices.empty')}</p>
      ) : (
        value.map((line, index) => (
          <CartTemplateLineRow
            key={line.key}
            line={line}
            index={index}
            count={value.length}
            errors={errors}
            onPatch={(patch) => onChange(value.map((current, currentIndex) => (currentIndex === index ? { ...current, ...patch } : current)))}
            onMove={(offset) => move(index, offset)}
            onRemove={() => onChange(value.filter((_, currentIndex) => currentIndex !== index))}
          />
        ))
      )}
      <Button type="button" variant="outline" size="sm" onClick={addLine}>
        <Plus className="mr-2 h-4 w-4" />
        {t('checkout.linkTemplateForm.cartLines.actions.add')}
      </Button>
    </div>
  )
}
