import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { hasAllFeatures } from '@open-mercato/shared/security/features'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { dismissRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { updateCrud } from '@open-mercato/ui/backend/utils/crud'
import { buildOptimisticLockHeader, extractOptimisticLockConflict } from '@open-mercato/ui/backend/utils/optimisticLock'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Label } from '@open-mercato/ui/primitives/label'
import { LinkButton } from '@open-mercato/ui/primitives/link-button'
import { isDealCurrencyCode, normalizeDealCurrency } from '../../lib/dealLineCalculator'
import { DealCurrencyField } from '../detail/create/DealCurrencyField'
import type { GuardedMutationRunner } from '../detail/hooks/useInteractionMutations'
import { readDealLineParent, type DealLineParent } from './dealLineRows'

const settings = {
  dictionary: { href: '/backend/config/dictionaries?key=currency', features: ['dictionaries.manage', 'dictionaries.view'] },
  currencies: { href: '/backend/currencies', features: ['currencies.view'] },
} as const

type Props = {
  dealId: string
  parent: DealLineParent
  problem: string | null
  saving: boolean
  setSaving: (saving: boolean) => void
  runGuardedMutation: GuardedMutationRunner
  onParentRead: (parent: DealLineParent) => void
  onSaved: (currency: string) => void
}

export function DealLineCurrencyStep({
  dealId, parent, problem, saving, setSaving, runGuardedMutation, onParentRead, onSaved,
}: Props) {
  const t = useT()
  const fieldId = React.useId()
  const { payload } = useBackendChrome()
  const [currency, setCurrency] = React.useState('')
  const [error, setError] = React.useState<string | null>(null)
  const links = (['dictionary', 'currencies'] as const)
    .filter((name) => hasAllFeatures(payload?.grantedFeatures, [...settings[name].features]))

  async function readParent() {
    try {
      const fresh = await readDealLineParent(dealId)
      onParentRead(fresh)
      return fresh
    } catch {
      setError(t('customers.deals.lineItems.refreshError'))
      return null
    }
  }

  async function save() {
    if (!currency || saving) return
    setSaving(true)
    setError(null)
    try {
      await runGuardedMutation(
        () => withScopedApiRequestHeaders(buildOptimisticLockHeader(parent.updatedAt), () =>
          updateCrud('customers/deals', { id: dealId, valueCurrency: currency }, {
            errorMessage: t('customers.deals.lineItems.currencyStep.saveError'),
          })),
        { operation: 'updateDealCurrency', id: dealId, valueCurrency: currency },
      )
      if (await readParent()) onSaved(currency)
    } catch (failure) {
      if (!extractOptimisticLockConflict(failure)) {
        setError(failure instanceof Error && failure.message ? failure.message : t('customers.deals.lineItems.currencyStep.saveError'))
        return
      }
      dismissRecordConflict()
      const fresh = await readParent()
      if (!fresh) return
      const freshCurrency = normalizeDealCurrency(fresh.valueCurrency)
      if (isDealCurrencyCode(freshCurrency) && freshCurrency !== normalizeDealCurrency(parent.valueCurrency)) onSaved(currency)
      else setError(t('customers.deals.lineItems.currencyStep.changed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Alert status={problem ? 'warning' : 'information'} style="lighter" size="default" data-testid="deal-line-currency-step">
      <AlertTitle>{t('customers.deals.lineItems.currencyStep.title')}</AlertTitle>
      <AlertDescription className="space-y-3">
        <p>{problem ?? t('customers.deals.lineItems.currencyStep.description')}</p>
        {parent.valueAmount !== null && <p>{t('customers.deals.lineItems.currencyStep.amountKept')}</p>}
        <div className="space-y-1.5">
          <Label htmlFor={fieldId}>{t('customers.people.detail.deals.fields.valueCurrency')}</Label>
          <div className="flex flex-wrap items-start gap-2">
            <div className="min-w-0 flex-1">
              <DealCurrencyField id={fieldId} value={currency} onChange={setCurrency} disabled={saving} />
            </div>
            <Button type="button" variant="outline" disabled={!currency || saving} onClick={() => { void save() }}>
              {t('customers.deals.lineItems.currencyStep.save')}
            </Button>
          </div>
        </div>
        {error && <p role="alert" className="text-status-error-text">{error}</p>}
        {links.length > 0 && (
          <div className="flex flex-wrap gap-4">
            {links.map((name) => (
              <LinkButton key={name} asChild size="sm">
                <a href={settings[name].href} target="_blank" rel="noopener noreferrer">
                  {t(`customers.deals.lineItems.currencyStep.${name}`)}
                </a>
              </LinkButton>
            ))}
          </div>
        )}
      </AlertDescription>
    </Alert>
  )
}
