"use client"
import * as React from 'react'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Button } from '@open-mercato/ui/primitives/button'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import { useT, type TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { AvailabilityProductSelect, AvailabilityVariantSelect, isUuid } from '../policies/ScopePickers'

type AvailabilityState = 'in_stock' | 'low_stock' | 'out_of_stock' | 'backorder' | 'preorder' | 'not_tracked'

type AvailabilityItemResult = {
  state: AvailabilityState
  availableQuantity: number | null
  canFulfil: boolean
  leadTimeDays: number | null
  releaseAt: string | null
  isAuthoritative: boolean
  policySourceId: string | null
}

type FieldTrace = { value: unknown; policySourceId: string | null }
type PolicyTrace = Record<string, FieldTrace>

type CheckResponse = {
  availability?: AvailabilityItemResult | null
  policyTrace?: PolicyTrace | null
  error?: string
}

const STATE_VARIANTS: Record<AvailabilityState, StatusBadgeVariant> = {
  in_stock: 'success',
  low_stock: 'warning',
  out_of_stock: 'error',
  backorder: 'info',
  preorder: 'info',
  not_tracked: 'neutral',
}

const TRACE_FIELDS = [
  'isStockManaged',
  'allowBackorder',
  'backorderLeadTimeDays',
  'preorderReleaseAt',
  'lowStockThreshold',
  'minOrderQuantity',
  'maxOrderQuantity',
  'quantityIncrement',
  'hideWhenOutOfStock',
  'isActive',
]

function formatTraceValue(value: unknown, t: (key: string) => string): string {
  if (value === null || value === undefined) return t('availability.policies.form.preview.notSet')
  if (typeof value === 'boolean') return value ? t('availability.common.yes') : t('availability.common.no')
  return String(value)
}

function explainQuantityRefusal(quantity: number, policyTrace: PolicyTrace | null, t: TranslateFn): string | null {
  const minimum = policyTrace?.minOrderQuantity?.value
  if (typeof minimum === 'number' && quantity < minimum) {
    return t('availability.check.result.belowMinimum', { limit: minimum })
  }

  const maximum = policyTrace?.maxOrderQuantity?.value
  if (typeof maximum === 'number' && quantity > maximum) {
    return t('availability.check.result.aboveMaximum', { limit: maximum })
  }

  const increment = policyTrace?.quantityIncrement?.value
  if (typeof increment === 'number' && increment > 0 && quantity % increment !== 0) {
    return t('availability.check.result.invalidIncrement', { limit: increment })
  }

  return null
}

export default function AvailabilityCheckPage() {
  const t = useT()
  const [productId, setProductId] = React.useState('')
  const [variantId, setVariantId] = React.useState('')
  const [storeId, setStoreId] = React.useState('')
  const [quantity, setQuantity] = React.useState('1')
  const [isRunning, setIsRunning] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [result, setResult] = React.useState<{ response: CheckResponse; quantity: number } | null>(null)

  const runCheck = React.useCallback(async () => {
    if (!productId.trim()) {
      setError(t('availability.check.errors.productRequired'))
      return
    }
    setIsRunning(true)
    setError(null)
    setResult(null)
    const enteredQuantity = Number(quantity)
    const checkedQuantity = enteredQuantity > 0 ? enteredQuantity : 1
    try {
      const call = await apiCall<CheckResponse>(
        '/api/availability/check',
        {
          method: 'POST',
          body: JSON.stringify({
            productId: productId.trim(),
            variantId: variantId.trim() || null,
            storeId: storeId.trim() || null,
            quantity: checkedQuantity,
          }),
        },
        { fallback: null },
      )
      if (!call.ok) {
        const errorPayload = call.result as { error?: string } | undefined
        const invalidRequestMessage = t('availability.errors.invalidCheckRequest')
        const rawError = typeof errorPayload?.error === 'string' ? errorPayload.error : ''
        if (call.status === 400 && (!rawError || rawError === invalidRequestMessage)) {
          if (!isUuid(productId.trim())) {
            setError(t('availability.policies.form.field.productId.invalidUuid'))
            return
          }
          if (variantId.trim() && !isUuid(variantId.trim())) {
            setError(t('availability.policies.form.field.variantId.invalidUuid'))
            return
          }
          if (storeId.trim() && !isUuid(storeId.trim())) {
            setError(t('availability.policies.form.field.storeId.invalidUuid'))
            return
          }
        }
        setError(rawError || t('availability.check.errors.failed'))
        return
      }
      setResult(call.result ? { response: call.result, quantity: checkedQuantity } : null)
    } catch (e) {
      setError(e instanceof Error ? e.message : t('availability.check.errors.failed'))
    } finally {
      setIsRunning(false)
    }
  }, [productId, variantId, storeId, quantity, t])

  const availability = result?.response.availability ?? null
  const policyTrace = result?.response.policyTrace ?? null
  const quantityRefusal = result && availability?.canFulfil === false
    ? explainQuantityRefusal(result.quantity, policyTrace, t)
    : null

  return (
    <Page>
      <PageBody>
        <div
          className="space-y-6"
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
              event.preventDefault()
              void runCheck()
            }
          }}
        >
          <h1 className="text-xl font-semibold">{t('availability.check.title')}</h1>
          <div className="grid grid-cols-1 gap-4 rounded-md border p-4 sm:grid-cols-4">
            <div className="space-y-1.5">
              <Label htmlFor="availability-check-product-id">{t('availability.policies.form.field.productId')}</Label>
              <AvailabilityProductSelect
                id="availability-check-product-id"
                value={productId}
                onChange={(nextProductId) => {
                  setProductId(nextProductId)
                  if (nextProductId !== productId) setVariantId('')
                }}
                autoFocus
                aria-invalid={productId.trim().length > 0 && !isUuid(productId) ? true : undefined}
                aria-describedby={productId.trim().length > 0 && !isUuid(productId) ? 'availability-check-product-id-hint' : undefined}
              />
              {productId.trim().length > 0 && !isUuid(productId) ? (
                <p id="availability-check-product-id-hint" className="text-xs text-destructive">
                  {t('availability.policies.form.field.productId.invalidUuid')}
                </p>
              ) : null}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="availability-check-variant-id">{t('availability.policies.form.field.variantId')}</Label>
              <AvailabilityVariantSelect
                id="availability-check-variant-id"
                productId={productId}
                value={variantId}
                onChange={setVariantId}
                aria-invalid={variantId.trim().length > 0 && !isUuid(variantId) ? true : undefined}
                aria-describedby={variantId.trim().length > 0 && !isUuid(variantId) ? 'availability-check-variant-id-hint' : undefined}
              />
              {variantId.trim().length > 0 && !isUuid(variantId) ? (
                <p id="availability-check-variant-id-hint" className="text-xs text-destructive">
                  {t('availability.policies.form.field.variantId.invalidUuid')}
                </p>
              ) : null}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="availability-check-store-id">{t('availability.policies.form.field.storeId')}</Label>
              <Input
                id="availability-check-store-id"
                value={storeId}
                onChange={(e) => setStoreId(e.target.value)}
                placeholder={t('availability.policies.form.field.storeId.placeholder')}
                aria-invalid={storeId.trim().length > 0 && !isUuid(storeId) ? true : undefined}
                aria-describedby={storeId.trim().length > 0 && !isUuid(storeId) ? 'availability-check-store-id-hint' : undefined}
              />
              {storeId.trim().length > 0 && !isUuid(storeId) ? (
                <p id="availability-check-store-id-hint" className="text-xs text-destructive">
                  {t('availability.policies.form.field.storeId.invalidUuid')}
                </p>
              ) : null}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="availability-check-quantity">{t('availability.check.field.quantity')}</Label>
              <Input
                id="availability-check-quantity"
                type="number"
                min={1}
                value={quantity}
                onChange={(e) => setQuantity(e.target.value)}
              />
            </div>
          </div>
          <Button onClick={() => void runCheck()} disabled={isRunning}>
            {isRunning ? t('availability.check.action.running') : t('availability.check.action.run')}
          </Button>

          {error && (
            <div data-testid="availability-check-error">
              <ErrorMessage label={error} />
            </div>
          )}

          <div role="status" aria-live="polite" data-testid="availability-check-result-region">
            {availability && (
              <div className="space-y-4 rounded-md border p-4" data-testid="availability-check-result">
                <div className="flex items-center gap-3">
                  <StatusBadge variant={STATE_VARIANTS[availability.state]}>{t(`availability.states.${availability.state}`)}</StatusBadge>
                  {!availability.isAuthoritative && (
                    <span className="text-xs text-muted-foreground">{t('availability.check.advisoryNote')}</span>
                  )}
                </div>
                <dl className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <div>
                    <dt className="text-xs text-muted-foreground">{t('availability.check.result.availableQuantity')}</dt>
                    <dd className="text-sm">{availability.availableQuantity ?? t('availability.policies.form.preview.notSet')}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">{t('availability.check.result.canFulfil')}</dt>
                    <dd className="text-sm">{availability.canFulfil ? t('availability.common.yes') : t('availability.common.no')}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">{t('availability.check.result.policySourceId')}</dt>
                    <dd className="text-sm">{availability.policySourceId ?? t('availability.policies.form.preview.moduleDefault')}</dd>
                  </div>
                  {availability.leadTimeDays != null && (
                    <div>
                      <dt className="text-xs text-muted-foreground">{t('availability.policies.form.field.backorderLeadTimeDays')}</dt>
                      <dd className="text-sm">{availability.leadTimeDays}</dd>
                    </div>
                  )}
                  {availability.releaseAt && (
                    <div>
                      <dt className="text-xs text-muted-foreground">{t('availability.policies.form.field.preorderReleaseAt')}</dt>
                      <dd className="text-sm">{availability.releaseAt}</dd>
                    </div>
                  )}
                </dl>
                {quantityRefusal && <p className="text-sm">{quantityRefusal}</p>}
                {availability.state === 'not_tracked' && (
                  <p className="text-xs text-muted-foreground">{t('availability.check.notTrackedExplanation')}</p>
                )}
              </div>
            )}
          </div>

          {policyTrace && (
            <div className="rounded-md border bg-muted p-4" data-testid="availability-check-policy-trace">
              <div className="mb-2 text-sm font-medium">{t('availability.policies.form.preview.title')}</div>
              <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {TRACE_FIELDS.map((key) => {
                  const field = policyTrace[key]
                  const source = field?.policySourceId ?? t('availability.policies.form.preview.moduleDefault')
                  return (
                    <div key={key}>
                      <dt className="text-xs text-muted-foreground">{t(`availability.policies.form.field.${key}`)}</dt>
                      <dd className="text-xs">
                        {formatTraceValue(field?.value, t)} <span className="text-muted-foreground">({source})</span>
                      </dd>
                    </div>
                  )
                })}
              </dl>
            </div>
          )}
        </div>
      </PageBody>
    </Page>
  )
}
