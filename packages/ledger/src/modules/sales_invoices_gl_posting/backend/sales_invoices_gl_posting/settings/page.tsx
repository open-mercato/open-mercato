'use client'

import * as React from 'react'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { CrudForm, type CrudFieldOption, type CrudFormGroup } from '@open-mercato/ui/backend/CrudForm'
import { updateCrud } from '@open-mercato/ui/backend/utils/crud'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'

const SETTINGS_API_PATH = 'sales_invoices_gl_posting/settings'
const ACCOUNT_OPTIONS_PATH = '/api/sales_invoices_gl_posting/settings/accounts'

type AccountOptionItem = { id?: unknown; number?: unknown; description?: unknown }

function formatAccountOption(item: AccountOptionItem): CrudFieldOption | null {
  const id = typeof item.id === 'string' ? item.id : null
  const number = typeof item.number === 'string' ? item.number : null
  if (!id || !number) return null
  const description = typeof item.description === 'string' && item.description.length > 0 ? item.description : null
  return { value: id, label: description ? `${number} — ${description}` : number }
}

async function loadSettingsAccountOptions(query?: string): Promise<CrudFieldOption[]> {
  const searchParams = new URLSearchParams()
  const trimmed = query?.trim()
  if (trimmed) searchParams.set('search', trimmed)
  const suffix = searchParams.toString()
  const response = await apiCall<{ items?: AccountOptionItem[] }>(
    suffix ? `${ACCOUNT_OPTIONS_PATH}?${suffix}` : ACCOUNT_OPTIONS_PATH,
    undefined,
    { fallback: { items: [] } },
  )
  const items = Array.isArray(response.result?.items) ? response.result.items : []
  return items.flatMap((item) => {
    const option = formatAccountOption(item)
    return option ? [option] : []
  })
}

async function resolveSettingsAccountLabel(id: string): Promise<string> {
  const trimmed = id.trim()
  if (!trimmed) return id
  const response = await apiCall<{ items?: AccountOptionItem[] }>(
    `${ACCOUNT_OPTIONS_PATH}?id=${encodeURIComponent(trimmed)}`,
    undefined,
    { fallback: { items: [] } },
  )
  const items = Array.isArray(response.result?.items) ? response.result.items : []
  const match = items.map(formatAccountOption).find((option): option is CrudFieldOption => option !== null && option.value === trimmed)
  return match?.label ?? id
}

type SettingsData = {
  receivableAccountId: string | null
  vatOutputAccountId: string | null
  roundingAccountId: string | null
  postingEnabled: boolean
  updatedAt: string | null
}

function readOptionalId(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

export default function SalesInvoiceGlPostingSettingsPage() {
  const t = useT()
  const scopeVersion = useOrganizationScopeVersion()
  const [settings, setSettings] = React.useState<SettingsData | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)

  React.useEffect(() => {
    let cancelled = false
    async function load() {
      setLoading(true)
      setError(null)
      const loadError = t('sales_invoices_gl_posting.settings.errors.load', 'Failed to load the settings')
      try {
        const response = await apiCall<SettingsData>(`/api/${SETTINGS_API_PATH}`)
        if (cancelled) return
        if (response.ok && response.result) {
          setSettings(response.result)
        } else {
          setError(loadError)
        }
      } catch {
        if (!cancelled) setError(loadError)
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [scopeVersion, t])

  const groups = React.useMemo<CrudFormGroup[]>(
    () => [
      {
        id: 'accounts',
        column: 1,
        title: t('sales_invoices_gl_posting.settings.form.group.accounts', 'Accounts'),
        fields: [
          {
            id: 'receivableAccountId',
            type: 'combobox',
            label: t('sales_invoices_gl_posting.settings.form.field.receivableAccount', 'Receivable account'),
            required: true,
            allowCustomValues: false,
            loadOptions: (query?: string) => loadSettingsAccountOptions(query),
            resolveLabel: resolveSettingsAccountLabel,
          },
          {
            id: 'vatOutputAccountId',
            type: 'combobox',
            label: t('sales_invoices_gl_posting.settings.form.field.vatOutputAccount', 'Output VAT account'),
            required: true,
            allowCustomValues: false,
            loadOptions: (query?: string) => loadSettingsAccountOptions(query),
            resolveLabel: resolveSettingsAccountLabel,
          },
          {
            id: 'roundingAccountId',
            type: 'combobox',
            label: t('sales_invoices_gl_posting.settings.form.field.roundingAccount', 'Rounding account'),
            helpText: t(
              'sales_invoices_gl_posting.settings.form.field.roundingAccountHelp',
              'Needed only for foreign-currency invoices that leave a rounding difference.',
            ),
            allowCustomValues: false,
            loadOptions: (query?: string) => loadSettingsAccountOptions(query),
            resolveLabel: resolveSettingsAccountLabel,
          },
        ],
      },
      {
        id: 'posting',
        column: 1,
        title: t('sales_invoices_gl_posting.settings.form.group.posting', 'Posting'),
        fields: [
          {
            id: 'postingEnabled',
            type: 'checkbox',
            label: t(
              'sales_invoices_gl_posting.settings.form.field.postingEnabled',
              'Post sales invoices of this organization to the ledger',
            ),
            helpText: t(
              'sales_invoices_gl_posting.settings.form.field.postingEnabledHelp',
              'Leave this off for an organization whose invoices are issued and booked in another system and imported here.',
            ),
          },
        ],
      },
    ],
    [t],
  )

  if (loading) {
    return (
      <Page>
        <PageBody>
          <LoadingMessage label={t('sales_invoices_gl_posting.settings.loading', 'Loading settings…')} />
        </PageBody>
      </Page>
    )
  }

  if (error || !settings) {
    return (
      <Page>
        <PageBody>
          <ErrorMessage label={error ?? t('sales_invoices_gl_posting.settings.errors.load', 'Failed to load the settings')} />
        </PageBody>
      </Page>
    )
  }

  return (
    <Page>
      <PageBody>
        <CrudForm
          title={t('sales_invoices_gl_posting.settings.page.title', 'Sales invoice posting settings')}
          titleHeadingLevel={1}
          fields={[]}
          groups={groups}
          optimisticLockUpdatedAt={settings.updatedAt}
          initialValues={{
            receivableAccountId: settings.receivableAccountId ?? '',
            vatOutputAccountId: settings.vatOutputAccountId ?? '',
            roundingAccountId: settings.roundingAccountId ?? '',
            postingEnabled: settings.postingEnabled,
          }}
          submitLabel={t('sales_invoices_gl_posting.settings.form.action.save', 'Save settings')}
          onSubmit={async (values) => {
            const payload = {
              receivableAccountId: String(values.receivableAccountId || ''),
              vatOutputAccountId: String(values.vatOutputAccountId || ''),
              roundingAccountId: readOptionalId(values.roundingAccountId),
              postingEnabled: values.postingEnabled === true,
              updatedAt: settings.updatedAt,
            }
            const response = await updateCrud<SettingsData>(SETTINGS_API_PATH, payload)
            if (response.result) setSettings(response.result)
            flash(t('sales_invoices_gl_posting.settings.flash.saved', 'Settings saved'), 'success')
          }}
        />
      </PageBody>
    </Page>
  )
}
