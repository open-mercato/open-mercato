"use client"

import * as React from 'react'
import { Button } from '@open-mercato/ui/primitives/button'
import { RadioGroup } from '@open-mercato/ui/primitives/radio'
import { RadioField } from '@open-mercato/ui/primitives/radio-field'
import { CrudForm, type CrudField } from '@open-mercato/ui/backend/CrudForm'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { updateCrud } from '@open-mercato/ui/backend/utils/crud'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { SALES_RECURRING_CANCEL_SETTLEMENTS, type SalesRecurringCancelSettlement } from '../lib/recurrence'

type Settings = { cancelSettlement: SalesRecurringCancelSettlement; updatedAt: string | null }

export type RecurringSettlementOption = {
  value: SalesRecurringCancelSettlement
  label: string
  description: string
}

export function isRecurringSettlement(value: unknown): value is SalesRecurringCancelSettlement {
  return typeof value === 'string' && (SALES_RECURRING_CANCEL_SETTLEMENTS as readonly string[]).includes(value)
}

export function resolveRecurringSettlementOptions(t: TranslateWithFallbackFn): RecurringSettlementOption[] {
  return [
    {
      value: 'prorate',
      label: t('sales.recurring.settlement.prorate', 'Prorate'),
      description: t('sales.recurring.settlement.prorateDescription', 'Bill only the days served in the final period and credit the rest.'),
    },
    {
      value: 'credit_full',
      label: t('sales.recurring.settlement.credit_full', 'Credit in full'),
      description: t('sales.recurring.settlement.credit_fullDescription', 'Do not bill the final period at all and credit it in full if already invoiced.'),
    },
    {
      value: 'keep',
      label: t('sales.recurring.settlement.keep', 'Keep'),
      description: t('sales.recurring.settlement.keepDescription', 'Bill the final period in full, with no credit.'),
    },
  ]
}

export function RecurringOrderSettings() {
  const t = useT()
  const scopeVersion = useOrganizationScopeVersion()
  const [reloadKey, setReloadKey] = React.useState(0)
  const [loaded, setLoaded] = React.useState<{ scopeVersion: number; settings: Settings } | null>(null)
  const [loadError, setLoadError] = React.useState(false)
  const loadErrorMessage = t('sales.settings.errors.load_failed', 'Failed to load sales settings')

  React.useEffect(() => {
    let active = true
    setLoaded(null)
    setLoadError(false)
    void readApiResultOrThrow<Settings>('/api/sales/settings/recurring', undefined, { errorMessage: loadErrorMessage })
      .then((settings) => { if (active) setLoaded({ scopeVersion, settings }) })
      .catch((error: unknown) => {
        if (active) {
          reportTelemetryError(error, { module: 'sales', code: 'sales.recurring_settings_load_failed' })
          setLoadError(true)
        }
      })
    return () => { active = false }
  }, [scopeVersion, reloadKey, loadErrorMessage])

  const fields: CrudField[] = React.useMemo(() => [{
    id: 'cancelSettlement',
    type: 'custom',
    required: true,
    label: t('sales.recurring.settings.cancelSettlement', 'Default settlement when a recurring order is cancelled'),
    component: ({ value, setValue, labelId, disabled }) => (
      <RadioGroup
        aria-labelledby={labelId}
        value={isRecurringSettlement(value) ? value : undefined}
        onValueChange={(next) => setValue(next)}
        disabled={disabled}
        data-testid="sales-recurring-settings-settlement"
      >
        {resolveRecurringSettlementOptions(t).map((option) => (
          <RadioField
            key={option.value}
            value={option.value}
            label={option.label}
            description={option.description}
          />
        ))}
      </RadioGroup>
    ),
  }], [t])
  const settings = loaded?.scopeVersion === scopeVersion ? loaded.settings : null

  return (
    <section aria-labelledby="sales-recurring-orders-title" className="space-y-4 rounded border border-border bg-card p-5">
      <h2 id="sales-recurring-orders-title" className="text-lg font-semibold">{t('sales.recurring.settings.title', 'Recurring orders')}</h2>
      <p className="text-sm text-muted-foreground">
        {t('sales.recurring.settings.description', 'Used when a recurring order is cancelled. You can choose a different option in the cancel dialog.')}
      </p>
      {loadError ? <ErrorMessage label={loadErrorMessage} action={<Button type="button" variant="outline" onClick={() => setReloadKey((value) => value + 1)}>{t('common.retry', 'Retry')}</Button>} /> : settings ? (
        <CrudForm<Settings>
          key={`${scopeVersion}:${settings.updatedAt ?? 'new'}`}
          formId="sales-recurring-order-settings"
          embedded
          fields={fields}
          initialValues={settings}
          submitLabel={t('sales.config.orderEditing.actions.save', 'Save settings')}
          disableInitialFocus
          onSubmit={async (values) => {
            const cancelSettlement = values.cancelSettlement
            if (!isRecurringSettlement(cancelSettlement)) {
              const message = t('sales.recurring.settings.errors.invalid', 'Choose how a cancelled recurring order is settled.')
              throw createCrudFormError(message, { cancelSettlement: message })
            }
            await updateCrud('sales/settings/recurring', { cancelSettlement })
            setReloadKey((value) => value + 1)
            flash(t('sales.recurring.settings.saved', 'Recurring order settings saved.'), 'success')
          }}
        />
      ) : <LoadingMessage label={t('sales.recurring.settings.loading', 'Loading recurring order settings…')} />}
    </section>
  )
}
