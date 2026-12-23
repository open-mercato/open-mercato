"use client"

import * as React from 'react'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { CrudForm, type CrudCustomFieldRenderProps, type CrudField, type CrudFormGroup, type CrudFormGroupComponentProps } from '@open-mercato/ui/backend/CrudForm'
import { LookupSelect, type LookupSelectItem } from '@open-mercato/ui/backend/inputs'
import { Input } from '@open-mercato/ui/primitives/input'
import { EmailInput } from '@open-mercato/ui/primitives/email-input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { LinkButton } from '@open-mercato/ui/primitives/link-button'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { SwitchField } from '@open-mercato/ui/primitives/switch-field'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@open-mercato/ui/primitives/dialog'
import { createCrud } from '@open-mercato/ui/backend/utils/crud'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { collectCustomFieldValues } from '@open-mercato/ui/backend/utils/customFieldValues'
import { createCrudFormError, normalizeCrudServerError } from '@open-mercato/ui/backend/utils/serverErrors'
import { withErrorFocusTarget } from '@open-mercato/ui/backend/utils/useRevealError'
import {
  AddressCustomFieldEditor,
  getAddressCustomFieldErrors,
  useAddressCustomFields,
  validateAddressCustomFields,
  type AddressCustomFieldStructure,
} from '@open-mercato/ui/backend/detail/AddressCustomFields'
import { RecurrenceFields, createRecurrenceDraft, resolveRecurrenceDraft, type RecurrenceDraft } from './RecurrenceFields'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { hasFeature } from '@open-mercato/shared/security/features'
import { E } from '#generated/entities.ids.generated'
import {
  DictionaryEntrySelect,
  type DictionaryOption,
  type DictionarySelectLabels,
} from '@open-mercato/core/modules/dictionaries/components/DictionaryEntrySelect'
import { Building2, Mail, Plus, Store, UserRound } from 'lucide-react'
import { useEmailDuplicateCheck } from '@open-mercato/core/modules/customers/backend/hooks/useEmailDuplicateCheck'
import { useCurrencyDictionary } from '@open-mercato/core/modules/customers/components/detail/hooks/useCurrencyDictionary'
import { useModuleEnabled } from '@open-mercato/ui/backend/modules/useModuleEnabled'
import {
  buildCompanyPayload,
  buildPersonPayload,
  createCompanyFormFields,
  createCompanyFormGroups,
  createCompanyFormSchema,
  createPersonFormFields,
  createPersonFormGroups,
  createPersonFormSchema,
  type CompanyFormValues,
  type PersonFormValues,
} from '@open-mercato/core/modules/customers/components/formConfig'
import { useOrganizationScopeDetail, useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import {
  formatAddressString,
  type AddressFormatStrategy,
  type AddressValue,
} from '@open-mercato/core/modules/customers/utils/addressFormat'
import { AddressEditor, type AddressEditorDraft } from '@open-mercato/core/modules/customers/components/AddressEditor'
import { extensionPoints as customersExtensionPoints } from '@open-mercato/core/modules/customers/extension-points'
import { crudFormExtensionSpotId } from '@open-mercato/shared/modules/widgets/extension-points'
import { useSalesChannelsEnabled } from '../useSalesChannelsEnabled'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { SalesOrderDraftLines, createSalesOrderLineDraft, type SalesOrderLineDraft } from './SalesOrderDraftLines'
import { SalesDocumentNoteField } from './SalesDocumentNoteField'
import { normalizeAddressDraft } from './normalizeAddressDraft'
import { asAddressValues, selectAddressValuesForCopy } from './addressCustomValueClient'

const logger = createLogger('sales')

// Before this change, `CrudForm` auto-derived its injection spot id from
// `entityIds[0]`, which held the Customers entity ID.
// Declaring `injectionSpotId` below on the two quick-create dialogs replaces
// that auto-derived id with the customers module's declared host — bridge the
// legacy one for one minor version per BACKWARD_COMPATIBILITY.md §6.
const CUSTOMER_QUICK_CREATE_LEGACY_INJECTION_SPOT_ID = crudFormExtensionSpotId('customers.customer_entity')

type DocumentKind = 'quote' | 'order'

type AddressDraft = AddressEditorDraft
type AddressValues = Record<string, unknown>

type CustomerOption = {
  id: string
  label: string
  subtitle?: string | null
  kind: 'person' | 'company'
  primaryEmail?: string | null
}

type ChannelOption = { id: string; label: string }

type AddressOption = {
  id: string
  label: string
  summary: string
  name?: string | null
  isPrimary: boolean
  value: AddressValue
  customValues?: AddressValues | null
}

export type SalesDocumentFormValues = {
  documentKind: DocumentKind
  documentNumber?: string
  currencyCode: string
  channelId?: string | null
  customerEntityId?: string | null
  customerDisplayName?: string | null
  customerEmail?: string | null
  shippingAddressId?: string | null
  billingAddressId?: string | null
  useCustomShipping?: boolean
  useCustomBilling?: boolean
  sameAsShipping?: boolean
  saveShippingAddress?: boolean
  saveBillingAddress?: boolean
  shippingAddressDraft?: AddressDraft
  billingAddressDraft?: AddressDraft
  shippingAddressCustomValues?: AddressValues
  billingAddressCustomValues?: AddressValues
  comments?: string | null
  lines?: SalesOrderLineDraft[]
  recurrence?: RecurrenceDraft
} & Record<string, unknown>

type InboxPreFill = {
  creationKey?: string
  beforeCreate?: () => Promise<void>
  createFailed?: (error: unknown) => Promise<void>
  customerEntityId?: string
  currencyCode?: string
  channelId?: string
  comments?: string
  lineItems?: Record<string, unknown>[]
}

type SalesDocumentFormProps = {
  onCreated: (params: { id: string; kind: DocumentKind }) => void
  isSubmitting?: boolean
  initialKind?: DocumentKind
  inboxPreFill?: InboxPreFill
}

type Translator = (key: string, fallback?: string, params?: Record<string, string | number>) => string

type QuickCreatePayload = {
  id: string
  kind: 'person' | 'company'
  email?: string | null
  label: string
  subtitle?: string | null
}

type CustomerQuickCreateProps = {
  t: Translator
  onCreated: (payload: QuickCreatePayload) => void
}

function CustomerQuickCreate({ t, onCreated }: CustomerQuickCreateProps) {
  const [menuOpen, setMenuOpen] = React.useState(false)
  const [dialog, setDialog] = React.useState<'person' | 'company' | null>(null)
  const [saving, setSaving] = React.useState(false)
  const [formError, setFormError] = React.useState<string | null>(null)
  const menuRef = React.useRef<HTMLDivElement | null>(null)
  const { organizationId } = useOrganizationScopeDetail()
  const personSchema = React.useMemo(() => createPersonFormSchema(), [])
  const personFields = React.useMemo(() => createPersonFormFields(t), [t])
  const personGroups = React.useMemo(() => createPersonFormGroups(t), [t])
  const companySchema = React.useMemo(() => createCompanyFormSchema(), [])
  const companyFields = React.useMemo(() => createCompanyFormFields(t), [t])
  const companyGroups = React.useMemo(() => createCompanyFormGroups(t), [t])

  React.useEffect(() => {
    if (!menuOpen) return
    const handleClick = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [menuOpen])

  const closeDialog = React.useCallback(() => {
    setDialog(null)
    setFormError(null)
    setSaving(false)
  }, [])

  const handlePersonCreate = React.useCallback(
    async (values: PersonFormValues) => {
      setSaving(true)
      try {
        const addresses = Array.isArray(values.addresses) ? values.addresses : []
        const payload = buildPersonPayload(values, organizationId)
        const { result } = await createCrud<{ id?: string; entityId?: string }>('customers/people', payload, {
          errorMessage: t('sales.documents.form.customer.quick.error', 'Failed to create customer.'),
        })
        const id =
          (result && typeof result.entityId === 'string' && result.entityId) ||
          (result && typeof result.id === 'string' && result.id) ||
          null
        if (!id) throw new Error('Missing customer id')
        if (addresses.length) {
          const normalize = (value?: string | null) => {
            if (typeof value !== 'string') return undefined
            const trimmed = value.trim()
            return trimmed.length ? trimmed : undefined
          }
          for (const entry of addresses) {
            const normalizedLine1 = normalize(entry.addressLine1)
            if (!normalizedLine1) continue
            const body: Record<string, unknown> = {
              entityId: id,
              ...(organizationId ? { organizationId } : {}),
              addressLine1: normalizedLine1,
              isPrimary: entry.isPrimary ?? false,
            }
            const name = normalize(entry.name)
            if (name !== undefined) body.name = name
            const purpose = normalize(entry.purpose)
            if (purpose !== undefined) body.purpose = purpose
            const line2 = normalize(entry.addressLine2)
            if (line2 !== undefined) body.addressLine2 = line2
            const buildingNumber = normalize(entry.buildingNumber)
            if (buildingNumber !== undefined) body.buildingNumber = buildingNumber
            const flatNumber = normalize(entry.flatNumber)
            if (flatNumber !== undefined) body.flatNumber = flatNumber
            const city = normalize(entry.city)
            if (city !== undefined) body.city = city
            const region = normalize(entry.region)
            if (region !== undefined) body.region = region
            const postalCode = normalize(entry.postalCode)
            if (postalCode !== undefined) body.postalCode = postalCode
            const country = normalize(entry.country)
            if (country !== undefined) body.country = country.toUpperCase()
            if (typeof entry.latitude === 'number') body.latitude = entry.latitude
            if (typeof entry.longitude === 'number') body.longitude = entry.longitude
            try {
              await createCrud('customers/addresses', body)
            } catch (addressErr) {
              const message =
                (addressErr instanceof Error && addressErr.message ? addressErr.message : null) ||
                t('customers.people.detail.addresses.error')
              flash(message, 'error')
            }
          }
        }
        const displayName =
          typeof values.displayName === 'string' && values.displayName.trim().length
            ? values.displayName.trim()
            : t('customers.people.form.displayName.placeholder', 'New person')
        flash(t('sales.documents.form.customer.quick.personSuccess', 'Customer created.'), 'success')
        onCreated({
          id,
          kind: 'person',
          email: typeof values.primaryEmail === 'string' ? values.primaryEmail : null,
          label: displayName,
          subtitle: typeof values.primaryEmail === 'string' ? values.primaryEmail : null,
        })
        closeDialog()
      } catch (err) {
        logger.error('sales.documents.quickCreate.person', { err })
        const message =
          err instanceof Error && err.message
            ? err.message
            : t('sales.documents.form.customer.quick.error', 'Failed to create customer.')
        setFormError(message)
        throw err
      } finally {
        setSaving(false)
      }
    },
    [closeDialog, onCreated, organizationId, t],
  )

  const handleCompanyCreate = React.useCallback(
    async (values: CompanyFormValues) => {
      setSaving(true)
      try {
        const payload = buildCompanyPayload(values, organizationId)
        const { result } = await createCrud<{ id?: string; entityId?: string }>('customers/companies', payload, {
          errorMessage: t('sales.documents.form.customer.quick.error', 'Failed to create customer.'),
        })
        const id =
          (result && typeof result.entityId === 'string' && result.entityId) ||
          (result && typeof result.id === 'string' && result.id) ||
          null
        if (!id) throw new Error('Missing customer id')
        const displayName =
          typeof values.displayName === 'string' && values.displayName.trim().length
            ? values.displayName.trim()
            : t('customers.companies.form.displayName.placeholder', 'New company')
        const email = typeof values.primaryEmail === 'string' ? values.primaryEmail : null
        const domain =
          typeof values.domain === 'string' && values.domain.trim().length ? values.domain.trim() : null
        flash(t('sales.documents.form.customer.quick.companySuccess', 'Customer created.'), 'success')
        onCreated({
          id,
          kind: 'company',
          email,
          label: displayName,
          subtitle: domain || email || null,
        })
        closeDialog()
      } catch (err) {
        logger.error('sales.documents.quickCreate.company', { err })
        const message =
          err instanceof Error && err.message
            ? err.message
            : t('sales.documents.form.customer.quick.error', 'Failed to create customer.')
        setFormError(message)
        throw err
      } finally {
        setSaving(false)
      }
    },
    [closeDialog, onCreated, organizationId, t],
  )

  const renderMenu = () => (
    <div className="absolute right-0 z-dropdown mt-2 w-48 rounded border bg-popover p-1 shadow-lg">
      <button
        type="button"
        className="flex w-full items-center gap-2 rounded px-2 py-2 text-sm hover:bg-muted"
        onClick={() => {
          setDialog('person')
          setMenuOpen(false)
          setFormError(null)
        }}
      >
        <UserRound className="h-4 w-4 text-muted-foreground" />
        {t('sales.documents.form.customer.addPerson', 'Create person')}
      </button>
      <button
        type="button"
        className="flex w-full items-center gap-2 rounded px-2 py-2 text-sm hover:bg-muted"
        onClick={() => {
          setDialog('company')
          setMenuOpen(false)
          setFormError(null)
        }}
      >
        <Building2 className="h-4 w-4 text-muted-foreground" />
        {t('sales.documents.form.customer.addCompany', 'Create company')}
      </button>
    </div>
  )

  return (
    <div className="relative" ref={menuRef}>
      <Button
        type="button"
        variant="outline"
        className="gap-2"
        onClick={() => setMenuOpen((open) => !open)}
        aria-expanded={menuOpen}
      >
        <Plus className="h-4 w-4" />
        {t('sales.documents.form.customer.create', 'Create customer')}
      </Button>
      {menuOpen ? renderMenu() : null}

      <Dialog open={dialog === 'person'} onOpenChange={(open) => (open ? setDialog('person') : closeDialog())}>
        <DialogContent className="sm:max-w-5xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t('sales.documents.form.customer.addPerson', 'Create person')}</DialogTitle>
            <DialogDescription>
              {t('sales.documents.form.customer.quick.dialogDescription', 'Add a person without leaving this form.')}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            {formError ? <p className="text-sm text-destructive">{formError}</p> : null}
            <div
              onSubmit={(event) => {
                event.stopPropagation()
                if (typeof (event as any).nativeEvent?.stopImmediatePropagation === 'function') {
                  (event as any).nativeEvent.stopImmediatePropagation()
                }
              }}
            >
              <CrudForm<PersonFormValues>
                embedded
                fields={personFields}
                groups={personGroups}
                schema={personSchema}
                initialValues={{ addresses: [] as PersonFormValues['addresses'] }}
                submitLabel={t('common.save', 'Save')}
                cancelHref={undefined}
                onSubmit={(values) => handlePersonCreate(values)}
                injectionSpotId={customersExtensionPoints.hosts.personForm.spotId}
                legacyInjectionSpotId={CUSTOMER_QUICK_CREATE_LEGACY_INJECTION_SPOT_ID}
                entityIds={['customers:customer_entity', 'customers:customer_person_profile']}
              />
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={dialog === 'company'} onOpenChange={(open) => (open ? setDialog('company') : closeDialog())}>
        <DialogContent className="sm:max-w-5xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t('sales.documents.form.customer.addCompany', 'Create company')}</DialogTitle>
            <DialogDescription>
              {t('sales.documents.form.customer.quick.dialogDescription', 'Add a company without leaving this form.')}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            {formError ? <p className="text-sm text-destructive">{formError}</p> : null}
            <div
              onSubmit={(event) => {
                event.stopPropagation()
                if (typeof (event as any).nativeEvent?.stopImmediatePropagation === 'function') {
                  (event as any).nativeEvent.stopImmediatePropagation()
                }
              }}
            >
              <CrudForm<CompanyFormValues>
                embedded
                fields={companyFields}
                groups={companyGroups}
                schema={companySchema}
                initialValues={{ addresses: [] as CompanyFormValues['addresses'] }}
                submitLabel={t('common.save', 'Save')}
                cancelHref={undefined}
                onSubmit={(values) => handleCompanyCreate(values)}
                injectionSpotId={customersExtensionPoints.hosts.companyForm.spotId}
                legacyInjectionSpotId={CUSTOMER_QUICK_CREATE_LEGACY_INJECTION_SPOT_ID}
                entityIds={['customers:customer_entity', 'customers:customer_company_profile']}
              />
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function parseCustomerOptions(items: unknown[], kind: 'person' | 'company'): CustomerOption[] {
  const parsed: CustomerOption[] = []
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    const id = typeof record.id === 'string' ? record.id : null
    if (!id) continue
    const displayName =
      typeof record.display_name === 'string'
        ? record.display_name
        : typeof record.name === 'string'
          ? record.name
          : null
    const email = typeof record.primary_email === 'string' ? record.primary_email : null
    const domain = typeof record.primary_domain === 'string' ? record.primary_domain : null
    const label = displayName ?? (email ?? domain ?? id)
    const subtitle = kind === 'person' ? email : domain ?? email
    parsed.push({ id, label: `${label}`, subtitle, kind, primaryEmail: email })
  }
  return parsed
}

type DocumentNumberFieldProps = CrudCustomFieldRenderProps & { t: Translator }

type BillingAddressSectionFieldProps = CrudCustomFieldRenderProps & {
  t: Translator
  customersEnabled: boolean
  addressesLoading: boolean
  addressOptions: AddressOption[]
  addressFormat: AddressFormatStrategy
  addressCustomFields: AddressFieldStructures
  customFieldErrors?: Record<string, string>
  clearCustomFieldErrors: (side: 'shipping' | 'billing') => void
}

type AddressFieldStructures = {
  source: AddressCustomFieldStructure
  target: AddressCustomFieldStructure
}

function getAddressCustomDraft(
  structures: AddressFieldStructures,
  address: AddressOption | undefined,
  patch: AddressValues | undefined,
) {
  const sourceValues = selectAddressValuesForCopy(address?.customValues, structures.source, structures.target)
  const defaults = Object.fromEntries(structures.target.fields.flatMap((field) =>
    field.defaultValue !== undefined && sourceValues?.[field.id] === undefined ? [[field.id, field.defaultValue]] : [],
  ))
  const overrides = { ...defaults, ...patch }
  return {
    structure: address?.customValues && structures.source.status !== 'ready' ? structures.source : structures.target,
    values: { ...sourceValues, ...overrides },
    overrides,
    copy: sourceValues != null,
  }
}

function PrimaryAddressCustomFieldEditor({
  structures,
  address,
  patch,
  onChange,
  errors,
  disabled,
  t,
}: {
  structures: AddressFieldStructures
  address?: AddressOption
  patch?: AddressValues
  onChange: (values: AddressValues) => void
  errors?: Record<string, string>
  disabled?: boolean
  t: Translator
}) {
  const draft = getAddressCustomDraft(structures, address, patch)
  return (
    <AddressCustomFieldEditor
      structure={draft.structure}
      values={draft.values}
      onChange={(key, value) => onChange({ ...patch, [key]: value })}
      errors={errors}
      disabled={disabled}
      labels={{
        loading: t('common.loading', 'Loading…'),
        error: t('entities.customFields.errors.loadFailed', 'Failed to load field definitions'),
        retry: t('sales.documents.detail.retry', 'Try again'),
      }}
    />
  )
}

type CustomerGroupComponentProps = CrudFormGroupComponentProps & {
  t: Translator
  customersEnabled: boolean
  customers: CustomerOption[]
  setCustomers: React.Dispatch<React.SetStateAction<CustomerOption[]>>
  customerQuerySetter: React.MutableRefObject<((value: string) => void) | null>
  loadAddresses: (customerId?: string | null) => Promise<AddressOption[]>
  loadCustomers: (query?: string) => Promise<CustomerOption[]>
  fetchCustomerEmail: (id: string, kindHint?: 'person' | 'company') => Promise<string | null>
  resetAddressFormState: (updateValue: (key: string, value: unknown) => void) => void
}

function DocumentNumberField({ value, setValue, values, t }: DocumentNumberFieldProps) {
  const formValues = (values ?? {}) as Partial<SalesDocumentFormValues>
  const kind: DocumentKind = formValues.documentKind === 'order' ? 'order' : 'quote'
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const autoValueRef = React.useRef<string | null>(null)
  const lastKindRef = React.useRef<DocumentKind | null>(null)
  const requestIdRef = React.useRef(0)

  const requestNumber = React.useCallback(async () => {
    const requestId = ++requestIdRef.current
    setLoading(true)
    setError(null)
    try {
      const call = await apiCall<{ number?: string; error?: string }>('/api/sales/document-numbers', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind }),
      })
      if (requestId !== requestIdRef.current) return
      const nextNumber = typeof call.result?.number === 'string' ? call.result.number : null
      if (call.ok && nextNumber) {
        autoValueRef.current = nextNumber
        setValue(nextNumber)
      } else {
        setError(call.result?.error || t('sales.documents.form.errors.numberGenerate', 'Could not generate a document number.'))
      }
    } catch (err) {
      if (requestId !== requestIdRef.current) return
      logger.error('sales.documents.generateNumber', { err })
      setError(t('sales.documents.form.errors.numberGenerate', 'Could not generate a document number.'))
    } finally {
      if (requestId === requestIdRef.current) setLoading(false)
    }
  }, [kind, setValue, t])

  React.useLayoutEffect(() => {
    if (lastKindRef.current === kind) return
    lastKindRef.current = kind
    const current = typeof value === 'string' ? value : ''
    const wasGenerated = current === autoValueRef.current
    autoValueRef.current = null
    if (wasGenerated) setValue('')
    if (wasGenerated || !current.trim()) {
      void requestNumber()
    } else {
      requestIdRef.current += 1
      setLoading(false)
      setError(null)
    }
  }, [kind, requestNumber, setValue, value])

  return (
    <div className="space-y-2">
      <div className="flex w-full flex-col gap-2 md:flex-row md:items-center md:gap-3">
        <Input
          value={typeof value === 'string' ? value : ''}
          onChange={(event) => {
            autoValueRef.current = null
            setValue(event.target.value)
          }}
          disabled={loading}
          spellCheck={false}
          className="w-full md:flex-1"
        />
        <Button type="button" variant="outline" onClick={requestNumber} disabled={loading}>
          {loading
            ? t('sales.documents.form.numberLoading', 'Generating…')
            : t('sales.documents.form.numberRefresh', 'Generate')}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        {kind === 'order'
          ? t('sales.documents.form.numberHintOrder', 'Format applies to orders and uses the configured counter.')
          : t('sales.documents.form.numberHintQuote', 'Format applies to quotes and uses the configured counter.')}
      </p>
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </div>
  )
}

function BillingAddressSectionField({ values, setFormValue, t, customersEnabled, addressesLoading, addressOptions, addressFormat, addressCustomFields, customFieldErrors, clearCustomFieldErrors, disabled }: BillingAddressSectionFieldProps) {
  const formValues = (values ?? {}) as Partial<SalesDocumentFormValues>
  const updateValue = setFormValue ?? (() => {})
  const useCustom = formValues.useCustomBilling === true
  const selectedId = typeof formValues.billingAddressId === 'string' ? formValues.billingAddressId : ''
  const draft = (formValues.billingAddressDraft ?? {}) as AddressDraft
  const customerRequired = !customersEnabled || !formValues.customerEntityId
  const sameAsShipping = formValues.sameAsShipping !== false
  const shippingId = typeof formValues.shippingAddressId === 'string' ? formValues.shippingAddressId : null
  const shippingDraft = (formValues.shippingAddressDraft ?? {}) as AddressDraft
  const shippingDraftKey = JSON.stringify(shippingDraft)
  const billingDraftKey = JSON.stringify(draft)
  const useCustomShipping = formValues.useCustomShipping === true
  const selectedAddress = useCustom ? undefined : addressOptions.find((address) => address.id === selectedId)
  const title = t('sales.documents.form.billing.title', 'Billing address')
  const customEditor = useCustom || selectedAddress ? (
    <PrimaryAddressCustomFieldEditor
      key={useCustom ? 'manual' : selectedAddress?.id}
      structures={addressCustomFields}
      address={selectedAddress}
      patch={formValues.billingAddressCustomValues}
      onChange={(next) => {
        updateValue('billingAddressCustomValues', next)
        clearCustomFieldErrors('billing')
      }}
      errors={customFieldErrors}
      disabled={disabled}
      t={t}
    />
  ) : null

  React.useEffect(() => {
    if (!sameAsShipping) return
    if ((formValues.billingAddressId ?? null) !== shippingId) {
      updateValue('billingAddressId', shippingId)
    }
    if (useCustomShipping !== (formValues.useCustomBilling === true)) {
      updateValue('useCustomBilling', useCustomShipping)
    }
    if (useCustomShipping && shippingDraftKey !== billingDraftKey) {
      updateValue('billingAddressDraft', shippingDraft)
    }
  }, [
    billingDraftKey,
    sameAsShipping,
    updateValue,
    shippingDraft,
    shippingDraftKey,
    shippingId,
    useCustomShipping,
    formValues.billingAddressId,
    formValues.useCustomBilling,
  ])

  return (
    <div className="space-y-3" role="group" aria-label={title}>
      <div className="flex flex-col gap-1 md:flex-row md:items-center md:justify-between">
        <div>
          <p className="text-base font-semibold">
            {title}
          </p>
          <p className="text-xs text-muted-foreground">
            {sameAsShipping
              ? t('sales.documents.form.address.sameAsShippingHint', 'Billing will mirror the shipping address. Uncheck to edit.')
              : t('sales.documents.form.billing.hint', 'Select an address or define a new one.')}
          </p>
        </div>
        <SwitchField
          label={t('sales.documents.form.address.sameAsShipping', 'Same as shipping')}
          flip
          checked={sameAsShipping}
          onCheckedChange={(checked) => {
            updateValue('sameAsShipping', checked)
            updateValue('billingAddressCustomValues', formValues.shippingAddressCustomValues)
            clearCustomFieldErrors('billing')
            if (checked) {
              updateValue('useCustomBilling', useCustomShipping)
              updateValue('billingAddressId', shippingId)
              updateValue('billingAddressDraft', shippingDraft)
            }
          }}
        />
      </div>

      {!sameAsShipping ? (
        <>
          {!useCustom ? (
            <Select
              value={selectedId || undefined}
              onValueChange={(value) => {
                updateValue('billingAddressId', value || null)
                updateValue('billingAddressCustomValues', undefined)
                clearCustomFieldErrors('billing')
              }}
              disabled={addressesLoading || customerRequired}
            >
              <SelectTrigger>
                <SelectValue
                  placeholder={
                    addressesLoading
                      ? t('sales.documents.form.address.loading', 'Loading addresses…')
                      : t('sales.documents.form.address.placeholder', 'Select address')
                  }
                />
              </SelectTrigger>
              <SelectContent>
                {addressOptions.map((addr) => {
                  const optionLabel = addr.summary ? `${addr.label} — ${addr.summary}` : addr.label
                  return (
                    <SelectItem key={addr.id} value={addr.id}>{optionLabel}</SelectItem>
                  )
                })}
              </SelectContent>
            </Select>
          ) : null}

          <SwitchField
            label={t('sales.documents.form.shipping.custom', 'Define new address')}
            flip
            checked={useCustom}
            onCheckedChange={(checked) => {
              updateValue('useCustomBilling', checked)
              updateValue('billingAddressCustomValues', undefined)
              clearCustomFieldErrors('billing')
            }}
            disabled={false}
          />

          {useCustom ? (
            <div className="space-y-3">
              <AddressEditor
                value={draft}
                format={addressFormat}
                t={t}
                onChange={(next) => updateValue('billingAddressDraft', next)}
                hidePrimaryToggle
                showPhoneField
                showTaxIdField
                addressTypesEnabled={customersEnabled}
              >
                {customEditor}
              </AddressEditor>
              {customersEnabled ? <SwitchField
                containerClassName="col-span-2"
                label={t('sales.documents.form.address.saveToCustomer', 'Save this address to the customer')}
                flip
                checked={formValues.saveBillingAddress === true}
                onCheckedChange={(checked) => updateValue('saveBillingAddress', checked)}
              /> : null}
            </div>
          ) : customEditor}
        </>
      ) : null}
    </div>
  )
}

function CustomerGroupComponent({ values, setValue, t, customersEnabled, customers, setCustomers, customerQuerySetter, loadAddresses, loadCustomers, fetchCustomerEmail, resetAddressFormState }: CustomerGroupComponentProps) {
  const emailValue = typeof values.customerEmail === 'string' ? values.customerEmail : ''
  const emailFieldId = React.useId()
  const nameFieldId = React.useId()
  // The e-mail the form filled in from the picked customer. Clearing that customer takes
  // it away again, so the duplicate check does not offer the customer the user just removed.
  const autoFilledEmailRef = React.useRef<string | null>(null)
  const { duplicate, checking } = useEmailDuplicateCheck(emailValue, {
    disabled: !customersEnabled,
    debounceMs: 400,
    matchMode: 'prefix',
  })
  return (
    <div className="space-y-4">
      {customersEnabled && <div className="space-y-3">
        <LookupSelect
          value={typeof values.customerEntityId === 'string' ? values.customerEntityId : null}
          onChange={(next) => {
            if (next !== values.customerEntityId) {
              resetAddressFormState(setValue)
            }
            setValue('customerEntityId', next)
            if (!next) {
              if (autoFilledEmailRef.current && autoFilledEmailRef.current === values.customerEmail) {
                setValue('customerEmail', '')
              }
              autoFilledEmailRef.current = null
            }
            loadAddresses(next).then((addrs) => {
              const primary = addrs.find((addr) => addr.isPrimary)
              if (primary) {
                setValue('shippingAddressId', primary.id)
              }
            }).catch((err) => { logger.error('sales.documents.autoSelectAddress', { err }) })
            if (next) {
              const match = customers.find((entry) => entry.id === next)
              const possibleEmail =
                typeof match?.primaryEmail === 'string' && match.primaryEmail.length
                  ? match.primaryEmail
                  : null
              if (possibleEmail) {
                autoFilledEmailRef.current = possibleEmail
                setValue('customerEmail', possibleEmail)
              } else {
                fetchCustomerEmail(next, match?.kind)
                  .then((email) => {
                    if (email) {
                      autoFilledEmailRef.current = email
                      setValue('customerEmail', email)
                    }
                  })
                  .catch(() => {})
              }
            }
          }}
          fetchItems={async (query) => {
            const options = await loadCustomers(query)
            return options.map<LookupSelectItem>((opt) => ({
              id: opt.id,
              title: opt.label,
              subtitle: opt.subtitle ?? undefined,
              icon:
                opt.kind === 'person' ? (
                  <UserRound className="h-5 w-5 text-muted-foreground" />
                ) : (
                  <Building2 className="h-5 w-5 text-muted-foreground" />
                ),
            }))
          }}
          actionSlot={
            <CustomerQuickCreate
              t={t}
              onCreated={({ id, email, label, kind, subtitle }) => {
                // Seed the search box with the new customer's display name so it renders immediately
                customerQuerySetter.current?.(label)
                setCustomers((prev) => {
                  const exists = prev.some((entry) => entry.id === id)
                  if (exists) return prev
                  const next: CustomerOption = {
                    id,
                    label,
                    subtitle: subtitle ?? undefined,
                    kind,
                    primaryEmail: email ?? null,
                  }
                  return [next, ...prev]
                })
                setValue('customerEntityId', id)
                resetAddressFormState(setValue)
                loadAddresses(id).then((addrs) => {
                  const primary = addrs.find((addr) => addr.isPrimary)
                  if (primary) {
                    setValue('shippingAddressId', primary.id)
                  }
                }).catch((err) => { logger.error('sales.documents.autoSelectAddress', { err }) })
                if (email && !values.customerEmail) {
                  autoFilledEmailRef.current = email
                  setValue('customerEmail', email)
                }
              }}
            />
          }
          onReady={({ setQuery }) => {
            customerQuerySetter.current = setQuery
          }}
          searchPlaceholder={t('sales.documents.form.customer.placeholder', 'Search customers…')}
          loadingLabel={t('sales.documents.form.customer.loading', 'Loading customers…')}
          emptyLabel={t('sales.documents.form.customer.empty', 'No customers found.')}
          selectedHintLabel={(id) => t('sales.documents.form.customer.selected', 'Selected customer: {{id}}', { id })}
        />
      </div>}
      {!customersEnabled ? (
        <div className="space-y-2">
          <Label htmlFor={nameFieldId}>{t('sales.documents.detail.customer', 'Customer')}</Label>
          <Input
            id={nameFieldId}
            value={typeof values.customerDisplayName === 'string' ? values.customerDisplayName : ''}
            onChange={(event) => setValue('customerDisplayName', event.target.value)}
          />
        </div>
      ) : null}
      <div className="space-y-2">
        <Label htmlFor={emailFieldId}>{t('sales.documents.form.email.label', 'Send to')}</Label>
        <EmailInput
          id={emailFieldId}
          value={emailValue}
          onChange={(event) => setValue('customerEmail', event.target.value)}
          placeholder={t('sales.documents.form.email.placeholder', 'Email used for the document')}
          spellCheck={false}
        />
        {duplicate && !values.customerEntityId ? (
          <Alert
            status="information"
            style="lighter"
            size="sm"
            action={
              <LinkButton
                type="button"
                onClick={() => {
                  setValue('customerEntityId', duplicate.id)
                  resetAddressFormState(setValue)
                  loadAddresses(duplicate.id)
                }}
              >
                {t('sales.documents.form.email.useCustomer', 'Use this customer')}
              </LinkButton>
            }
          >
            {t('sales.documents.form.email.knownCustomer', 'This e-mail belongs to {{name}}.', { name: duplicate.displayName })}
          </Alert>
        ) : null}
        {!duplicate && checking && !values.customerEntityId ? (
          <p className="text-xs text-muted-foreground">{t('customers.people.form.emailChecking')}</p>
        ) : null}
      </div>
    </div>
  )
}

export function SalesDocumentForm(props: SalesDocumentFormProps) {
  const scopeVersion = useOrganizationScopeVersion()
  return <ScopedSalesDocumentForm key={scopeVersion} {...props} />
}

function ScopedSalesDocumentForm({ onCreated, isSubmitting = false, initialKind, inboxPreFill }: SalesDocumentFormProps) {
  const t = useT()
  const { payload: backendChrome, isReady: backendChromeReady } = useBackendChrome()
  const canEditDocumentNumber = backendChromeReady && hasFeature(backendChrome?.grantedFeatures, 'sales.documents.number.edit')
  const { organizationId, tenantId } = useOrganizationScopeDetail()
  const { enabled: channelsEnabled } = useSalesChannelsEnabled()
  const customersEnabled = useModuleEnabled('customers') === true
  const [customers, setCustomers] = React.useState<CustomerOption[]>([])
  const [customerLoading, setCustomerLoading] = React.useState(false)
  const [channels, setChannels] = React.useState<ChannelOption[]>([])
  const [channelLoading, setChannelLoading] = React.useState(false)
  const [addressOptions, setAddressOptions] = React.useState<AddressOption[]>([])
  const targetAddressFields = useAddressCustomFields(E.sales.sales_document_address)
  const sourceAddressFields = useAddressCustomFields(
    'customers:customer_address',
    customersEnabled && addressOptions.some((address) => address.customValues != null),
  )
  const addressCustomFields = React.useMemo(
    () => ({ source: sourceAddressFields, target: targetAddressFields }),
    [sourceAddressFields, targetAddressFields],
  )
  const [addressFieldErrors, setAddressFieldErrors] = React.useState<Partial<Record<'shipping' | 'billing', Record<string, string>>>>({})
  const clearAddressFieldErrors = React.useCallback((side: 'shipping' | 'billing') => {
    setAddressFieldErrors((previous) => previous[side] ? { ...previous, [side]: undefined } : previous)
  }, [])
  const [addressesLoading, setAddressesLoading] = React.useState(false)
  const [addressesError, setAddressesError] = React.useState<string | null>(null)
  const [addressFormat, setAddressFormat] = React.useState<AddressFormatStrategy>('line_first')
  const [defaultCurrency, setDefaultCurrency] = React.useState<string>('USD')
  const linesErrorRef = React.useRef<HTMLParagraphElement>(null)
  const addressRequestRef = React.useRef(0)
  const addressAbortRef = React.useRef<AbortController | null>(null)
  const addressTimeoutRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const customerQuerySetter = React.useRef<((value: string) => void) | null>(null)
  const currencyLabels = React.useMemo<DictionarySelectLabels>(() => ({
    placeholder: t('sales.documents.form.currency.placeholder', 'Select currency'),
    addLabel: t('sales.documents.form.currency.add', 'Add currency'),
    addPrompt: t('sales.documents.form.currency.prompt', 'Currency code'),
    dialogTitle: t('sales.documents.form.currency.dialogTitle', 'Add currency'),
    valueLabel: t('sales.documents.form.currency.valueLabel', 'Currency code'),
    valuePlaceholder: t('sales.documents.form.currency.valuePlaceholder', 'e.g. USD'),
    labelLabel: t('sales.documents.form.currency.labelLabel', 'Label'),
    labelPlaceholder: t('sales.documents.form.currency.labelPlaceholder', 'Display name'),
    emptyError: t('sales.documents.form.currency.emptyError', 'Currency code is required'),
    cancelLabel: t('sales.documents.form.currency.cancel', 'Cancel'),
    saveLabel: t('sales.documents.form.currency.save', 'Save'),
    saveShortcutHint: '⌘/Ctrl + Enter',
    successCreateLabel: t('sales.documents.form.currency.created', 'Currency saved.'),
    errorLoad: t('sales.documents.form.currency.errorLoad', 'Failed to load currencies.'),
    errorSave: t('sales.documents.form.currency.errorSave', 'Failed to save currency.'),
    loadingLabel: t('sales.documents.form.currency.loading', 'Loading currencies…'),
    manageTitle: t('sales.documents.form.currency.manage', 'Manage currency dictionary'),
  }), [t])
  const { data: currencyDictionary, refetch: refetchCurrencyDictionary } = useCurrencyDictionary(customersEnabled)

  const fetchCurrencyOptions = React.useCallback(async (): Promise<DictionaryOption[]> => {
    try {
      const source = currencyDictionary ?? (await refetchCurrencyDictionary())
      if (source && Array.isArray(source.entries)) {
        return source.entries.map((entry) => ({
          value: entry.value,
          label: entry.label,
          color: entry.color ?? null,
          icon: entry.icon ?? null,
        }))
      }
      return []
    } catch (err) {
      logger.error('sales.documents.currency', { err })
      return []
    }
  }, [currencyDictionary, refetchCurrencyDictionary])

  const loadCustomers = React.useCallback(async (query?: string) => {
    if (!customersEnabled) return []
    setCustomerLoading(true)
    try {
      const params = new URLSearchParams({ page: '1', pageSize: '20' })
      if (query && query.trim().length) params.set('search', query.trim())
      const [people, companies] = await Promise.all([
        apiCall<{ items?: unknown[] }>(`/api/customers/people?${params.toString()}`),
        apiCall<{ items?: unknown[] }>(`/api/customers/companies?${params.toString()}`),
      ])
      const peopleItems = Array.isArray(people.result?.items) ? people.result?.items ?? [] : []
      const companyItems = Array.isArray(companies.result?.items) ? companies.result?.items ?? [] : []
      const merged = [...parseCustomerOptions(peopleItems, 'person'), ...parseCustomerOptions(companyItems, 'company')]
      setCustomers(merged)
      return merged
    } catch (err) {
      logger.error('sales.documents.loadCustomers', { err })
      flash(t('sales.documents.form.errors.customers', 'Failed to load customers.'), 'error')
      return []
    } finally {
      setCustomerLoading(false)
    }
  }, [customersEnabled, t])

  const fetchCustomerEmail = React.useCallback(
    async (id: string, kindHint?: 'person' | 'company'): Promise<string | null> => {
      if (!customersEnabled) return null
      try {
        const kind = kindHint ?? customers.find((item) => item.id === id)?.kind ?? null
        const endpoint = kind === 'company' ? '/api/customers/companies' : '/api/customers/people'
        const params = new URLSearchParams({ id, pageSize: '1', page: '1' })
        const call = await apiCall<{ items?: Array<Record<string, unknown>> }>(`${endpoint}?${params.toString()}`)
        if (!call.ok || !Array.isArray(call.result?.items) || !call.result.items.length) return null
        const item = call.result.items[0]
        const email =
          (typeof item?.primary_email === 'string' && item.primary_email) ||
          (typeof (item as any)?.primaryEmail === 'string' && (item as any).primaryEmail) ||
          null
        if (email) {
          setCustomers((prev) =>
            prev.map((entry) => (entry.id === id ? { ...entry, primaryEmail: email } : entry))
          )
        }
        return email ?? null
      } catch (err) {
        logger.error('sales.documents.fetchCustomerEmail', { err })
        return null
      }
    },
    [customers, customersEnabled],
  )

  const loadChannels = React.useCallback(async (query?: string) => {
    setChannelLoading(true)
    try {
      const params = new URLSearchParams({ page: '1', pageSize: '20' })
      if (query && query.trim().length) params.set('search', query.trim())
      const call = await apiCall<{ items?: Array<{ id?: string; name?: string; code?: string | null }> }>(
        `/api/sales/channels?${params.toString()}`
      )
      if (call.ok && Array.isArray(call.result?.items)) {
        const options = call.result.items
          .map((item) => {
            const id = typeof item?.id === 'string' ? item.id : null
            if (!id) return null
            const label = typeof item?.name === 'string' && item.name.trim().length ? item.name : id
            const code = typeof item?.code === 'string' && item.code.trim().length ? item.code : null
            return { id, label: code ? `${label} (${code})` : label }
          })
          .filter((opt): opt is ChannelOption => !!opt)
        if (!query) setChannels(options)
        return options
      } else {
        setChannels([])
        return []
      }
    } catch (err) {
      logger.error('sales.documents.loadChannels', { err })
      setChannels([])
      return []
    } finally {
      setChannelLoading(false)
    }
  }, [])

  const loadDefaultCurrency = React.useCallback(async () => {
    try {
      const call = await apiCall<{ items?: Array<{ currency_code?: string | null }> }>(
        '/api/catalog/price-kinds?isPromotion=false&isActive=true&pageSize=1'
      )
      if (call.ok && Array.isArray(call.result?.items) && call.result.items.length) {
        const code = call.result.items[0]?.currency_code
        if (typeof code === 'string' && code.trim().length) {
          setDefaultCurrency(code.trim().toUpperCase())
        }
      }
    } catch (err) {
      logger.error('sales.documents.loadDefaultCurrency', { err })
    }
  }, [])

  const loadAddresses = React.useCallback(async (customerId?: string | null): Promise<AddressOption[]> => {
    addressRequestRef.current += 1
    const requestId = addressRequestRef.current

    if (addressTimeoutRef.current) {
      clearTimeout(addressTimeoutRef.current)
      addressTimeoutRef.current = null
    }
    if (addressAbortRef.current) {
      addressAbortRef.current.abort()
      addressAbortRef.current = null
    }

    if (!customersEnabled || !customerId) {
      setAddressesError(null)
      setAddressOptions([])
      setAddressesLoading(false)
      return []
    }
    setAddressesLoading(true)
    setAddressesError(null)
    setAddressOptions([])
    const controller = new AbortController()
    addressAbortRef.current = controller
    const timeout = setTimeout(() => controller.abort(), 12_000)
    addressTimeoutRef.current = timeout
    try {
      const params = new URLSearchParams({ page: '1', pageSize: '50', entityId: customerId })
      const call = await apiCall<{ items?: Array<Record<string, unknown>> }>(
        `/api/customers/addresses?${params.toString()}`,
        { signal: controller.signal },
        { fallback: { items: [] } }
      )
      if (call.ok && Array.isArray(call.result?.items)) {
        const options = call.result.items.reduce<AddressOption[]>((acc, item) => {
          const id = typeof item.id === 'string' ? item.id : null
          if (!id) return acc
          const value: AddressValue = {
            addressLine1: typeof item.address_line1 === 'string' ? item.address_line1 : null,
            addressLine2: typeof item.address_line2 === 'string' ? item.address_line2 : null,
            buildingNumber: typeof item.building_number === 'string' ? item.building_number : null,
            flatNumber: typeof item.flat_number === 'string' ? item.flat_number : null,
            city: typeof item.city === 'string' ? item.city : null,
            region: typeof item.region === 'string' ? item.region : null,
            postalCode: typeof item.postal_code === 'string' ? item.postal_code : null,
            country: typeof item.country === 'string' ? item.country : null,
            companyName: typeof item.company_name === 'string' ? item.company_name : null,
          }
          const name = typeof item.name === 'string' ? item.name.trim() : ''
          const summary = formatAddressString(value, addressFormat)
          const label = name || summary || id
          const isPrimary = item.is_primary === true
          acc.push({ id, label, summary, value, name: name || null, isPrimary, customValues: asAddressValues(item.customValues) })
          return acc
        }, [])
        if (addressRequestRef.current !== requestId) return []
        setAddressOptions(options)
        return options
      } else {
        if (addressRequestRef.current === requestId) {
          setAddressOptions([])
          setAddressesError(
            t('sales.documents.detail.addresses.loadError', 'Failed to load addresses.')
          )
        }
      }
    } catch (err) {
      if ((err as DOMException)?.name !== 'AbortError') {
        logger.error('sales.documents.loadAddresses', { err })
      }
      if (addressRequestRef.current === requestId) {
        setAddressOptions([])
        if ((err as DOMException)?.name !== 'AbortError') {
          setAddressesError(
            t('sales.documents.detail.addresses.loadError', 'Failed to load addresses.')
          )
        }
      }
    } finally {
      clearTimeout(timeout)
      if (addressTimeoutRef.current === timeout) {
        addressTimeoutRef.current = null
      }
      if (addressAbortRef.current === controller) {
        addressAbortRef.current = null
      }
      if (addressRequestRef.current === requestId) {
        setAddressesLoading(false)
      }
    }
    return []
  }, [addressFormat, customersEnabled, t])

  React.useEffect(() => {
    loadCustomers().catch(() => {})
    loadChannels().catch(() => {})
    loadDefaultCurrency().catch(() => {})
  }, [loadChannels, loadCustomers, loadDefaultCurrency])

  React.useEffect(
    () => () => {
      if (addressAbortRef.current) {
        addressAbortRef.current.abort()
        addressAbortRef.current = null
      }
      if (addressTimeoutRef.current) {
        clearTimeout(addressTimeoutRef.current)
        addressTimeoutRef.current = null
      }
    },
    [],
  )

  React.useEffect(() => {
    setAddressOptions((prev) =>
      prev.map((entry) => {
        const summary = formatAddressString(entry.value, addressFormat)
        const label = (entry.name && entry.name.trim().length ? entry.name : '') || summary || entry.id
        return { ...entry, summary, label }
      }),
    )
  }, [addressFormat])

  React.useEffect(() => {
    if (!customersEnabled) return
    let cancelled = false
    async function fetchAddressFormat() {
      try {
        const call = await apiCall<{ addressFormat?: string }>('/api/customers/settings/address-format', {
          headers: { 'x-om-forbidden-redirect': '0' },
        })
        const format = typeof call.result?.addressFormat === 'string' ? call.result.addressFormat : null
        if (!cancelled && (format === 'street_first' || format === 'line_first')) {
          setAddressFormat(format)
        }
      } catch (err) {
        logger.error('sales.documents.addressFormat', { err })
      } finally {
      }
    }
    fetchAddressFormat().catch(() => {})
    return () => {
      cancelled = true
    }
  }, [customersEnabled])

  const resetAddressFormState = React.useCallback(
    (updateValue: (key: string, value: unknown) => void) => {
      updateValue('shippingAddressId', null)
      updateValue('billingAddressId', null)
      updateValue('shippingAddressDraft', undefined)
      updateValue('billingAddressDraft', undefined)
      updateValue('shippingAddressCustomValues', undefined)
      updateValue('billingAddressCustomValues', undefined)
      setAddressFieldErrors({})
      updateValue('useCustomShipping', false)
      updateValue('useCustomBilling', false)
      updateValue('saveShippingAddress', false)
      updateValue('saveBillingAddress', false)
      updateValue('sameAsShipping', true)
    },
    [],
  )

  // Inbox quotes also submit the reviewed lines. CrudForm cannot read the live
  // document kind from its own values, so the toggle mirrors it here.
  const linkedToInbox = Boolean(inboxPreFill?.creationKey)
  const hasPrefilledComments = typeof inboxPreFill?.comments === 'string' && inboxPreFill.comments.length > 0
  const [documentKindState, setDocumentKindState] = React.useState<DocumentKind>(initialKind === 'order' ? 'order' : 'quote')

  const fields = React.useMemo<CrudField[]>(() => [
    {
      id: 'documentKind',
      label: '',
      type: 'custom',
      required: false,
      component: ({ value, setValue }) => {
        const current = value === 'order' ? 'order' : 'quote'
        const label = t('sales.documents.form.kind', 'Document type')
        return (
          <div className="space-y-2 pt-0">
            <div className="flex items-center justify-between gap-3">
              <div className="text-sm font-semibold text-foreground">{label}</div>
              <div className="inline-flex rounded-lg border bg-background p-1 shadow-sm">
                {(['quote', 'order'] as DocumentKind[]).map((kind) => (
                  <Button
                    key={kind}
                    type="button"
                    disabled={linkedToInbox && current !== kind}
                    variant={current === kind ? 'default' : 'ghost'}
                    onClick={() => {
                      setValue(kind)
                      setDocumentKindState(kind)
                    }}
                  >
                    {t(`sales.documents.form.kind.${kind}`, kind.charAt(0).toUpperCase() + kind.slice(1))}
                  </Button>
                ))}
              </div>
            </div>
            <p className="text-xs text-muted-foreground">
              {t(
                'sales.documents.form.kind.hint',
                "Please select which kind of sales document you want to create. When creating Quotes - it's kind of Shopping cart or Request for negotiation and could be converted to regular order later",
              )}
            </p>
          </div>
        )
      },
    },
    ...(canEditDocumentNumber ? [{
      id: 'documentNumber',
      label: t('sales.documents.form.number', 'Document number'),
      type: 'custom',
      required: true,
      component: (props) => <DocumentNumberField {...props} t={t} />,
    } satisfies CrudField] : []),
    {
      id: 'currencyCode',
      label: t('sales.documents.form.currency', 'Currency'),
      type: 'custom',
      required: true,
      component: ({ value, setValue }) => customersEnabled ? (
        <DictionaryEntrySelect
          value={typeof value === 'string' ? value : undefined}
          onChange={(next) => setValue(next ?? '')}
          fetchOptions={fetchCurrencyOptions}
          allowInlineCreate={false}
          manageHref="/backend/config/dictionaries?key=currency"
          selectClassName="w-full"
          sortOptions="none"
          labels={currencyLabels}
        />
      ) : (
        <Input
          aria-label={t('sales.documents.form.currency', 'Currency')}
          value={typeof value === 'string' ? value : ''}
          maxLength={3}
          onChange={(event) => setValue(event.target.value.toUpperCase())}
        />
      ),
    },
    ...(channelsEnabled ? [{
      id: 'channelId',
      label: t('sales.documents.form.channel', 'Sales channel'),
      type: 'custom',
      component: ({ value, setValue }) => (
        <LookupSelect
          value={typeof value === 'string' ? value : null}
          onChange={(next) => setValue(next)}
          fetchItems={async (query) => {
            const options = await loadChannels(query)
            return options.map<LookupSelectItem>((opt) => ({
              id: opt.id,
              title: opt.label,
              icon: <Store className="h-5 w-5 text-muted-foreground" />,
            }))
          }}
          searchPlaceholder={t('sales.documents.form.channel.placeholder', 'Select a channel')}
          loadingLabel={t('sales.documents.form.channel.loading', 'Loading channels…')}
          emptyLabel={t('sales.documents.form.channel.empty', 'No channels found.')}
          selectedHintLabel={(id) => t('sales.documents.form.channel.selected', 'Selected channel: {{id}}', { id })}
        />
      ),
    } satisfies CrudField] : []),
    {
      id: 'shippingAddressSection',
      label: '',
      type: 'custom',
      component: ({ values, setFormValue, disabled }) => {
        const formValues = (values ?? {}) as Partial<SalesDocumentFormValues>
        const updateValue = setFormValue ?? (() => {})
        const useCustom = formValues.useCustomShipping === true
        const selectedId = typeof formValues.shippingAddressId === 'string' ? formValues.shippingAddressId : ''
        const draft = (formValues.shippingAddressDraft ?? {}) as AddressDraft
        const customerRequired = !customersEnabled || !formValues.customerEntityId
        const customerId = typeof formValues.customerEntityId === 'string' ? formValues.customerEntityId : null
        const selectedAddress = useCustom ? undefined : addressOptions.find((address) => address.id === selectedId)
        const title = t('sales.documents.form.shipping.title', 'Shipping address')
        const customEditor = useCustom || selectedAddress ? (
          <PrimaryAddressCustomFieldEditor
            key={useCustom ? 'manual' : selectedAddress?.id}
            structures={addressCustomFields}
            address={selectedAddress}
            patch={formValues.shippingAddressCustomValues}
            onChange={(next) => {
              updateValue('shippingAddressCustomValues', next)
              clearAddressFieldErrors('shipping')
            }}
            errors={addressFieldErrors.shipping}
            disabled={disabled}
            t={t}
          />
        ) : null
        return (
          <div className="space-y-3" role="group" aria-label={title}>
            <div className="flex flex-col gap-1 md:flex-row md:items-center md:justify-between">
              <div>
                <p className="text-base font-semibold">
                  {title}
                </p>
                <p className="text-xs text-muted-foreground">
                  {customerRequired
                    ? t('sales.documents.form.address.customerRequired', 'Select customer first or define custom address')
                    : t('sales.documents.form.shipping.hint', 'Select an address or define a new one.')}
                </p>
              </div>
              <SwitchField
                label={t('sales.documents.form.shipping.custom', 'Define new address')}
                flip
                checked={useCustom}
                onCheckedChange={(checked) => {
                  updateValue('useCustomShipping', checked)
                  updateValue('shippingAddressCustomValues', undefined)
                  clearAddressFieldErrors('shipping')
                }}
              />
            </div>
            {!useCustom ? (
              <Select
                value={selectedId || undefined}
                onValueChange={(value) => {
                  updateValue('shippingAddressId', value || null)
                  updateValue('shippingAddressCustomValues', undefined)
                  clearAddressFieldErrors('shipping')
                }}
                disabled={addressesLoading || customerRequired}
              >
                <SelectTrigger>
                  <SelectValue
                    placeholder={
                      addressesLoading
                        ? t('sales.documents.form.address.loading', 'Loading addresses…')
                        : t('sales.documents.form.address.placeholder', 'Select address')
                    }
                  />
                </SelectTrigger>
                <SelectContent>
                  {addressOptions.map((addr) => {
                    const optionLabel = addr.summary ? `${addr.label} — ${addr.summary}` : addr.label
                    return (
                      <SelectItem key={addr.id} value={addr.id}>{optionLabel}</SelectItem>
                    )
                  })}
                </SelectContent>
              </Select>
            ) : null}
            {useCustom ? (
              <div className="space-y-3">
                <AddressEditor
                  value={draft}
                  format={addressFormat}
                  t={t}
                  onChange={(next) => updateValue('shippingAddressDraft', next)}
                  hidePrimaryToggle
                  showPhoneField
                  showTaxIdField
                  addressTypesEnabled={customersEnabled}
                >
                  {customEditor}
                </AddressEditor>
                {customersEnabled ? <SwitchField
                  containerClassName="col-span-2"
                  label={t('sales.documents.form.address.saveToCustomer', 'Save this address to the customer')}
                  flip
                  checked={formValues.saveShippingAddress === true}
                  onCheckedChange={(checked) => updateValue('saveShippingAddress', checked)}
                /> : null}
              </div>
            ) : customEditor}
            {addressesError && customerId ? (
              <div className="flex items-start justify-between gap-3 rounded border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                <span className="flex-1">{addressesError}</span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => loadAddresses(customerId)}
                  disabled={addressesLoading}
                  className="shrink-0"
                >
                  {t('sales.documents.detail.retry', 'Try again')}
                </Button>
              </div>
            ) : null}
          </div>
        )
      },
    },
    {
      id: 'billingAddressSection',
      label: '',
      type: 'custom',
      component: (props) => (
        <BillingAddressSectionField
          {...props}
          t={t}
          customersEnabled={customersEnabled}
          addressesLoading={addressesLoading}
          addressOptions={addressOptions}
          addressFormat={addressFormat}
          addressCustomFields={addressCustomFields}
          customFieldErrors={addressFieldErrors.billing}
          clearCustomFieldErrors={clearAddressFieldErrors}
        />
      ),
    },
    hasPrefilledComments
      ? {
          id: 'comments',
          label: t('sales.documents.form.comments', 'Document note'),
          type: 'custom',
          description: t(
            'sales.documents.form.comments.description',
            'Saved with this document and editable in Details. Use Team notes for dated notes.'
          ),
          component: (props) => <SalesDocumentNoteField {...props} t={t} />,
        }
      : {
          id: 'comments',
          label: t('sales.documents.form.comments', 'Document note'),
          type: 'richtext',
          editor: 'uiw',
          description: t(
            'sales.documents.form.comments.description',
            'Saved with this document and editable in Details. Use Team notes for dated notes.'
          ),
        },
    {
      id: 'lines',
      label: '',
      type: 'custom',
      rendersOwnError: true,
      component: ({ value, error, values, setValue }) => values && (values.documentKind === 'order' || linkedToInbox) ? (
        <SalesOrderDraftLines
          helpText={values.documentKind === 'quote' ? t('inbox_ops.quote.review_lines', 'Review the lines before creating the quote.') : undefined}
          currencyCode={typeof values.currencyCode === 'string' ? values.currencyCode : defaultCurrency}
          customerId={typeof values.customerEntityId === 'string' ? values.customerEntityId : null}
          channelId={typeof values.channelId === 'string' ? values.channelId : null}
          organizationId={organizationId ?? null}
          tenantId={tenantId ?? null}
          lines={Array.isArray(value) ? value as SalesOrderLineDraft[] : []}
          error={error}
          errorRef={linesErrorRef}
          onChange={(lines) => setValue(lines)}
        />
      ) : null,
    },
  ], [
    addressCustomFields,
    addressFieldErrors,
    addressFormat,
    addressOptions,
    addressesError,
    addressesLoading,
    clearAddressFieldErrors,
    canEditDocumentNumber,
    channelsEnabled,
    customersEnabled,
    currencyLabels,
    defaultCurrency,
    hasPrefilledComments,
    linkedToInbox,
    organizationId,
    tenantId,
    fetchCurrencyOptions,
    loadAddresses,
    loadChannels,
    loadCustomers,
    resetAddressFormState,
    t,
  ])

  const groups = React.useMemo<CrudFormGroup[]>(() => [
    { id: 'docType', title: '', column: 1, fields: canEditDocumentNumber ? ['documentKind', 'documentNumber'] : ['documentKind'] },
    {
      id: 'customer',
      title: '',
      column: 1,
      fields: [],
      component: (ctx) => <CustomerGroupComponent {...ctx} t={t} customersEnabled={customersEnabled} customers={customers} setCustomers={setCustomers} customerQuerySetter={customerQuerySetter} loadAddresses={loadAddresses} loadCustomers={loadCustomers} fetchCustomerEmail={fetchCustomerEmail} resetAddressFormState={resetAddressFormState} />,
    },
    { id: 'channels-comments', title: '', column: 1, fields: channelsEnabled ? ['channelId', 'comments'] : ['comments'] },
    { id: 'currency', title: '', column: 2, fields: ['currencyCode'] },
    {
      id: 'recurrence',
      title: '',
      column: 2,
      fields: [],
      component: ({ values, setValue, errors }) => {
        const draft = (values.recurrence as RecurrenceDraft | undefined) ?? createRecurrenceDraft()
        const resolved = errors?.recurrence ? resolveRecurrenceDraft(draft) : null
        return (
          <RecurrenceFields
            value={draft}
            onChange={(next) => setValue('recurrence', next)}
            errors={resolved && !resolved.ok ? resolved.fieldErrors : undefined}
          />
        )
      },
    },
    { id: 'lines', title: '', column: 1, fields: ['lines'] },
    { id: 'shipping', title: '', column: 2, fields: ['shippingAddressSection'] },
    { id: 'billing', title: '', column: 2, fields: ['billingAddressSection'] },
    { id: 'custom', title: t('sales.documents.form.customFields', 'Custom fields'), column: 2, kind: 'customFields' },
  ], [
    canEditDocumentNumber,
    channelsEnabled,
    customers,
    customersEnabled,
    fetchCustomerEmail,
    loadAddresses,
    loadCustomers,
    resetAddressFormState,
    t,
  ])

  const initialValues = React.useMemo<Partial<SalesDocumentFormValues>>(
    () => ({
      documentKind: initialKind === 'order' ? 'order' : 'quote',
      documentNumber: '',
      currencyCode: inboxPreFill?.currencyCode || defaultCurrency,
      channelId: inboxPreFill?.channelId || undefined,
      customerEntityId: inboxPreFill?.customerEntityId || undefined,
      comments: inboxPreFill?.comments || undefined,
      lines: (inboxPreFill?.lineItems ?? []).map((item, index) => {
        const unitPrice = Number(item.unitPrice ?? item.unitPriceGross ?? item.unitPriceNet ?? 0)
        const quantity = Number(item.quantity ?? 1)
        return createSalesOrderLineDraft({
          kind: item.kind || (item.productId ? 'product' : 'service'),
          productId: typeof item.productId === 'string' ? item.productId : undefined,
          productVariantId: typeof item.productVariantId === 'string' ? item.productVariantId
            : typeof item.variantId === 'string' ? item.variantId : undefined,
          name: item.productName || item.name || `Line ${index + 1}`,
          quantity: Number.isFinite(quantity) ? quantity : 1,
          currencyCode: inboxPreFill?.currencyCode || defaultCurrency,
          unitPriceNet: Number.isFinite(unitPrice) ? unitPrice : 0,
          unitPriceGross: Number.isFinite(unitPrice) ? unitPrice : 0,
          metadata: item.productId ? undefined : { customLine: true, lineMode: 'custom' },
        })
      }),
      useCustomShipping: false,
      useCustomBilling: false,
      sameAsShipping: true,
      recurrence: createRecurrenceDraft(),
    }),
    [initialKind, inboxPreFill, defaultCurrency]
  )

  // When inboxPreFill provides a customer, load their addresses on mount
  React.useEffect(() => {
    if (inboxPreFill?.customerEntityId) {
      loadAddresses(inboxPreFill.customerEntityId)
    }
  }, [inboxPreFill?.customerEntityId, loadAddresses])

  const handleSubmit = React.useCallback(
    async (values: Record<string, unknown>) => {
      const safeValues = values ?? {}
      const customFields = collectCustomFieldValues(safeValues)
      const base = Object.fromEntries(
        Object.entries(safeValues).filter(([key]) => !key.startsWith('cf_') && !key.startsWith('cf:'))
      ) as SalesDocumentFormValues
      const documentKind: DocumentKind = base.documentKind === 'order' ? 'order' : 'quote'
      const customerDisplayName = typeof base.customerDisplayName === 'string' ? base.customerDisplayName.trim() : ''
      const payload: Record<string, unknown> = {
        currencyCode: typeof base.currencyCode === 'string' && base.currencyCode.trim().length
          ? base.currencyCode.trim().toUpperCase()
          : undefined,
        customerEntityId: base.customerEntityId || undefined,
        comments: base.comments ?? undefined,
        metadata: base.customerEmail ? { customerEmail: base.customerEmail } : undefined,
      }
      if (!customersEnabled && customerDisplayName) {
        payload.customerSnapshot = { customer: { displayName: customerDisplayName } }
      }
      payload.channelId = base.channelId || undefined
      const recurrence = resolveRecurrenceDraft(base.recurrence)
      if (!recurrence.ok) {
        const firstError = Object.values(recurrence.fieldErrors)[0] ?? 'sales.recurring.errors.invalidStartsOn'
        const message = t(firstError, t('sales.recurring.errors.invalid', 'Check the recurring schedule.'))
        throw createCrudFormError(message, { recurrence: message })
      }
      if (recurrence.recurrence) payload.recurrence = recurrence.recurrence
      if (canEditDocumentNumber) {
        const documentNumber = typeof base.documentNumber === 'string' ? base.documentNumber.trim() : ''
        if (!documentNumber) {
          throw createCrudFormError(t('sales.documents.form.errors.numberRequired', 'Document number is required.'))
        }
        payload[documentKind === 'order' ? 'orderNumber' : 'quoteNumber'] = documentNumber
      }
      if (inboxPreFill?.creationKey) payload.creationKey = inboxPreFill.creationKey
      if (documentKind === 'order' || linkedToInbox) {
        const lines = Array.isArray(base.lines) ? base.lines : []
        if (lines.length === 0 && (documentKind === 'order' || inboxPreFill?.lineItems?.length)) {
          const message = documentKind === 'order'
            ? t('sales.orders.linesRequired', 'Add at least one line item before creating the order.')
            : t('inbox_ops.quote.lines_required', 'Add at least one line item before creating the quote.')
          throw withErrorFocusTarget(createCrudFormError(message, { lines: message }), linesErrorRef)
        }
        payload.lines = lines.map((line) => {
          const {
            orderId: _orderId,
            quoteId: _quoteId,
            organizationId: _organizationId,
            tenantId: _tenantId,
            ...linePayload
          } = line.payload
          return { ...linePayload, currencyCode: linePayload.currencyCode || payload.currencyCode }
        })
      }
      const shippingSnapshot = base.useCustomShipping ? normalizeAddressDraft(base.shippingAddressDraft) : null
      let billingSnapshot = base.useCustomBilling ? normalizeAddressDraft(base.billingAddressDraft) : null
      const sameAsShipping = base.sameAsShipping !== false
      if (sameAsShipping) {
        if (shippingSnapshot) {
          billingSnapshot = shippingSnapshot
        } else if (!base.useCustomShipping) {
          payload.billingAddressId = base.shippingAddressId || undefined
        }
      }
      if (shippingSnapshot) {
        payload.shippingAddressSnapshot = shippingSnapshot
        payload.shippingAddressId = undefined
      }
      if (billingSnapshot) {
        payload.billingAddressSnapshot = billingSnapshot
        payload.billingAddressId = undefined
      }
      if (!base.useCustomShipping) payload.shippingAddressId = base.shippingAddressId || undefined
      if (!base.useCustomBilling && !sameAsShipping) payload.billingAddressId = base.billingAddressId || undefined

      const shippingSource = !base.useCustomShipping ? addressOptions.find((address) => address.id === payload.shippingAddressId) : undefined
      const billingSource = sameAsShipping ? shippingSource : !base.useCustomBilling
        ? addressOptions.find((address) => address.id === payload.billingAddressId)
        : undefined
      const shippingCustom = getAddressCustomDraft(addressCustomFields, shippingSource, base.shippingAddressCustomValues)
      const billingPatch = sameAsShipping ? base.shippingAddressCustomValues : base.billingAddressCustomValues
      const billingCustom = sameAsShipping ? shippingCustom : getAddressCustomDraft(addressCustomFields, billingSource, billingPatch)
      const customErrors: typeof addressFieldErrors = {}
      const invalidAddressInputs: Record<string, string> = {}
      for (const side of ['shipping', 'billing'] as const) {
        const isShipping = side === 'shipping'
        const draft = isShipping ? shippingCustom : billingCustom
        const patch = isShipping ? base.shippingAddressCustomValues : billingPatch
        const hasAddress = isShipping ? shippingSnapshot || payload.shippingAddressId : billingSnapshot || payload.billingAddressId
        if (!hasAddress) {
          if (patch && Object.keys(patch).length) {
            invalidAddressInputs[`${side}AddressSection`] = t('sales.documents.detail.addresses.select', 'Select an address to add.')
          }
          continue
        }
        if (draft.structure.status !== 'ready') {
          invalidAddressInputs[`${side}AddressSection`] = t('entities.customFields.errors.loadFailed', 'Failed to load field definitions')
          continue
        }
        if (!addressCustomFields.target.fields.length) continue
        const errors = validateAddressCustomFields(addressCustomFields.target, draft.values)
        if (Object.keys(errors).length) customErrors[side] = errors
        payload[`${side}AddressCustomValues`] = draft.overrides
        if (draft.copy) payload[isShipping ? 'copyShippingAddressCustomValues' : 'copyBillingAddressCustomValues'] = true
      }
      setAddressFieldErrors(customErrors)
      if (Object.keys(invalidAddressInputs).length || Object.keys(customErrors).length) {
        throw createCrudFormError(t('entities.customFields.errors.validation', 'Please fix validation errors'), invalidAddressInputs)
      }

      await inboxPreFill?.beforeCreate?.()
      try {
        let shippingId = payload.shippingAddressId as string | undefined
        let billingId = payload.billingAddressId as string | undefined
        if (customersEnabled && base.customerEntityId && shippingSnapshot && base.saveShippingAddress) {
          const res = await createCrud<{ id?: string }>('customers/addresses', {
            entityId: base.customerEntityId,
            addressLine1: shippingSnapshot.addressLine1 ?? shippingSnapshot.name ?? 'Address',
            name: shippingSnapshot.name ?? undefined,
            addressLine2: shippingSnapshot.addressLine2 ?? undefined,
            buildingNumber: shippingSnapshot.buildingNumber ?? undefined,
            flatNumber: shippingSnapshot.flatNumber ?? undefined,
            city: shippingSnapshot.city ?? undefined,
            region: shippingSnapshot.region ?? undefined,
            postalCode: shippingSnapshot.postalCode ?? undefined,
            country: shippingSnapshot.country ?? undefined,
            purpose: shippingSnapshot.purpose ?? undefined,
            isPrimary: shippingSnapshot.isPrimary ?? undefined,
          })
          if (res?.result?.id) shippingId = res.result.id
        }
        if (customersEnabled && base.customerEntityId && billingSnapshot && base.saveBillingAddress) {
          const res = await createCrud<{ id?: string }>('customers/addresses', {
            entityId: base.customerEntityId,
            addressLine1: billingSnapshot.addressLine1 ?? billingSnapshot.name ?? 'Address',
            name: billingSnapshot.name ?? undefined,
            addressLine2: billingSnapshot.addressLine2 ?? undefined,
            buildingNumber: billingSnapshot.buildingNumber ?? undefined,
            flatNumber: billingSnapshot.flatNumber ?? undefined,
            city: billingSnapshot.city ?? undefined,
            region: billingSnapshot.region ?? undefined,
            postalCode: billingSnapshot.postalCode ?? undefined,
            country: billingSnapshot.country ?? undefined,
            purpose: billingSnapshot.purpose ?? undefined,
            isPrimary: billingSnapshot.isPrimary ?? undefined,
          })
          if (res?.result?.id) billingId = res.result.id
        }
        if (!base.useCustomShipping && shippingId) payload.shippingAddressId = shippingId
        if (!base.useCustomBilling && !sameAsShipping && billingId) payload.billingAddressId = billingId
        if (Object.keys(customFields).length) payload.customFields = customFields

        const endpoint = documentKind === 'order' ? 'sales/orders' : 'sales/quotes'
        const { result } = await createCrud<{ id?: string; orderId?: string; quoteId?: string }>(endpoint, payload, {
          errorMessage: t('sales.documents.form.errors.submit', 'Failed to create document.'),
        })
        const newId =
          (result && typeof result.id === 'string' && result.id) ||
          (result && typeof result.orderId === 'string' && result.orderId) ||
          (result && typeof result.quoteId === 'string' && result.quoteId) ||
          null
        if (!newId) {
          throw createCrudFormError(t('sales.documents.form.errors.id', 'Document id missing after create.'))
        }
        flash(t('sales.documents.form.success', 'Sales document created.'), 'success')
        await onCreated({ id: newId, kind: documentKind })
      } catch (err) {
        await inboxPreFill?.createFailed?.(err)
        const { fieldErrors } = normalizeCrudServerError(err)
        if (fieldErrors) {
          const generic = getAddressCustomFieldErrors(addressCustomFields.target, err)
          const bySide = (side: 'shipping' | 'billing') => {
            const prefix = `${side}AddressCustomValues.`
            const entries = Object.entries(fieldErrors).filter(([key]) => key.startsWith(prefix))
            return Object.fromEntries(entries.map(([key, message]) => [key.slice(prefix.length), message]))
          }
          const shippingErrors = bySide('shipping')
          const billingErrors = bySide('billing')
          const addressed = Object.keys(shippingErrors).length || Object.keys(billingErrors).length
          setAddressFieldErrors({
            shipping: addressed ? (sameAsShipping ? { ...billingErrors, ...shippingErrors } : shippingErrors) : generic,
            billing: addressed ? billingErrors : generic,
          })
        }
        if (err instanceof Error) throw err
        throw createCrudFormError(t('sales.documents.form.errors.submit', 'Failed to create document.'))
      }
    },
    [addressCustomFields, addressOptions, canEditDocumentNumber, customersEnabled, inboxPreFill, linkedToInbox, onCreated, t],
  )

  const cancelHref = initialKind === 'order' ? '/backend/sales/orders' : '/backend/sales/quotes'

  return (
    <CrudForm<SalesDocumentFormValues>
      title={t('sales.documents.form.title', 'Create sales document')}
      titleHeadingLevel={1}
      backHref={cancelHref}
      fields={fields}
      groups={groups}
      initialValues={initialValues}
      entityIds={[E.sales.sales_quote, E.sales.sales_order]}
      submitLabel={t('sales.documents.form.submit', 'Create')}
      cancelHref={cancelHref}
      onSubmit={handleSubmit}
      hiddenGroupIds={documentKindState === 'order' || linkedToInbox ? undefined : ['lines']}
    />
  )
}
