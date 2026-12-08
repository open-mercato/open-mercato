"use client"

import * as React from 'react'
import { z } from 'zod'
import { CrudForm, type CrudField } from '@open-mercato/ui/backend/CrudForm'
import { updateCrud } from '@open-mercato/ui/backend/utils/crud'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { Switch } from '@open-mercato/ui/primitives/switch'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useGrantedFeatures } from './quote-view-tracking/useGrantedFeatures'
import type { QuoteViewTrackingMode } from './quote-view-tracking/types'

const SETTINGS_PATH = 'sales/settings/quote-customer'
const MANAGE_FEATURE = 'sales.quote_views.manage'
const MANAGE_FEATURES = [MANAGE_FEATURE] as const

type QuoteCustomerSettingsResponse = {
  trackingMode: QuoteViewTrackingMode
  retentionDays: number
  privacyPolicyUrl: string | null
  portalLinksEnabled: boolean
  updatedAt: string | null
  documentLogo?: { qualifies?: boolean } | null
}

const formSchema = z.object({
  trackingMode: z.enum(['off', 'notice', 'consent']),
  retentionDays: z.coerce
    .number({ message: 'sales.settings.quoteCustomer.errors.retentionDays' })
    .int('sales.settings.quoteCustomer.errors.retentionDays')
    .min(30, 'sales.settings.quoteCustomer.errors.retentionDays')
    .max(1095, 'sales.settings.quoteCustomer.errors.retentionDays'),
  privacyPolicyUrl: z
    .string()
    .trim()
    .max(2048, 'sales.settings.quoteCustomer.errors.privacyPolicyUrl')
    .refine((value) => {
      if (!value) return true
      try {
        return new URL(value).protocol === 'https:'
      } catch {
        return false
      }
    }, 'sales.settings.quoteCustomer.errors.privacyPolicyUrl')
    .optional(),
  portalLinksEnabled: z.boolean().optional(),
})

type QuoteCustomerFormValues = z.infer<typeof formSchema>

export function QuoteCustomerSettings() {
  const t = useT()
  const scopeVersion = useOrganizationScopeVersion()
  const features = useGrantedFeatures(MANAGE_FEATURES)
  const canManage = features.has(MANAGE_FEATURE)
  const [settings, setSettings] = React.useState<QuoteCustomerSettingsResponse | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [needsOrganization, setNeedsOrganization] = React.useState(false)

  const load = React.useCallback(async () => {
    setLoading(true)
    setError(null)
    setNeedsOrganization(false)
    try {
      const call = await apiCall<QuoteCustomerSettingsResponse>(`/api/${SETTINGS_PATH}`)
      if (call.status === 400) {
        setNeedsOrganization(true)
        setSettings(null)
        return
      }
      if (!call.ok || !call.result) {
        setError(t('sales.settings.quoteCustomer.errors.load', 'Failed to load the quote customer settings.'))
        return
      }
      setSettings(call.result)
    } catch {
      setError(t('sales.settings.quoteCustomer.errors.load', 'Failed to load the quote customer settings.'))
    } finally {
      setLoading(false)
    }
  }, [t])

  React.useEffect(() => {
    void load()
  }, [load, scopeVersion])

  const readOnly = !features.loading && !canManage

  const fields = React.useMemo<CrudField[]>(() => [
    {
      id: 'trackingMode',
      label: t('sales.settings.quoteCustomer.trackingMode.label', 'Record customer views of quotes'),
      type: 'select',
      required: true,
      disabled: readOnly,
      options: [
        { value: 'off', label: t('sales.settings.quoteCustomer.trackingMode.off', 'Off') },
        { value: 'notice', label: t('sales.settings.quoteCustomer.trackingMode.notice', 'Notice with objection') },
        { value: 'consent', label: t('sales.settings.quoteCustomer.trackingMode.consent', 'Ask for consent first') },
      ],
      description: (
        <span className="block space-y-1">
          <span className="block">{t('sales.settings.quoteCustomer.trackingMode.offHelp', 'Off: nothing is recorded.')}</span>
          <span className="block">{t('sales.settings.quoteCustomer.trackingMode.noticeHelp', 'Notice with objection: visits are recorded while a notice is shown; the customer can object, which stops recording for the quote.')}</span>
          <span className="block">{t('sales.settings.quoteCustomer.trackingMode.consentHelp', 'Ask for consent first: nothing is recorded until the customer clicks "Allow". Recommended when you serve visitors in the EU without a documented exemption.')}</span>
        </span>
      ),
    },
    {
      id: 'privacyPolicyUrl',
      label: t('sales.settings.quoteCustomer.privacyPolicyUrl.label', 'Your privacy policy (https)'),
      type: 'text',
      placeholder: 'https://',
      disabled: readOnly,
      description: t('sales.settings.quoteCustomer.privacyPolicyUrl.help', 'Linked from the notice customers see. Leave empty to show the notice text only.'),
    },
    {
      id: 'retentionDays',
      label: t('sales.settings.quoteCustomer.retentionDays.label', 'Keep view data for (days)'),
      type: 'number',
      required: true,
      disabled: readOnly,
      description: t('sales.settings.quoteCustomer.retentionDays.help', 'Between 30 and 1095 days. Older visits are deleted automatically.'),
    },
    {
      id: 'portalLinksEnabled',
      label: t('sales.settings.quoteCustomer.portalLinks.label', 'Send portal links to customers with a portal account'),
      type: 'custom',
      component: ({ value, setValue, disabled }) => (
        <Switch
          aria-label={t('sales.settings.quoteCustomer.portalLinks.label', 'Send portal links to customers with a portal account')}
          checked={value === true}
          disabled={disabled}
          onCheckedChange={(next) => setValue(next === true)}
        />
      ),
      description: (
        <span className="block space-y-1">
          <span className="block">{t('sales.settings.quoteCustomer.portalLinks.help', 'When on, the quote email links to the customer portal instead of the public quote link, but only when all of these hold:')}</span>
          <span className="block">{t('sales.settings.quoteCustomer.portalLinks.conditionPortal', 'The customer portal is enabled and your organization has a portal address.')}</span>
          <span className="block">{t('sales.settings.quoteCustomer.portalLinks.conditionAccount', 'The recipient email belongs to an active portal user of this organization who can sign in with a password (verified email, not locked).')}</span>
          <span className="block">{t('sales.settings.quoteCustomer.portalLinks.conditionAddressed', 'The quote is addressed to that portal user, and the user may view and accept quotes in the portal.')}</span>
          <span className="block">{t('sales.settings.quoteCustomer.portalLinks.fallback', 'Otherwise the email carries the public quote link, as before.')}</span>
        </span>
      ),
    },
  ], [readOnly, t])

  const handleSubmit = React.useCallback(async (values: QuoteCustomerFormValues) => {
    const privacyPolicyUrl = typeof values.privacyPolicyUrl === 'string' && values.privacyPolicyUrl.trim().length
      ? values.privacyPolicyUrl.trim()
      : null
    const call = await updateCrud<QuoteCustomerSettingsResponse>(
      SETTINGS_PATH,
      {
        trackingMode: values.trackingMode,
        retentionDays: Number(values.retentionDays),
        privacyPolicyUrl,
        portalLinksEnabled: values.portalLinksEnabled === true,
      },
      { errorMessage: t('sales.settings.quoteCustomer.errors.save', 'Failed to save the quote customer settings.') },
    )
    if (call.result) setSettings(call.result)
    flash(t('sales.settings.quoteCustomer.saved', 'Quote customer settings saved.'), 'success')
  }, [t])

  const initialValues = React.useMemo<Partial<QuoteCustomerFormValues>>(() => ({
    trackingMode: settings?.trackingMode ?? 'off',
    retentionDays: settings?.retentionDays ?? 180,
    privacyPolicyUrl: settings?.privacyPolicyUrl ?? '',
    portalLinksEnabled: settings?.portalLinksEnabled === true,
  }), [settings])

  const logoQualifies = settings?.documentLogo?.qualifies === true

  return (
    <section className="space-y-4 rounded-none border bg-card/30 p-5 shadow-sm">
      <div className="space-y-1">
        <h2 className="text-lg font-semibold">{t('sales.settings.quoteCustomer.title', 'Quote customer experience')}</h2>
        <p className="text-sm text-muted-foreground">
          {t('sales.settings.quoteCustomer.description', 'Control what customers see when they open a quote and whether their views are recorded.')}
        </p>
      </div>
      {loading || features.loading ? (
        <LoadingMessage label={t('sales.settings.quoteCustomer.loading', 'Loading quote customer settings…')} />
      ) : needsOrganization ? (
        <Alert status="information">
          {t('sales.settings.quoteCustomer.selectOrganization', 'Select a single organization to configure the quote customer experience.')}
        </Alert>
      ) : error || !settings ? (
        <ErrorMessage label={error ?? t('sales.settings.quoteCustomer.errors.load', 'Failed to load the quote customer settings.')} />
      ) : (
        <>
          <Alert status="information">
            <span className="block space-y-1">
              <span className="block">
                {t('sales.settings.quoteCustomer.controllerHint', 'Your organization is the controller of this data: it decides whether recording customer views is lawful and how customers are informed. This setting is not legal advice.')}
              </span>
              <span className="block">
                {t('sales.settings.quoteCustomer.disableHint', 'Switching recording off stops new visits immediately. Existing view data is kept until the retention period removes it.')}
              </span>
            </span>
          </Alert>
          {readOnly ? (
            <p className="text-sm text-muted-foreground">
              {t('sales.settings.quoteCustomer.readOnlyHint', 'Only users with the "Manage quote view tracking and erase view data" permission can change view recording, retention and the privacy policy link.')}
            </p>
          ) : null}
          <CrudForm<QuoteCustomerFormValues>
            key={settings.updatedAt ?? 'defaults'}
            embedded
            schema={formSchema}
            fields={fields}
            initialValues={initialValues}
            optimisticLockUpdatedAt={settings.updatedAt}
            submitLabel={t('sales.settings.quoteCustomer.save', 'Save settings')}
            onSubmit={handleSubmit}
          />
          <div className="space-y-1 text-sm">
            <p className="text-muted-foreground">
              {t('sales.settings.quoteCustomer.logoHint', 'Customer documents show the organization logo only when it is a public https:// URL.')}
            </p>
            <p>
              {logoQualifies
                ? t('sales.settings.quoteCustomer.logoQualifies', 'The current organization logo qualifies and is shown on quotes.')
                : t('sales.settings.quoteCustomer.logoNotQualifies', 'Quotes show your organization logo only when it is set in Branding as a public https:// URL. An uploaded logo file stays private and is not shown to customers.')}
            </p>
          </div>
        </>
      )}
    </section>
  )
}

export default QuoteCustomerSettings
