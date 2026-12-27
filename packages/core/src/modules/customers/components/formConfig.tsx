"use client"

import { extractResponseEnricherNamespaces } from '@open-mercato/shared/lib/crud/response-enricher-namespaces'
import * as React from 'react'
import { z } from 'zod'
import { isDecimalInput, isNegativeDecimal, isWithinDecimalCaps } from '@open-mercato/shared/lib/decimal'
import Link from 'next/link'
import { Check, Pencil, Plus, Settings } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { extractCustomFieldEntries } from '@open-mercato/shared/lib/crud/custom-fields-client'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { EmailInput } from '@open-mercato/ui/primitives/email-input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import type { CompanyDealBreakdown } from '../lib/companyDealKpis'
import { coerceDisplayName, deriveDisplayName, isDerivedDisplayName } from '../lib/displayName'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@open-mercato/ui/primitives/dialog'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCall, apiCallOrThrow, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { collectCustomFieldValues } from '@open-mercato/ui/backend/utils/customFieldValues'
import { PhoneNumberField, type PhoneCountry } from '@open-mercato/ui/backend/inputs/PhoneNumberField'
import { isValidPhoneNumber } from '@open-mercato/shared/lib/phone'
import { formatLocaleDecimalInput, parseLocaleDecimal } from '@open-mercato/shared/lib/number'
import type {
  CrudCustomFieldRenderProps,
  CrudField,
  CrudFormGroup,
  CrudFormGroupComponentProps,
} from '@open-mercato/ui/backend/CrudForm'
import {
  DictionaryEntrySelect,
  DictionaryOptionsUnavailableError,
  type DictionarySelectLabels,
} from '@open-mercato/core/modules/dictionaries/components/DictionaryEntrySelect'
import { ParentCompanySelectField } from './detail/ParentCompanySelectField'
import { DetailReadOnly, useDetailReadOnly } from '@open-mercato/ui/backend/detail/DetailReadOnly'
import {
  RELATIONSHIP_HEALTH_LEGACY_CF_KEY,
  RELATIONSHIP_HEALTH_MAX_LENGTH,
  RELATIONSHIP_HEALTH_ROUTE_KIND,
  normalizeRelationshipHealth,
  relationshipHealthEquals,
} from '../lib/relationshipHealthConstants'
import { RelationshipHealthLegacyAlert } from './detail/RelationshipHealthLegacyAlert'
import {
  readLegacyRelationshipHealthState,
  withoutLegacyRelationshipHealth,
  type LegacyRelationshipHealth,
} from './detail/relationshipHealthDisplay'
import { CompanyRelationshipTypeField } from './detail/CompanyRelationshipTypeField'
import { compareCompanyRelationshipTokens, normalizeCompanyRelationshipToken } from '../lib/companyRelationshipTypeConstants'
import type { companyRefSchema } from '../api/companies/payload'
import { RolesSection } from './detail/RolesSection'
import { useQueryClient } from '@tanstack/react-query'
import { useEmailDuplicateCheck } from '../backend/hooks/useEmailDuplicateCheck'
import { lookupPhoneDuplicate } from '../utils/phoneDuplicates'
import type { CustomerAddressValue } from './AddressTiles'
import { createCustomerAddressDraftsField, type CustomerAddressDraftOptions } from './customerAddressDraftsField'
import {
  ensureCustomerDictionary,
  invalidateCustomerDictionary,
} from './detail/hooks/useCustomerDictionary'
import {
  CUSTOMER_DICTIONARIES_MANAGE_HREF,
  CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE,
  getCustomerDictionaryManageHref,
  type CustomerDictionaryKind,
} from '../lib/dictionaries'
import { normalizeCustomFieldSubmitValue } from './detail/customFieldUtils'
import {
  companyRelationshipTypeListSchema,
  COMPANY_TAX_ID_MAX_LENGTH,
  COMPANY_TAX_ID_TOO_LONG_MESSAGE_KEY,
  CUSTOMER_EMAIL_INVALID_MESSAGE_KEY,
  CUSTOMER_PHONE_INVALID_MESSAGE_KEY,
  CUSTOMER_URL_INVALID_MESSAGE_KEY,
} from '../data/validators'

export const metadata = {
  navHidden: true,
} as const

function cn(...values: Array<string | null | undefined | false>) {
  return values.filter(Boolean).join(' ')
}

export type Translator = (
  key: string,
  fallback?: string,
  params?: Record<string, string | number>,
) => string

export type CustomerFormFieldOptions = {
  /** Country pre-selected in the phone field when the value is empty. */
  defaultCountryIso2?: string
  /**
   * Country list for the phone field's selector. Supply it to limit the picker
   * to specific markets or to name the countries yourself; omitted, the field
   * localizes its built-in list for the active locale.
   */
  phoneCountries?: PhoneCountry[]
  /** Marks the VAT ID as required; off by default, since a company MAY have no tax ID (not VAT-registered, foreign, early-stage lead). */
  requireTaxId?: boolean
  addressDrafts?: CustomerAddressDraftOptions
  /** Adds the parent company picker. Callers that opt in on an edit form must pass `initialParentCompanyId` to `buildCompanyEditPayload`. */
  includeParentCompany?: boolean
  includeRelationshipTypes?: boolean
  canManageDictionaries?: boolean
  /** Shows the assigned company types without the picker or remove controls, for users who cannot manage companies. */
  readOnlyRelationshipTypes?: boolean
}

type PersonFormFieldOptions = CustomerFormFieldOptions & {
  canManageCompanies?: boolean
  canManageDictionaries?: boolean
}

type PersonEditFieldOptions = PersonFormFieldOptions & {
  canViewCompanies?: boolean
}

type RelationshipHealthFormValues = {
  relationshipHealth?: string | null
  initialRelationshipHealth?: string | null
  legacyRelationshipHealth?: string | null
  legacyRelationshipHealthPromotable?: boolean
  clearLegacyRelationshipHealth?: boolean
}

type RelationshipHealthPayloadOptions = Pick<RelationshipHealthFormValues, 'initialRelationshipHealth' | 'clearLegacyRelationshipHealth'>

export type PersonFormValues = RelationshipHealthFormValues & {
  displayName: string
  firstName: string
  lastName: string
  jobTitle?: string
  companyEntityId?: string | null
  primaryEmail?: string
  primaryPhone?: string
  status?: string
  lifecycleStage?: string
  source?: string
  description?: string
  addresses?: CustomerAddressValue[]
} & Record<string, unknown>

export type CompanyFormValues = RelationshipHealthFormValues & {
  parentCompanyId?: string | null
  relationshipType?: string[]
  displayName: string
  primaryEmail?: string
  primaryPhone?: string
  status?: string
  lifecycleStage?: string
  source?: string
  legalName?: string
  brandName?: string
  domain?: string
  websiteUrl?: string
  industry?: string
  sizeBucket?: string
  annualRevenue?: string
  taxId?: string
  description?: string
  addresses?: CustomerAddressValue[]
} & Record<string, unknown>

type DictionarySelectFieldProps = {
  id?: string
  ariaLabelledBy?: string
  kind: CustomerDictionaryKind
  value?: string
  onChange: (value: string | undefined) => void
  labels: DictionarySelectLabels
  selectClassName?: string
  manageHref?: string
  allowInlineCreate?: boolean
  allowAppearance?: boolean
  showManage?: boolean
  showLabelInput?: boolean
  showActiveAppearance?: boolean
  organizationId?: string | null
  disabled?: boolean
}

export { CUSTOMER_DICTIONARIES_MANAGE_HREF, getCustomerDictionaryManageHref }

// An edit form loads the dictionaries of the record's own organization, so they still
// resolve while the scope picker is set to "All organizations" (issue #3593).
function readRecordOrganizationId(values: Record<string, unknown> | undefined): string | null {
  const organizationId = values?.organizationId
  return typeof organizationId === 'string' && organizationId.length > 0 ? organizationId : null
}

const emailValidationSchema = z.string().email(CUSTOMER_EMAIL_INVALID_MESSAGE_KEY)
const EMAIL_CHECK_DEBOUNCE_MS = 350

const createSectionHeadingField = (id: string, title: string): CrudField => ({
  id,
  label: '',
  type: 'custom',
  layout: 'full',
  component: () => (
    <div className="mt-4 border-t border-border pt-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
      {title}
    </div>
  ),
})

export function DictionarySelectField({
  id,
  ariaLabelledBy,
  kind,
  value,
  onChange,
  labels,
  selectClassName,
  manageHref,
  allowInlineCreate = false,
  allowAppearance = false,
  showManage = false,
  showLabelInput = true,
  showActiveAppearance = true,
  organizationId = null,
  disabled = false,
}: DictionarySelectFieldProps) {
  const t = useT()
  const queryClient = useQueryClient()
  const scopeVersion = useOrganizationScopeVersion()
  const translate = React.useCallback(
    (key: string, fallback: string) => {
      const result = t(key)
      return result === key ? fallback : result
    },
    [t],
  )

  const appearanceLabels = React.useMemo(
    () => ({
      colorLabel: translate('customers.config.dictionaries.dialog.colorLabel', 'Color'),
      colorHelp: translate('customers.config.dictionaries.dialog.colorHelp', 'Pick a highlight color for this entry.'),
      colorClearLabel: translate('customers.config.dictionaries.dialog.colorClear', 'Remove color'),
      iconLabel: translate('customers.config.dictionaries.dialog.iconLabel', 'Icon or emoji'),
      iconPlaceholder: translate(
        'customers.config.dictionaries.dialog.iconPlaceholder',
        'Type an emoji or pick one of the suggestions.',
      ),
      iconPickerTriggerLabel: translate('customers.config.dictionaries.dialog.iconBrowse', 'Browse icons and emojis'),
      iconSearchPlaceholder: translate(
        'customers.config.dictionaries.dialog.iconSearchPlaceholder',
        'Search icons or emojis…',
      ),
      iconSearchEmptyLabel: translate(
        'customers.config.dictionaries.dialog.iconSearchEmpty',
        'No icons match your search.',
      ),
      iconSuggestionsLabel: translate('customers.config.dictionaries.dialog.iconSuggestions', 'Suggestions'),
      iconClearLabel: translate('customers.config.dictionaries.dialog.iconClear', 'Remove icon'),
      previewEmptyLabel: translate('customers.config.dictionaries.dialog.previewEmpty', 'No appearance selected'),
    }),
    [translate],
  )

  const fetchOptions = React.useCallback(async () => {
    try {
      const data = await ensureCustomerDictionary(queryClient, kind, scopeVersion, organizationId)
      return data.entries.map((entry) => ({
        value: entry.value,
        label: entry.label,
        color: entry.color ?? null,
        icon: entry.icon ?? null,
      }))
    } catch (err) {
      const responseError = err as { status?: unknown; code?: unknown } | null
      if (
        responseError?.status === 400 &&
        responseError.code === CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE
      ) {
        const serverMessage = err instanceof Error ? err.message.trim() : ''
        throw new DictionaryOptionsUnavailableError(
          serverMessage.length
            ? serverMessage
            : translate('customers.errors.organization_required', 'Organization context is required'),
        )
      }
      throw err
    }
  }, [kind, organizationId, queryClient, scopeVersion, translate])

  const createOption = React.useCallback(
    async (input: { value: string; label?: string; color?: string | null; icon?: string | null }) => {
      const call = await apiCall<Record<string, unknown>>(
        `/api/customers/dictionaries/${kind}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            value: input.value,
            label: input.label ?? input.value,
            color: input.color ?? undefined,
            icon: input.icon ?? undefined,
          }),
        },
      )
      const payload = call.result ?? {}
      if (!call.ok) {
        const message = typeof payload.error === 'string' ? payload.error : labels.errorSave
        throw new Error(message)
      }
      await invalidateCustomerDictionary(queryClient, kind)
      const valueCreated = typeof payload.value === 'string' ? payload.value : input.value
      const label =
        typeof payload.label === 'string' && payload.label.trim().length ? payload.label.trim() : valueCreated
      const color =
        typeof payload.color === 'string' && payload.color.trim().startsWith('#')
          ? payload.color.trim()
          : null
      const icon =
        typeof payload.icon === 'string' && payload.icon.trim().length ? payload.icon.trim() : null
      return { value: valueCreated, label, color, icon }
    },
    [kind, labels.errorSave, queryClient],
  )

  return (
    <DictionaryEntrySelect
      id={id}
      ariaLabelledBy={ariaLabelledBy}
      value={value}
      onChange={onChange}
      fetchOptions={fetchOptions}
      createOption={createOption}
      labels={labels}
      disabled={disabled}
      manageHref={manageHref ?? getCustomerDictionaryManageHref(kind)}
      selectClassName={selectClassName}
      allowInlineCreate={allowInlineCreate}
      allowAppearance={allowAppearance}
      showManage={showManage}
      showLabelInput={showLabelInput}
      sortOptions="none"
      showActiveAppearance={showActiveAppearance}
    />
  )
}

const createPrimaryEmailField = (t: Translator): CrudField => ({
  id: 'primaryEmail',
  label: t('customers.people.form.primaryEmail'),
  type: 'custom',
  component: function PrimaryEmailField({ value, setValue, error, autoFocus, disabled, recordId, labelId }: CrudCustomFieldRenderProps) {
    const [inputValue, setInputValue] = React.useState(() => (typeof value === 'string' ? value : ''))
    const trimmedInput = inputValue.trim()
    const isValidEmail = React.useMemo(
      () => !!trimmedInput.length && emailValidationSchema.safeParse(trimmedInput).success,
      [trimmedInput]
    )
    const { duplicate, checking } = useEmailDuplicateCheck(inputValue, {
      recordId: typeof recordId === 'string' ? recordId : null,
      disabled: disabled || !!error || !isValidEmail,
      debounceMs: EMAIL_CHECK_DEBOUNCE_MS,
      matchMode: 'prefix',
    })

    React.useEffect(() => {
      setInputValue(typeof value === 'string' ? value : '')
    }, [value])

    return (
      <div className="space-y-2">
        <EmailInput
          aria-labelledby={labelId}
          value={inputValue}
          onChange={(event) => {
            const nextValue = event.target.value
            setInputValue(nextValue)
            setValue(nextValue)
          }}
          placeholder={t('customers.people.form.primaryEmailPlaceholder', 'name@example.com')}
          spellCheck={false}
          autoFocus={autoFocus}
          data-crud-focus-target=""
          disabled={disabled}
        />
        {!error && duplicate ? (
          <p className="text-xs text-status-warning-text">
            {t('customers.people.form.emailDuplicateNotice', undefined, { name: duplicate.displayName })}{' '}
            <Link className="font-medium text-primary underline underline-offset-2" href={`/backend/customers/people-v2/${duplicate.id}`}>
              {t('customers.people.form.emailDuplicateLink')}
            </Link>
          </p>
        ) : null}
        {!error && !duplicate && checking ? (
          <p className="text-xs text-muted-foreground">{t('customers.people.form.emailChecking')}</p>
        ) : null}
      </div>
    )
  },
})

type DictionaryFieldDefinition = {
  id: 'status' | 'lifecycleStage' | 'relationshipHealth' | 'source'
  kind: 'statuses' | 'lifecycle-stages' | typeof RELATIONSHIP_HEALTH_ROUTE_KIND | 'sources'
  labelKey: string
  placeholderKey: string
  addLabelKey: string
  promptKey: string
  dialogTitleKey: string
  layout?: CrudField['layout']
}

const dictionaryFieldDefinitions: DictionaryFieldDefinition[] = [
  {
    id: 'status',
    kind: 'statuses',
    labelKey: 'customers.people.form.status',
    placeholderKey: 'customers.people.form.status.placeholder',
    addLabelKey: 'customers.people.form.dictionary.addStatus',
    promptKey: 'customers.people.form.dictionary.promptStatus',
    dialogTitleKey: 'customers.people.form.dictionary.dialogTitleStatus',
    layout: 'half',
  },
  {
    id: 'lifecycleStage',
    kind: 'lifecycle-stages',
    labelKey: 'customers.people.form.lifecycleStage',
    placeholderKey: 'customers.people.form.lifecycleStage.placeholder',
    addLabelKey: 'customers.people.form.dictionary.addLifecycleStage',
    promptKey: 'customers.people.form.dictionary.promptLifecycleStage',
    dialogTitleKey: 'customers.people.form.dictionary.dialogTitleLifecycleStage',
    layout: 'half',
  },
  {
    id: 'source',
    kind: 'sources',
    labelKey: 'customers.people.form.source',
    placeholderKey: 'customers.people.form.source.placeholder',
    addLabelKey: 'customers.people.form.dictionary.addSource',
    promptKey: 'customers.people.form.dictionary.promptSource',
    dialogTitleKey: 'customers.people.form.dictionary.dialogTitleSource',
    layout: 'half',
  },
]

const buildDictionaryLabels = (t: Translator, definition: DictionaryFieldDefinition): DictionarySelectLabels => ({
  placeholder: t(definition.placeholderKey),
  addLabel: t(definition.addLabelKey),
  addPrompt: t(definition.promptKey),
  dialogTitle: t(definition.dialogTitleKey),
  valueLabel: t('customers.people.form.dictionary.valueLabel', 'Value'),
  valuePlaceholder: t('customers.people.form.dictionary.valuePlaceholder', 'Value'),
  labelLabel: t('customers.config.dictionaries.dialog.labelLabel', 'Label'),
  labelPlaceholder: t('customers.people.form.dictionary.labelPlaceholder', 'Display name shown in UI'),
  emptyError: t('customers.people.form.dictionary.errorRequired'),
  cancelLabel: t('customers.people.form.dictionary.cancel'),
  saveLabel: t('customers.people.form.dictionary.save'),
  successCreateLabel: undefined,
  errorLoad: t('customers.people.form.dictionary.errorLoad'),
  errorSave: t('customers.people.form.dictionary.error'),
  loadingLabel: t('customers.people.form.dictionary.loading'),
  manageTitle: t('customers.people.form.dictionary.manage'),
})

const healthDefinition: DictionaryFieldDefinition = {
  id: 'relationshipHealth',
  kind: RELATIONSHIP_HEALTH_ROUTE_KIND,
  labelKey: 'customers.relationshipHealth.label',
  placeholderKey: 'customers.relationshipHealth.placeholder',
  addLabelKey: 'customers.people.form.dictionary.add',
  promptKey: 'customers.people.form.dictionary.prompt',
  dialogTitleKey: 'customers.people.form.dictionary.dialogTitle',
}

function createRelationshipHealthField(translate: Translator, company: boolean): CrudField {
  const labels = buildDictionaryLabels(translate, healthDefinition)
  return {
    id: healthDefinition.id,
    label: translate(healthDefinition.labelKey),
    type: 'custom',
    layout: 'half',
    component: ({ value, setValue, setFormValue, values, disabled, labelId }) => {
      const current = normalizeRelationshipHealth(value)
      const initial = normalizeRelationshipHealth(values?.initialRelationshipHealth)
      const storedLegacy = normalizeRelationshipHealth(values?.legacyRelationshipHealth)
      const legacyState = company && !initial
        ? (storedLegacy ? { value: storedLegacy, promotable: values?.legacyRelationshipHealthPromotable !== false } : readLegacyRelationshipHealthState(values))
        : null
      const legacy = legacyState?.value ?? null
      const organizationId = readRecordOrganizationId(values)
      const change = (next: string | null, clearLegacy = false) => {
        setValue(next)
        if (legacy) setFormValue?.('clearLegacyRelationshipHealth', clearLegacy)
      }
      return (
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <DictionarySelectField
                ariaLabelledBy={labelId}
                organizationId={organizationId}
                kind={healthDefinition.kind}
                value={current ?? undefined}
                onChange={(next) => change(next ?? null)}
                labels={labels}
                disabled={disabled}
              />
            </div>
            {current && !disabled ? (
              <Button type="button" size="sm" variant="ghost" onClick={() => change(null)}>
                {translate('customers.people.detail.inline.clear')}
              </Button>
            ) : null}
          </div>
          {legacy && values?.clearLegacyRelationshipHealth === true ? (
            <div className="flex flex-wrap items-center gap-2">
              <p role="status" className="text-sm text-muted-foreground">
                {translate('customers.relationshipHealth.clearPending')}
              </p>
              {!disabled ? (
                <Button type="button" size="sm" variant="outline" onClick={() => change(null)}>
                  {translate('ui.forms.actions.cancel')}
                </Button>
              ) : null}
            </div>
          ) : legacy && !current ? (
            <DetailReadOnly readOnly={Boolean(disabled)}>
              <RelationshipHealthLegacyAlert
                native={current}
                legacy={legacy}
                promotable={legacyState?.promotable}
                organizationId={organizationId}
                disabled={disabled}
                onChange={(next) => change(next, next === null)}
              />
            </DetailReadOnly>
          ) : null}
        </div>
      )
    },
  }
}

const companyDictionaryFieldDefinitions: DictionaryFieldDefinition[] = [
  {
    id: 'status',
    kind: 'statuses',
    labelKey: 'customers.companies.form.status',
    placeholderKey: 'customers.companies.form.status.placeholder',
    addLabelKey: 'customers.companies.form.dictionary.addStatus',
    promptKey: 'customers.companies.form.dictionary.promptStatus',
    dialogTitleKey: 'customers.companies.form.dictionary.dialogTitleStatus',
    layout: 'half',
  },
  {
    id: 'lifecycleStage',
    kind: 'lifecycle-stages',
    labelKey: 'customers.companies.form.lifecycleStage',
    placeholderKey: 'customers.companies.form.lifecycleStage.placeholder',
    addLabelKey: 'customers.companies.form.dictionary.addLifecycleStage',
    promptKey: 'customers.companies.form.dictionary.promptLifecycleStage',
    dialogTitleKey: 'customers.companies.form.dictionary.dialogTitleLifecycleStage',
    layout: 'half',
  },
  {
    id: 'source',
    kind: 'sources',
    labelKey: 'customers.companies.form.source',
    placeholderKey: 'customers.companies.form.source.placeholder',
    addLabelKey: 'customers.companies.form.dictionary.addSource',
    promptKey: 'customers.companies.form.dictionary.promptSource',
    dialogTitleKey: 'customers.companies.form.dictionary.dialogTitleSource',
    layout: 'half',
  },
]

const createPrimaryPhoneField = (
  t: Translator,
  defaultCountryIso2?: string,
  phoneCountries?: PhoneCountry[],
): CrudField => ({
  id: 'primaryPhone',
  label: t('customers.people.form.primaryPhone'),
  type: 'custom',
  rendersOwnError: true,
  component: function PrimaryPhoneField({ value, setValue, error, autoFocus, disabled, recordId, labelId }: CrudCustomFieldRenderProps) {
    const currentRecordId = React.useMemo(() => (typeof recordId === 'string' ? recordId : null), [recordId])

    const duplicateLookup = React.useCallback(
      async (digits: string) => {
        if (disabled || error) return null
        return lookupPhoneDuplicate(digits, { recordId: currentRecordId })
      },
      [currentRecordId, disabled, error]
    )

    return (
      <PhoneNumberField
        ariaLabelledBy={labelId}
        value={typeof value === 'string' ? value : null}
        onValueChange={(next) => setValue(typeof next === 'string' ? next : '')}
        externalError={error}
        autoFocus={autoFocus}
        disabled={disabled}
        placeholder={t('customers.people.form.primaryPhonePlaceholder', '+1 555 123 4567')}
        checkingLabel={t('customers.people.form.phoneChecking')}
        duplicateLabel={(match) => t('customers.people.form.phoneDuplicateNotice', undefined, { name: match.label })}
        duplicateLinkLabel={t('customers.people.form.phoneDuplicateLink')}
        invalidLabel={t('customers.people.form.primaryPhone.invalid', 'Enter a valid phone number with country code (e.g. +1 212 555 1234)')}
        minDigits={7}
        onDuplicateLookup={!disabled && !error ? duplicateLookup : undefined}
        defaultCountryIso2={defaultCountryIso2}
        countries={phoneCountries}
      />
    )
  },
})

const blankToUndefined = (value?: string | null): string | undefined => {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length ? trimmed : undefined
}

type CompanySelectLabels = {
  placeholder: string
  addLabel: string
  addPrompt?: string
  dialogTitle: string
  inputLabel: string
  inputPlaceholder: string
  emptyError: string
  cancelLabel: string
  saveLabel: string
  errorLoad: string
  errorSave: string
  loadingLabel: string
}

type CompanySelectFieldProps = {
  value?: string
  onChange: (value: string | undefined) => void
  labels: CompanySelectLabels
  canManageCompanies?: boolean
  disabled?: boolean
  ariaLabelledBy?: string
}

type CompanyOption = { value: string; label: string }

function mergeCompanyOptions(options: CompanyOption[], selected: CompanyOption | null): CompanyOption[] {
  if (!selected) return options
  if (options.some((option) => option.value === selected.value)) return options
  return [selected, ...options]
}

function normalizeCompanyOption(raw: unknown): CompanyOption | null {
  if (!raw || typeof raw !== 'object') return null
  const candidate = raw as Record<string, unknown>
  const id = typeof candidate.id === 'string' ? candidate.id : null
  if (!id) return null
  const displayName =
    typeof candidate.display_name === 'string' && candidate.display_name.trim().length
      ? candidate.display_name.trim()
      : typeof candidate.displayName === 'string' && candidate.displayName.trim().length
        ? candidate.displayName.trim()
        : null
  if (!displayName) return null
  return { value: id, label: displayName }
}

export function CompanySelectField({
  value,
  onChange,
  labels,
  ariaLabelledBy,
  canManageCompanies = true,
  disabled = false,
}: CompanySelectFieldProps) {
  const [options, setOptions] = React.useState<CompanyOption[]>([])
  const [loading, setLoading] = React.useState(true)
  const [dialogOpen, setDialogOpen] = React.useState(false)
  const [newCompany, setNewCompany] = React.useState('')
  const [saving, setSaving] = React.useState(false)
  const [formError, setFormError] = React.useState<string | null>(null)

  const loadCompanyOption = React.useCallback(
    async (companyId: string): Promise<CompanyOption | null> => {
      const payload = await readApiResultOrThrow<{ items?: unknown[] }>(
        `/api/customers/companies?id=${encodeURIComponent(companyId)}&pageSize=1`,
        undefined,
        { errorMessage: labels.errorLoad },
      )
      const items = Array.isArray(payload?.items) ? payload.items : []
      return items
        .map((item: unknown) => normalizeCompanyOption(item))
        .find((option): option is CompanyOption => option?.value === companyId) ?? null
    },
    [labels.errorLoad],
  )

  const loadOptions = React.useCallback(async () => {
    setLoading(true)
    try {
      const payload = await readApiResultOrThrow<{ items?: unknown[] }>(
        '/api/customers/companies?pageSize=100&sortField=name&sortDir=asc',
        undefined,
        { errorMessage: labels.errorLoad },
      )
      const items = Array.isArray(payload?.items) ? payload.items : []
      const normalized = items
        .map((item: unknown) => normalizeCompanyOption(item))
        .filter((item: CompanyOption | null): item is CompanyOption => item !== null)
        .sort((a: CompanyOption, b: CompanyOption) =>
          a.label.localeCompare(b.label, undefined, { sensitivity: 'base' })
        )
      const selected =
        value && !normalized.some((option) => option.value === value)
          ? await loadCompanyOption(value).catch(() => null)
          : null
      setOptions(mergeCompanyOptions(normalized, selected))
    } catch (err) {
      const message = err instanceof Error ? err.message : labels.errorLoad
      flash(message, 'error')
      setOptions([])
    } finally {
      setLoading(false)
    }
  }, [labels.errorLoad, loadCompanyOption, value])

  React.useEffect(() => {
    loadOptions().catch(() => {})
  }, [loadOptions])

  React.useEffect(() => {
    if (!value || options.some((option) => option.value === value)) return
    loadCompanyOption(value)
      .then((selected) => {
        setOptions((current) => mergeCompanyOptions(current, selected))
      })
      .catch(() => {})
  }, [loadCompanyOption, options, value])

  const handleDialogChange = React.useCallback((open: boolean) => {
    setDialogOpen(open)
    if (!open) {
      setNewCompany('')
      setFormError(null)
      setSaving(false)
    }
  }, [])

  const handleDialogSubmit = React.useCallback(async () => {
    if (disabled || !canManageCompanies || saving) return
    const trimmed = newCompany.trim()
    if (!trimmed) {
      setFormError(labels.emptyError)
      return
    }
    setSaving(true)
    try {
      const call = await apiCallOrThrow<{ id?: string; entityId?: string }>(
        '/api/customers/companies',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ displayName: trimmed }),
        },
        { errorMessage: labels.errorSave },
      )
      const payload = call.result ?? {}
      const createdId =
        typeof payload?.id === 'string'
          ? payload.id
          : typeof payload?.entityId === 'string'
            ? payload.entityId
            : null
      await loadOptions()
      if (createdId) {
        onChange(createdId)
      }
      setDialogOpen(false)
      setNewCompany('')
      setFormError(null)
    } catch (err) {
      const message = err instanceof Error ? err.message : labels.errorSave
      flash(message, 'error')
    } finally {
      setSaving(false)
    }
  }, [canManageCompanies, disabled, labels.emptyError, labels.errorSave, loadOptions, newCompany, onChange, saving])

  const handleInputKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'Enter') {
        event.preventDefault()
        handleDialogSubmit().catch(() => {})
      }
    },
    [handleDialogSubmit]
  )

  const canCreateCompany = canManageCompanies && !disabled
  const selectedOption = value ? options.find((option) => option.value === value) : null

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <Select
          value={value || undefined}
          onValueChange={(next) => onChange(next || undefined)}
          disabled={disabled || loading}
        >
          <SelectTrigger aria-labelledby={ariaLabelledBy}>
            <SelectValue placeholder={labels.placeholder}>{selectedOption?.label}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {options.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Dialog open={canCreateCompany && dialogOpen} onOpenChange={handleDialogChange}>
          {canCreateCompany ? (
            <DialogTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="icon"
                disabled={loading || saving}
                aria-label={labels.addLabel}
                title={labels.addLabel}
              >
                <Plus className="h-4 w-4" aria-hidden />
              </Button>
            </DialogTrigger>
          ) : null}
          <DialogContent className="sm:max-w-sm">
            <DialogHeader>
              <DialogTitle>{labels.dialogTitle}</DialogTitle>
              {labels.addPrompt ? <DialogDescription>{labels.addPrompt}</DialogDescription> : null}
            </DialogHeader>
            <div className="space-y-4">
              <div className="space-y-1">
                <label className="text-sm font-medium">{labels.inputLabel}</label>
                <Input
                  placeholder={labels.inputPlaceholder}
                  value={newCompany}
                  onChange={(event) => {
                    setNewCompany(event.target.value)
                    if (formError) setFormError(null)
                  }}
                  onKeyDown={handleInputKeyDown}
                  autoFocus
                  disabled={saving}
                />
              </div>
              {formError ? <p className="text-sm text-status-error-text">{formError}</p> : null}
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setDialogOpen(false)} disabled={saving}>
                  {labels.cancelLabel}
                </Button>
                <Button
                  type="button"
                  onClick={() => {
                    handleDialogSubmit().catch(() => {})
                  }}
                  disabled={saving || !newCompany.trim()}
                >
                  {saving ? `${labels.saveLabel}…` : labels.saveLabel}
                </Button>
              </DialogFooter>
            </div>
          </DialogContent>
        </Dialog>
      </div>
      {loading ? <div className="text-xs text-muted-foreground">{labels.loadingLabel}</div> : null}
    </div>
  )
}

export const createPersonFormSchema = () =>
  z
    .object({
      displayName: z.string().trim().min(1),
      firstName: z.string().trim().min(1),
      lastName: z.string().trim().min(1),
      jobTitle: z
        .string()
        .trim()
        .optional()
        .or(z.literal(''))
        .transform((val) => (val === '' ? undefined : val))
        .optional(),
      primaryEmail: z
        .string()
        .trim()
        .email(CUSTOMER_EMAIL_INVALID_MESSAGE_KEY)
        .optional()
        .or(z.literal(''))
        .transform((val) => (val === '' ? undefined : val)),
      primaryPhone: z
        .string()
        .trim()
        .max(50)
        .refine((value) => isValidPhoneNumber(value), { message: CUSTOMER_PHONE_INVALID_MESSAGE_KEY })
        .optional()
        .or(z.literal(''))
        .transform((val) => (val === '' ? undefined : val))
        .optional(),
      status: z
        .string()
        .trim()
        .optional()
        .or(z.literal(''))
        .transform((val) => (val === '' ? undefined : val))
        .optional(),
      lifecycleStage: z
        .string()
        .trim()
        .optional()
        .or(z.literal(''))
        .transform((val) => (val === '' ? undefined : val))
        .optional(),
      relationshipHealth: z.string().trim().max(RELATIONSHIP_HEALTH_MAX_LENGTH, 'customers.relationshipHealth.tooLong').nullish(),
      source: z
        .string()
        .trim()
        .optional()
        .or(z.literal(''))
        .transform((val) => (val === '' ? undefined : val))
        .optional(),
      description: z
        .string()
        .trim()
        .optional()
        .or(z.literal(''))
        .transform((val) => (val === '' ? undefined : val))
        .optional(),
      companyEntityId: z
        .string()
        .trim()
        .uuid()
        .optional()
        .or(z.literal(''))
        .transform((val) => (val === '' ? undefined : val))
        .optional(),
    })
    .passthrough()

export const createDisplayNameSection = (t: Translator) =>
  function DisplayNameSection({ values, setValue, errors }: CrudFormGroupComponentProps) {
    const readOnly = useDetailReadOnly()
    const [editing, setEditing] = React.useState(false)
    const [manualOverride, setManualOverride] = React.useState(() => {
      const current = typeof values.displayName === 'string' ? values.displayName : ''
      const firstInit = typeof values.firstName === 'string' ? values.firstName : ''
      const lastInit = typeof values.lastName === 'string' ? values.lastName : ''
      // Sticky-manual: treat as user-customized only when the persisted display name
      // doesn't match the first+last derivation (matches the server-side rule in
      // updatePersonCommand). Empty values are considered derived.
      return !isDerivedDisplayName(current, firstInit, lastInit)
    })

    const first = typeof values.firstName === 'string' ? values.firstName.trim() : ''
    const last = typeof values.lastName === 'string' ? values.lastName.trim() : ''
    const derived = React.useMemo(() => deriveDisplayName(first, last), [first, last])

    React.useEffect(() => {
      if (!manualOverride) {
        const target = derived || ''
        const current = typeof values.displayName === 'string' ? values.displayName : ''
        if (current !== target) {
          setValue('displayName', target)
        }
      }
    }, [manualOverride, derived, setValue, values.displayName])

    const currentValue = typeof values.displayName === 'string' ? values.displayName : ''
    const previewValue = currentValue || derived
    const placeholder = t('customers.people.form.displayNamePreview.empty')
    const error = errors.displayName

    const toggleEditing = () => {
      if (readOnly) return
      if (!editing && !manualOverride) {
        const target = derived || previewValue || ''
        setValue('displayName', target)
        setManualOverride(true)
      }
      setEditing((state) => !state)
    }

    const handleChange = (event: React.ChangeEvent<HTMLInputElement>) => {
      if (readOnly) return
      if (!manualOverride) setManualOverride(true)
      setValue('displayName', event.target.value)
    }

    const handleReset = () => {
      if (readOnly) return
      setManualOverride(false)
      setEditing(false)
    }

    return (
      <div className="min-w-0 overflow-hidden rounded-lg border bg-muted/30 p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {t('customers.people.form.displayNamePreview')}
            </div>
            {editing && !readOnly ? (
              <div className="mt-2 space-y-2">
                <Input
                  value={currentValue}
                  onChange={handleChange}
                  placeholder={t('customers.people.form.displayName.placeholder')}
                />
                {error ? <p className="text-xs text-status-error-text">{error}</p> : null}
              </div>
            ) : (
              <div className="mt-1 break-words text-base font-medium">{previewValue || placeholder}</div>
            )}
          </div>
          {!readOnly ? (
            <Button type="button" variant="ghost" size="sm" onClick={toggleEditing}>
              {editing ? (
                <>
                  <Check className="mr-2 h-4 w-4" />
                  {t('customers.people.form.displayName.done')}
                </>
              ) : (
                <>
                  <Pencil className="mr-2 h-4 w-4" />
                  {t('customers.people.form.displayName.edit')}
                </>
              )}
            </Button>
          ) : null}
        </div>
        {manualOverride && !readOnly ? (
          <div className="mt-3">
            <Button type="button" variant="ghost" size="sm" onClick={handleReset} disabled={!derived}>
              {t('customers.people.form.displayName.reset')}
            </Button>
          </div>
        ) : null}
      </div>
    )
  }

/**
 * Display name input for the person detail form, where the header shows the name read-only.
 * Follows the same rule as `createDisplayNameSection` and the update command: a name derived
 * from first + last follows them, and a custom one stays until the user resets it.
 */
function PersonDisplayNameInput({
  id,
  value,
  values,
  error,
  disabled,
  setValue,
  t,
}: CrudCustomFieldRenderProps & { t: Translator }) {
  const first = typeof values?.firstName === 'string' ? values.firstName : ''
  const last = typeof values?.lastName === 'string' ? values.lastName : ''
  const current = typeof value === 'string' ? value : ''
  const previousNamesRef = React.useRef({ first, last })

  React.useEffect(() => {
    const previous = previousNamesRef.current
    if (previous.first === first && previous.last === last) return
    previousNamesRef.current = { first, last }
    if (!isDerivedDisplayName(current, previous.first, previous.last)) return
    const derived = deriveDisplayName(first, last)
    if (derived !== current) setValue(derived)
  }, [current, first, last, setValue])

  return (
    <div className="space-y-2">
      <Input
        id={id}
        value={current}
        onChange={(event) => setValue(event.target.value)}
        placeholder={t('customers.people.form.displayName.placeholder')}
        aria-invalid={error ? true : undefined}
        disabled={disabled}
      />
      {disabled || isDerivedDisplayName(current, first, last) ? null : (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={!deriveDisplayName(first, last)}
          onClick={() => setValue(deriveDisplayName(first, last))}
        >
          {t('customers.people.form.displayName.reset')}
        </Button>
      )}
    </div>
  )
}

const createPersonDisplayNameField = (t: Translator): CrudField => ({
  id: 'displayName',
  label: t('customers.people.form.displayName.label'),
  type: 'custom',
  required: true,
  component: (props: CrudCustomFieldRenderProps) => <PersonDisplayNameInput {...props} t={t} />,
})

export const createPersonFormFields = (t: Translator, options?: PersonFormFieldOptions): CrudField[] => {
  const defaultCountryIso2 = options?.defaultCountryIso2
  const phoneCountries = options?.phoneCountries
  const canManageDictionaries = options?.canManageDictionaries !== false
  const contactSection = createSectionHeadingField('__contactInformationSection', t('customers.people.form.sections.contactInformation'))
  const companySection = createSectionHeadingField('__companyInformationSection', t('customers.people.form.sections.companyInformation'))
  const dictionaryFields: CrudField[] = dictionaryFieldDefinitions.map((definition) => ({
    id: definition.id,
    label: t(definition.labelKey),
    type: 'custom',
    layout: definition.layout ?? 'third',
    component: ({ value, setValue, values, disabled, labelId }: CrudCustomFieldRenderProps) => (
      <DictionarySelectField
        ariaLabelledBy={labelId}
        organizationId={readRecordOrganizationId(values)}
        kind={definition.kind}
        value={typeof value === 'string' ? value : undefined}
        onChange={(next) => setValue(next)}
        labels={buildDictionaryLabels(t, definition)}
        disabled={disabled}
        allowInlineCreate={canManageDictionaries && !disabled}
        showManage={canManageDictionaries && !disabled}
      />
    ),
  }))

  return [
    { id: 'displayName', label: t('customers.people.form.displayName.label'), type: 'text', required: true },
    { id: 'firstName', label: t('customers.people.form.firstName'), type: 'text', required: true, layout: 'half' },
    { id: 'lastName', label: t('customers.people.form.lastName'), type: 'text', required: true, layout: 'half' },
    {
      id: 'jobTitle',
      label: t('customers.people.form.jobTitle', 'Job title'),
      type: 'custom',
      layout: 'half',
      component: ({ value, setValue, values, disabled, labelId }: CrudCustomFieldRenderProps) => (
        <DictionarySelectField
          ariaLabelledBy={labelId}
          organizationId={readRecordOrganizationId(values)}
          kind="job-titles"
          value={typeof value === 'string' ? value : undefined}
          onChange={(next) => setValue(next)}
          labels={{
            placeholder: t('customers.people.form.jobTitle.placeholder', 'Select a job title'),
            addLabel: t('customers.people.form.dictionary.addJobTitle', 'Add job title'),
            addPrompt: t('customers.people.form.dictionary.promptJobTitle', 'Enter a new job title'),
            dialogTitle: t('customers.people.form.dictionary.dialogTitleJobTitle', 'Add job title'),
            valueLabel: t('customers.people.form.dictionary.valueLabel', 'Value'),
            valuePlaceholder: t('customers.people.form.dictionary.valuePlaceholder', 'Value'),
            labelLabel: t('customers.config.dictionaries.dialog.labelLabel', 'Label'),
            labelPlaceholder: t('customers.people.form.dictionary.labelPlaceholder', 'Display name shown in UI'),
            emptyError: t('customers.people.form.dictionary.errorRequired'),
            cancelLabel: t('customers.people.form.dictionary.cancel'),
            saveLabel: t('customers.people.form.dictionary.save'),
            successCreateLabel: undefined,
            errorLoad: t('customers.people.form.dictionary.errorLoad'),
            errorSave: t('customers.people.form.dictionary.error'),
            loadingLabel: t('customers.people.form.dictionary.loading'),
            manageTitle: t('customers.people.form.dictionary.manage'),
          }}
          disabled={disabled}
          allowInlineCreate={canManageDictionaries && !disabled}
          showManage={canManageDictionaries && !disabled}
        />
      ),
    },
    contactSection,
    createPrimaryEmailField(t),
    createPrimaryPhoneField(t, defaultCountryIso2, phoneCountries),
    companySection,
    {
      id: 'companyEntityId',
      label: t('customers.people.form.company'),
      type: 'custom',
      layout: 'half',
      component: ({ value, setValue, disabled, labelId }) => (
        <CompanySelectField
          ariaLabelledBy={labelId}
          value={typeof value === 'string' ? value : undefined}
          onChange={(next) => setValue(next)}
          canManageCompanies={options?.canManageCompanies}
          disabled={disabled}
          labels={{
            placeholder: t('customers.people.form.company.placeholder'),
            addLabel: t('customers.people.form.company.add'),
            addPrompt: t('customers.people.form.company.prompt'),
            dialogTitle: t('customers.people.form.company.dialogTitle'),
            inputLabel: t('customers.people.form.company.inputLabel'),
            inputPlaceholder: t('customers.people.form.company.inputPlaceholder'),
            emptyError: t('customers.people.form.dictionary.errorRequired'),
            cancelLabel: t('customers.people.form.dictionary.cancel'),
            saveLabel: t('customers.people.form.dictionary.save'),
            errorLoad: t('customers.people.form.dictionary.errorLoad'),
            errorSave: t('customers.people.form.dictionary.error'),
            loadingLabel: t('customers.people.form.company.loading'),
          }}
        />
      ),
    },
    ...dictionaryFields,
    createRelationshipHealthField(t, false),
    { id: 'description', label: t('customers.people.form.description'), type: 'textarea' },
    createCustomerAddressDraftsField(t, t('customers.people.detail.empty.addresses'), options?.addressDrafts),
  ]
}

export const createPersonFormGroups = (t: Translator): CrudFormGroup[] => [
  {
    id: 'details',
    title: t('customers.people.form.groups.details'),
    column: 1,
    component: createDisplayNameSection(t),
    fields: [
      'firstName',
      'lastName',
      '__contactInformationSection',
      'primaryEmail',
      'primaryPhone',
      '__companyInformationSection',
      'jobTitle',
      'companyEntityId',
      'status',
      'lifecycleStage',
      'relationshipHealth',
      'source',
    ],
  },
  {
    id: 'addresses',
    title: t('customers.people.form.groups.addresses'),
    column: 1,
    fields: ['addresses'],
  },
  {
    id: 'notes',
    title: t('customers.people.form.groups.notes'),
    column: 2,
    fields: ['description'],
  },
  {
    id: 'customFields',
    title: t('customers.people.form.groups.custom'),
    column: 2,
    kind: 'customFields',
  },
]

function initialHealthValues(native: unknown, legacy?: LegacyRelationshipHealth | null) {
  const relationshipHealth = normalizeRelationshipHealth(native)
  return {
    relationshipHealth,
    initialRelationshipHealth: relationshipHealth,
    ...(legacy !== undefined && {
      legacyRelationshipHealth: legacy?.value ?? null,
      legacyRelationshipHealthPromotable: legacy?.promotable ?? true,
      clearLegacyRelationshipHealth: false,
    }),
  }
}

function relationshipHealthChange(values: RelationshipHealthFormValues, options?: RelationshipHealthPayloadOptions) {
  const initial = options?.initialRelationshipHealth === undefined
    ? values.initialRelationshipHealth
    : options.initialRelationshipHealth
  const clearLegacy = options?.clearLegacyRelationshipHealth ?? values.clearLegacyRelationshipHealth
  if (clearLegacy) return null
  if (values.relationshipHealth === undefined || relationshipHealthEquals(values.relationshipHealth, initial)) return undefined
  return normalizeRelationshipHealth(values.relationshipHealth)
}

export function buildPersonPayload(
  values: PersonFormValues | PersonEditFormValues,
  organizationId?: string | null,
  options?: RelationshipHealthPayloadOptions,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {}

  const displayNameValue = typeof values.displayName === 'string' ? values.displayName.trim() : ''
  if (!displayNameValue) {
    throw new Error('DISPLAY_NAME_REQUIRED')
  }
  payload.displayName = displayNameValue
  payload.firstName = typeof values.firstName === 'string' ? values.firstName.trim() : ''
  payload.lastName = typeof values.lastName === 'string' ? values.lastName.trim() : ''

  const assign = (key: string, val?: string | null) => {
    if (val === null) {
      payload[key] = null
      return
    }
    const normalized = blankToUndefined(val)
    if (normalized !== undefined) payload[key] = normalized
  }

  assign('jobTitle', typeof values.jobTitle === 'string' ? values.jobTitle : undefined)
  assign('primaryEmail', typeof values.primaryEmail === 'string' ? values.primaryEmail : undefined)
  assign('primaryPhone', typeof values.primaryPhone === 'string' ? values.primaryPhone : undefined)
  assign('status', typeof values.status === 'string' ? values.status : undefined)
  assign('lifecycleStage', typeof values.lifecycleStage === 'string' ? values.lifecycleStage : undefined)
  const health = relationshipHealthChange(values, options)
  if (health !== undefined) payload.relationshipHealth = health
  assign('source', typeof values.source === 'string' ? values.source : undefined)
  assign(
    'companyEntityId',
    typeof values.companyEntityId === 'string'
      ? values.companyEntityId
      : values.companyEntityId === null
        ? null
        : undefined,
  )
  assign('description', typeof values.description === 'string' ? values.description : undefined)

  const customFields = collectCustomFieldValues(values, {
    transform: (value) => normalizeCustomFieldSubmitValue(value),
  })
  if (Object.keys(customFields).length) {
    payload.customFields = customFields
  }

  if (organizationId) payload.organizationId = organizationId

  return payload
}

export const createCompanyFormSchema = (options?: Pick<CustomerFormFieldOptions, 'includeRelationshipTypes'>) => {
  const schema = z
    .object({
      displayName: z.string().trim().min(1),
      parentCompanyId: z.string().uuid().or(z.literal('')).nullish(),
      primaryEmail: z
        .string()
        .trim()
        .email(CUSTOMER_EMAIL_INVALID_MESSAGE_KEY)
        .optional()
        .or(z.literal(''))
        .transform((val) => (val === '' ? undefined : val)),
      primaryPhone: z
        .string()
        .trim()
        .max(50)
        .refine((value) => isValidPhoneNumber(value), { message: CUSTOMER_PHONE_INVALID_MESSAGE_KEY })
        .optional()
        .or(z.literal(''))
        .transform((val) => (val === '' ? undefined : val))
        .optional(),
      status: z
        .string()
        .trim()
        .optional()
        .or(z.literal(''))
        .transform((val) => (val === '' ? undefined : val))
        .optional(),
      lifecycleStage: z
        .string()
        .trim()
        .optional()
        .or(z.literal(''))
        .transform((val) => (val === '' ? undefined : val))
        .optional(),
      relationshipHealth: z.string().trim().max(RELATIONSHIP_HEALTH_MAX_LENGTH, 'customers.relationshipHealth.tooLong').nullish(),
      source: z
        .string()
        .trim()
        .optional()
        .or(z.literal(''))
        .transform((val) => (val === '' ? undefined : val))
        .optional(),
      legalName: z
        .string()
        .trim()
        .optional()
        .or(z.literal(''))
        .transform((val) => (val === '' ? undefined : val))
        .optional(),
      brandName: z
        .string()
        .trim()
        .optional()
        .or(z.literal(''))
        .transform((val) => (val === '' ? undefined : val))
        .optional(),
      domain: z
        .string()
        .trim()
        .optional()
        .or(z.literal(''))
        .transform((val) => (val === '' ? undefined : val))
        .optional(),
      websiteUrl: z
        .string()
        .trim()
        .url(CUSTOMER_URL_INVALID_MESSAGE_KEY)
        .optional()
        .or(z.literal(''))
        .transform((val) => (val === '' ? undefined : val))
        .optional(),
      industry: z
        .string()
        .trim()
        .optional()
        .or(z.literal(''))
        .transform((val) => (val === '' ? undefined : val))
        .optional(),
      sizeBucket: z
        .string()
        .trim()
        .optional()
        .or(z.literal(''))
        .transform((val) => (val === '' ? undefined : val))
        .optional(),
      annualRevenue: z
        .string()
        .trim()
        .optional()
        .or(z.literal(''))
        .transform((val) => (val === '' ? undefined : val))
        .optional(),
      taxId: z
        .string()
        .trim()
        .max(COMPANY_TAX_ID_MAX_LENGTH, COMPANY_TAX_ID_TOO_LONG_MESSAGE_KEY)
        .optional()
        .or(z.literal(''))
        .transform((val) => (val === '' ? undefined : val))
        .optional(),
    })
    .passthrough()
  return options?.includeRelationshipTypes ? schema.extend({ relationshipType: companyRelationshipTypeListSchema.optional() }) : schema
}

export const createCompanyFormFields = (t: Translator, options?: CustomerFormFieldOptions): CrudField[] => {
  const defaultCountryIso2 = options?.defaultCountryIso2
  const phoneCountries = options?.phoneCountries
  const canManageDictionaries = options?.canManageDictionaries !== false
  const dictionaryFields: CrudField[] = companyDictionaryFieldDefinitions.map((definition) => ({
    id: definition.id,
    label: t(definition.labelKey),
    type: 'custom',
    layout: definition.layout ?? 'third',
    component: ({ value, setValue, values, disabled, labelId }: CrudCustomFieldRenderProps) => (
      <DictionarySelectField
        ariaLabelledBy={labelId}
        organizationId={readRecordOrganizationId(values)}
        kind={definition.kind}
        value={typeof value === 'string' ? value : undefined}
        onChange={(next) => setValue(next)}
        labels={buildDictionaryLabels(t, definition)}
        disabled={disabled}
        allowInlineCreate={canManageDictionaries && !disabled}
        showManage={canManageDictionaries && !disabled}
      />
    ),
  }))

  return [
    {
      id: 'displayName',
      label: t('customers.companies.form.displayName.label', 'Display name'),
      type: 'text',
      required: true,
    },
    {
      id: 'primaryEmail',
      label: t('customers.companies.detail.highlights.primaryEmail', 'Primary email'),
      type: 'text',
      layout: 'half',
      placeholder: t('customers.companies.form.primaryEmailPlaceholder', 'name@example.com'),
    },
    {
      id: 'primaryPhone',
      label: t('customers.companies.detail.highlights.primaryPhone', 'Primary phone'),
      type: 'custom',
      rendersOwnError: true,
      layout: 'half',
      component: ({ value, setValue, error, disabled, autoFocus, labelId }: CrudCustomFieldRenderProps) => (
        <PhoneNumberField
          ariaLabelledBy={labelId}
          value={typeof value === 'string' ? value : null}
          onValueChange={(next) => setValue(typeof next === 'string' ? next : '')}
          externalError={error}
          autoFocus={autoFocus}
          disabled={disabled}
          placeholder={t('customers.companies.form.primaryPhonePlaceholder', '+1 555 123 4567')}
          invalidLabel={t('customers.people.form.primaryPhone.invalid', 'Enter a valid phone number with country code (e.g. +1 212 555 1234)')}
          minDigits={7}
          defaultCountryIso2={defaultCountryIso2}
          countries={phoneCountries}
        />
      ),
    } as CrudField,
    ...dictionaryFields,
    createRelationshipHealthField(t, true),
    ...(options?.includeParentCompany
      ? [
          {
            id: 'parentCompanyId',
            label: t('customers.companies.form.parentCompany.label', 'Parent company'),
            type: 'custom',
            component: ({ value, values, setValue, setFormValue, disabled, error }: CrudCustomFieldRenderProps) => (
              <ParentCompanySelectField
                companyId={typeof values?.id === 'string' ? values.id : undefined}
                organizationId={readRecordOrganizationId(values)}
                value={typeof value === 'string' ? value : null}
                displayName={typeof values?.parentCompanyName === 'string' ? values.parentCompanyName : ''}
                onChange={(id, displayName) => {
                  setValue(id)
                  setFormValue?.('parentCompanyName', displayName)
                }}
                disabled={disabled}
                invalid={Boolean(error)}
              />
            ),
          } as CrudField,
        ]
      : []),
    ...(options?.includeRelationshipTypes
      ? [{
          id: 'relationshipType',
          label: t('customers.companies.relationshipTypes.label'),
          description: t('customers.companies.relationshipTypes.help'),
          type: 'custom',
          component: ({ id, labelId, value, values, setValue, disabled, error, autoFocus }: CrudCustomFieldRenderProps) => (
            <CompanyRelationshipTypeField
              id={id}
              ariaLabelledBy={labelId}
              companyId={typeof values?.id === 'string' ? values.id : undefined}
              organizationId={readRecordOrganizationId(values)}
              value={Array.isArray(value) ? value.filter((token): token is string => typeof token === 'string') : []}
              onChange={setValue}
              disabled={disabled}
              readOnly={options?.readOnlyRelationshipTypes}
              error={error}
              autoFocus={autoFocus}
            />
          ),
        } satisfies CrudField]
      : []),
    {
      id: 'legalName',
      label: t('customers.companies.detail.fields.legalName', 'Legal name'),
      type: 'text',
      layout: 'half',
    },
    {
      id: 'taxId',
      label: t('customers.companies.detail.fields.taxId', 'VAT ID'),
      type: 'text',
      layout: 'half',
      required: options?.requireTaxId ?? false,
      placeholder: t('customers.companies.detail.fields.taxIdPlaceholder', 'e.g. PL1234567890'),
    },
    {
      id: 'brandName',
      label: t('customers.companies.detail.fields.brandName', 'Brand name'),
      type: 'text',
      layout: 'half',
    },
    {
      id: 'domain',
      label: t('customers.companies.detail.fields.domain', 'Domain'),
      type: 'text',
      layout: 'half',
      placeholder: t('customers.companies.detail.fields.domainPlaceholder', 'example.com'),
      description: t('customers.companies.detail.fields.domainHelp', 'Use a plain domain like example.com.'),
    },
    {
      id: 'websiteUrl',
      label: t('customers.companies.detail.highlights.website', 'Website'),
      type: 'text',
      layout: 'half',
      placeholder: t('customers.companies.detail.highlights.websitePlaceholder', 'https://example.com'),
      description: t('customers.companies.detail.fields.websiteHelp', 'Use a full URL like https://example.com.'),
    },
    {
      id: 'industry',
      label: t('customers.companies.detail.highlights.industry', 'Industry'),
      type: 'text',
      layout: 'half',
    },
    {
      id: 'sizeBucket',
      label: t('customers.companies.detail.fields.sizeBucket', 'Company size'),
      type: 'text',
      layout: 'half',
    },
    {
      id: 'annualRevenue',
      label: t('customers.companies.detail.highlights.annualRevenue', 'Annual revenue'),
      type: 'text',
      layout: 'half',
      placeholder: t('customers.companies.detail.highlights.annualRevenuePlaceholder', 'Enter amount'),
    },
    {
      id: 'description',
      label: t('customers.companies.detail.fields.description', 'Description'),
      type: 'textarea',
    },
    createCustomerAddressDraftsField(t, t('customers.companies.detail.empty.addresses'), options?.addressDrafts),
  ]
}

type CompanyProfileOptions = Pick<CustomerFormFieldOptions, 'includeParentCompany' | 'includeRelationshipTypes'>

export const createCompanyFormGroups = (t: Translator, options?: CompanyProfileOptions): CrudFormGroup[] => [
  {
    id: 'details',
    title: t('customers.companies.form.groups.details'),
    column: 1,
    fields: ['displayName', 'primaryEmail', 'primaryPhone', 'status', 'lifecycleStage', 'relationshipHealth', 'source'],
  },
  {
    id: 'profile',
    title: t('customers.companies.form.groups.profile'),
    column: 1,
    fields: [
      'legalName', 'taxId', 'brandName', 'domain', 'websiteUrl', 'industry', 'sizeBucket', 'annualRevenue',
      ...(options?.includeParentCompany ? ['parentCompanyId'] : []),
      ...(options?.includeRelationshipTypes ? ['relationshipType'] : []),
    ],
  },
  {
    id: 'addresses',
    title: t('customers.companies.form.groups.addresses'),
    column: 1,
    fields: ['addresses'],
  },
  {
    id: 'notes',
    title: t('customers.companies.form.groups.notes'),
    column: 2,
    fields: ['description'],
  },
  {
    id: 'customFields',
    title: t('customers.companies.form.groups.custom'),
    column: 2,
    kind: 'customFields',
    hiddenCustomFieldKeys: [RELATIONSHIP_HEALTH_LEGACY_CF_KEY],
  },
]

function normalizeRelationshipTypes(tokens: readonly string[]): string[] {
  return [...new Set(tokens.map(normalizeCompanyRelationshipToken))].sort(compareCompanyRelationshipTokens)
}

type CompanyRelationshipPayloadOptions = RelationshipHealthPayloadOptions & Pick<CustomerFormFieldOptions, 'includeRelationshipTypes'> & {
  /** The stored set the form was loaded with. Edit callers that set `includeRelationshipTypes` must pass it, because an unchanged selection is omitted from the payload. */
  initialRelationshipType?: readonly string[]
}

export function buildCompanyPayload(
  values: CompanyFormValues | CompanyEditFormValues,
  organizationId?: string | null,
  locale?: string,
  options?: CompanyRelationshipPayloadOptions,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {}

  const displayNameValue = blankToUndefined(
    typeof values.displayName === 'string' ? values.displayName : undefined,
  )
  if (!displayNameValue) {
    throw new Error('DISPLAY_NAME_REQUIRED')
  }
  payload.displayName = displayNameValue
  if (options?.includeRelationshipTypes && Array.isArray(values.relationshipType)) {
    const selected = normalizeRelationshipTypes(values.relationshipType)
    const initial = normalizeRelationshipTypes(options.initialRelationshipType ?? [])
    if (initial.length !== selected.length || selected.some((token, index) => token !== initial[index])) {
      payload.relationshipType = selected
    }
  }

  const assign = (key: string, val?: string) => {
    const normalized = blankToUndefined(val)
    if (normalized !== undefined) payload[key] = normalized
  }

  assign('parentCompanyId', typeof values.parentCompanyId === 'string' ? values.parentCompanyId.toLowerCase() : undefined)
  assign('primaryEmail', typeof values.primaryEmail === 'string' ? values.primaryEmail : undefined)
  assign('primaryPhone', typeof values.primaryPhone === 'string' ? values.primaryPhone : undefined)
  assign('status', typeof values.status === 'string' ? values.status : undefined)
  assign('lifecycleStage', typeof values.lifecycleStage === 'string' ? values.lifecycleStage : undefined)
  const health = relationshipHealthChange(values, options)
  if (health !== undefined) payload.relationshipHealth = health
  assign('source', typeof values.source === 'string' ? values.source : undefined)
  assign('legalName', typeof values.legalName === 'string' ? values.legalName : undefined)
  assign('taxId', typeof values.taxId === 'string' ? values.taxId : undefined)
  assign('brandName', typeof values.brandName === 'string' ? values.brandName : undefined)
  assign('domain', typeof values.domain === 'string' ? values.domain?.toLowerCase() : undefined)
  assign('websiteUrl', typeof values.websiteUrl === 'string' ? values.websiteUrl : undefined)
  assign('industry', typeof values.industry === 'string' ? values.industry : undefined)
  assign('sizeBucket', typeof values.sizeBucket === 'string' ? values.sizeBucket : undefined)
  assign('description', typeof values.description === 'string' ? values.description : undefined)

  const rawRevenue = typeof values.annualRevenue === 'string' ? values.annualRevenue.trim() : ''
  if (rawRevenue.length) {
    const exactRevenue = parseLocaleDecimal(rawRevenue, locale)
    if (exactRevenue === null || isNegativeDecimal(exactRevenue) || !isWithinDecimalCaps(exactRevenue)) {
      throw new Error('ANNUAL_REVENUE_INVALID')
    }
    payload.annualRevenue = exactRevenue
  }

  const customFields = withoutLegacyRelationshipHealth(collectCustomFieldValues(values, {
    transform: (value) => normalizeCustomFieldSubmitValue(value),
  }))
  if (Object.keys(customFields).length) {
    payload.customFields = customFields
  }

  if (organizationId) payload.organizationId = organizationId

  return payload
}

// ---------------------------------------------------------------------------
// Edit-mode types
// ---------------------------------------------------------------------------

// URL/email/phone fields are clearable on edit: blanking a previously-set value transmits null,
// so the edit-form value types widen to `string | null` to match the edit-schema output. See #2526.
export type CompanyEditFormValues = Omit<
  CompanyFormValues,
  | 'addresses'
  | 'primaryEmail'
  | 'primaryPhone'
  | 'websiteUrl'
  | 'domain'
  | 'legalName'
  | 'brandName'
  | 'sizeBucket'
  | 'annualRevenue'
  | 'taxId'
  | 'description'
> & RelationshipHealthFormValues & {
  id: string
  parentCompanyId?: string | null
  relationshipType?: string[]
  organizationId?: string | null
  primaryEmail?: string | null
  primaryPhone?: string | null
  websiteUrl?: string | null
  domain?: string | null
  legalName?: string | null
  brandName?: string | null
  sizeBucket?: string | null
  annualRevenue?: string | null
  taxId?: string | null
  description?: string | null
}

export type PersonEditFormValues = Omit<PersonFormValues, 'addresses' | 'primaryEmail' | 'primaryPhone'> & RelationshipHealthFormValues & {
  id: string
  organizationId?: string | null
  department?: string
  primaryEmail?: string | null
  primaryPhone?: string | null
  linkedInUrl?: string | null
  twitterUrl?: string | null
}

// ---------------------------------------------------------------------------
// Edit-mode schemas
// ---------------------------------------------------------------------------

const optionalString = () =>
  z
    .string()
    .trim()
    .optional()
    .or(z.literal(''))
    .transform((val) => (val === '' ? undefined : val))
    .optional()

// Edit-mode URL/email/phone fields map to nullable columns and must be clearable: blanking a
// previously-set value transforms '' → null so the payload builder can transmit an explicit
// clear (omitting the key can never remove an existing value). Create-mode schemas keep the
// '' → undefined transform. See #2526.
const clearableUrlField = () =>
  z
    .string()
    .trim()
    .url(CUSTOMER_URL_INVALID_MESSAGE_KEY)
    .optional()
    .or(z.literal(''))
    .transform((val) => (val === '' ? null : val))
    .optional()

const clearableEmailField = () =>
  z
    .string()
    .trim()
    .email(CUSTOMER_EMAIL_INVALID_MESSAGE_KEY)
    .optional()
    .or(z.literal(''))
    .transform((val) => (val === '' ? null : val))
    .optional()

// Domain maps to a nullable column; on edit a blanked value must transmit null
// (not undefined) so it actually clears — mirroring the website field. See #2529.
const clearableDomainField = () =>
  z
    .string()
    .trim()
    .max(200)
    .optional()
    .or(z.literal(''))
    .transform((val) => (val === '' ? null : val))
    .optional()

// Plain optional string fields that map to nullable columns (legal name, brand name,
// company size, annual revenue, description). On edit a blanked value must transmit null
// so it actually clears — create-mode keeps the '' → undefined transform. See #3050.
const clearableTextField = (limit?: { maxLength: number; tooLongMessage: string }) =>
  (limit ? z.string().trim().max(limit.maxLength, limit.tooLongMessage) : z.string().trim())
    .optional()
    .or(z.literal(''))
    .transform((val) => (val === '' ? null : val))
    .optional()

const clearablePhoneField = () =>
  z
    .string()
    .trim()
    .max(50)
    .refine((value) => value === '' || isValidPhoneNumber(value), { message: CUSTOMER_PHONE_INVALID_MESSAGE_KEY })
    .optional()
    .or(z.literal(''))
    .transform((val) => (val === '' ? null : val))
    .optional()

export const createCompanyEditSchema = (options?: Pick<CustomerFormFieldOptions, 'includeRelationshipTypes'>) =>
  createCompanyFormSchema(options).extend({
    id: z.string().uuid(),
    primaryEmail: clearableEmailField(),
    primaryPhone: clearablePhoneField(),
    websiteUrl: clearableUrlField(),
    domain: clearableDomainField(),
    legalName: clearableTextField(),
    brandName: clearableTextField(),
    sizeBucket: clearableTextField(),
    annualRevenue: clearableTextField(),
    taxId: clearableTextField({ maxLength: COMPANY_TAX_ID_MAX_LENGTH, tooLongMessage: COMPANY_TAX_ID_TOO_LONG_MESSAGE_KEY }),
    description: clearableTextField(),
  })

export const createPersonEditSchema = () =>
  createPersonFormSchema().extend({
    id: z.string().uuid(),
    department: optionalString(),
    primaryEmail: clearableEmailField(),
    primaryPhone: clearablePhoneField(),
    linkedInUrl: clearableUrlField(),
    twitterUrl: clearableUrlField(),
  })

// ---------------------------------------------------------------------------
// Edit-mode fields
// ---------------------------------------------------------------------------

const buildIndustryLabels = (t: Translator): DictionarySelectLabels => ({
  placeholder: t('customers.companies.form.industry.placeholder', 'Select industry…'),
  addLabel: t('customers.companies.form.dictionary.addIndustry', 'Add industry'),
  addPrompt: t('customers.companies.form.dictionary.promptIndustry', 'Enter a new industry.'),
  dialogTitle: t('customers.companies.form.dictionary.dialogTitleIndustry', 'Add industry'),
  valueLabel: t('customers.people.form.dictionary.valueLabel', 'Value'),
  valuePlaceholder: t('customers.people.form.dictionary.valuePlaceholder', 'Value'),
  labelLabel: t('customers.config.dictionaries.dialog.labelLabel', 'Label'),
  labelPlaceholder: t('customers.people.form.dictionary.labelPlaceholder', 'Display name shown in UI'),
  emptyError: t('customers.people.form.dictionary.errorRequired'),
  cancelLabel: t('customers.people.form.dictionary.cancel'),
  saveLabel: t('customers.people.form.dictionary.save'),
  successCreateLabel: undefined,
  errorLoad: t('customers.people.form.dictionary.errorLoad'),
  errorSave: t('customers.people.form.dictionary.error'),
  loadingLabel: t('customers.people.form.dictionary.loading'),
  manageTitle: t('customers.people.form.dictionary.manage'),
})

export const createCompanyEditFields = (t: Translator, options?: CustomerFormFieldOptions): CrudField[] => {
  const baseFields = createCompanyFormFields(t, options)
  const canManageDictionaries = options?.canManageDictionaries !== false
  const industryLabels = buildIndustryLabels(t)

  return baseFields.map((field) => {
    if (field.id === 'industry') {
      return {
        id: 'industry',
        label: t('customers.companies.detail.fields.industry', 'Industry'),
        type: 'custom',
        layout: 'half',
        component: ({ value, setValue, values, disabled, labelId }: CrudCustomFieldRenderProps) => (
          <DictionarySelectField
            ariaLabelledBy={labelId}
            organizationId={readRecordOrganizationId(values)}
            kind={'industries' as CustomerDictionaryKind}
            value={typeof value === 'string' ? value : undefined}
            onChange={(next) => setValue(next)}
            labels={industryLabels}
            disabled={disabled}
            allowInlineCreate={canManageDictionaries && !disabled}
            showManage={canManageDictionaries && !disabled}
          />
        ),
      } as CrudField
    }
    return field
  })
}

export const createPersonEditFields = (t: Translator, options?: PersonEditFieldOptions): CrudField[] => {
  const baseFields = createPersonFormFields(t, options)
    .filter((field) => options?.canViewCompanies !== false || field.id !== 'companyEntityId')
    .map((field) => field.id === 'displayName' ? createPersonDisplayNameField(t) : field)
  return [
    ...baseFields,
    {
      id: 'department',
      label: t('customers.people.form.department', 'Department'),
      type: 'text',
      layout: 'half',
    },
    {
      id: 'linkedInUrl',
      label: t('customers.people.form.linkedInUrl', 'LinkedIn URL'),
      type: 'text',
      layout: 'half',
      placeholder: t('customers.people.form.linkedInUrl.placeholder', 'https://linkedin.com/in/...'),
    },
    {
      id: 'twitterUrl',
      label: t('customers.people.form.twitterUrl', 'Twitter / X URL'),
      type: 'text',
      layout: 'half',
      placeholder: t('customers.people.form.twitterUrl.placeholder', 'https://x.com/...'),
    },
  ]
}

// ---------------------------------------------------------------------------
// Edit-mode groups
// ---------------------------------------------------------------------------

export const createCompanyEditGroups = (t: Translator): CrudFormGroup[] => [
  {
    id: 'details',
    title: t('customers.companies.form.groups.details'),
    column: 1,
    fields: ['displayName', 'primaryEmail', 'primaryPhone', 'status', 'lifecycleStage', 'relationshipHealth', 'source'],
  },
  {
    id: 'roles',
    title: t('customers.roles.groupTitle', 'Roles'),
    column: 1,
    component: ({ values }: CrudFormGroupComponentProps) => (
      values.id ? (
        <RolesSection
          entityType="company"
          entityId={values.id as string}
          entityName={typeof values.displayName === 'string' ? values.displayName : null}
        />
      ) : null
    ),
  },
  {
    id: 'profile',
    title: t('customers.companies.form.groups.profile'),
    column: 1,
    fields: ['legalName', 'taxId', 'brandName', 'domain', 'websiteUrl', 'industry', 'sizeBucket', 'annualRevenue'],
  },
  {
    id: 'notes',
    title: t('customers.companies.form.groups.notes'),
    column: 2,
    fields: ['description'],
  },
  {
    id: 'customFields',
    title: t('customers.companies.form.groups.custom'),
    column: 2,
    kind: 'customFields',
    hiddenCustomFieldKeys: [RELATIONSHIP_HEALTH_LEGACY_CF_KEY],
  },
]

/**
 * Groups for the "Dane firmy" tab layout (Figma SPEC-048 mockup).
 * All zone-1 groups stay in a single vertical stack so drag-and-drop ordering
 * applies consistently across every section and persists per page type.
 */
export const createCompanyDaneFiremyGroups = (t: Translator, options?: CompanyProfileOptions): CrudFormGroup[] => [
  {
    id: 'identity',
    title: t('customers.companies.form.groups.identity', 'Tożsamość').toUpperCase(),
    column: 1,
    fields: ['displayName', 'legalName', 'taxId', 'brandName'],
  },
  {
    id: 'contact',
    title: t('customers.companies.form.groups.contact', 'Kontakt').toUpperCase(),
    column: 1,
    fields: ['primaryEmail', 'primaryPhone', 'domain', 'websiteUrl'],
  },
  {
    id: 'classification',
    title: t('customers.companies.form.groups.classification', 'Klasyfikacja').toUpperCase(),
    column: 1,
    fields: ['status', 'lifecycleStage', 'relationshipHealth', 'source'],
  },
  {
    id: 'businessProfile',
    title: t('customers.companies.form.groups.businessProfile', 'Profil biznesowy').toUpperCase(),
    column: 1,
    fields: [
      'industry', 'sizeBucket', 'annualRevenue',
      ...(options?.includeParentCompany ? ['parentCompanyId'] : []),
      ...(options?.includeRelationshipTypes ? ['relationshipType'] : []),
    ],
  },
  {
    id: 'notes',
    title: t('customers.companies.form.groups.notes', 'Notatki'),
    column: 1,
    fields: ['description'],
  },
  {
    id: 'customFields',
    title: t('customers.companies.form.groups.customAttributes', 'Atrybuty niestandardowe'),
    column: 1,
    kind: 'customFields',
    hiddenCustomFieldKeys: [RELATIONSHIP_HEALTH_LEGACY_CF_KEY],
  },
]

export const createPersonEditGroups = (t: Translator): CrudFormGroup[] => [
  {
    id: 'details',
    title: t('customers.people.form.groups.details'),
    column: 1,
    fields: [
      'firstName',
      'lastName',
      '__contactInformationSection',
      'primaryEmail',
      'primaryPhone',
      '__companyInformationSection',
      'jobTitle',
      'companyEntityId',
      'status',
      'lifecycleStage',
      'relationshipHealth',
      'source',
    ],
    component: createDisplayNameSection(t),
  },
  {
    id: 'roles',
    title: t('customers.roles.groupTitle', 'Roles'),
    column: 1,
    component: ({ values }: CrudFormGroupComponentProps) => (
      values.id ? (
        <RolesSection
          entityType="person"
          entityId={values.id as string}
          entityName={typeof values.displayName === 'string' ? values.displayName : null}
        />
      ) : null
    ),
  },
  {
    id: 'social',
    title: t('customers.people.form.groups.social', 'Social & links'),
    column: 1,
    fields: ['department', 'linkedInUrl', 'twitterUrl'],
  },
  {
    id: 'notes',
    title: t('customers.people.form.groups.notes'),
    column: 2,
    fields: ['description'],
  },
  {
    id: 'customFields',
    title: t('customers.people.form.groups.custom'),
    column: 2,
    kind: 'customFields',
  },
]

/**
 * Groups for the Person v2 "Dane osobowe" Figma layout (SPEC-048 mockup).
 * All groups in column 1 (Zone 1). Notes handled separately in Zone 2 tabs.
 */
export const createPersonPersonalDataGroups = (
  t: Translator,
  options?: { entityName?: string | null; canViewCompanies?: boolean },
): CrudFormGroup[] => {
  const entityName = options?.entityName?.trim() || null
  const rolesTitle = entityName
    ? t('customers.roles.groupTitle.person', 'My roles with {{name}}', { name: entityName })
    : t('customers.people.form.groups.roles', 'My roles')
  return [
    {
      id: 'personalDataDisplay',
      title: t('customers.people.form.groups.displayName', 'Display name'),
      column: 1,
      bare: true,
      component: () => null,
    },
    {
      id: 'personalData',
      title: t('customers.people.form.groups.personalData', 'Personal data'),
      column: 1,
      fields: ['firstName', 'lastName', 'displayName', 'jobTitle', 'primaryEmail', 'primaryPhone'],
    },
    {
      id: 'companyRole',
      title: t('customers.people.form.groups.companyRole', 'Company & role'),
      column: 1,
      fields: [
        ...(options?.canViewCompanies !== false ? ['companyEntityId'] : []),
        'status',
        'lifecycleStage',
        'relationshipHealth',
        'source',
      ],
    },
    {
      id: 'customFields',
      title: t('customers.people.form.groups.customAttributes', 'Custom attributes'),
      column: 1,
      kind: 'customFields',
    },
    {
      id: 'roles',
      title: rolesTitle,
      column: 1,
      component: ({ values }: CrudFormGroupComponentProps) => (
        values.id ? (
          <RolesSection
            entityType="person"
            entityId={values.id as string}
            entityName={typeof values.displayName === 'string' ? values.displayName : null}
          />
        ) : null
      ),
    },
  ]
}

// ---------------------------------------------------------------------------
// Edit-mode payload builders
// ---------------------------------------------------------------------------

// On edit, optional URL/email/phone fields that map to nullable columns must transmit an explicit
// `null` when the user blanks a previously-set value — omitting the key can never clear it.
// The base create-mode builders omit blanks (correct for create), so the edit builders
// override these clearable fields here. See #2526.
const assignClearable = (payload: Record<string, unknown>, key: string, raw: unknown): void => {
  if (raw === null) {
    payload[key] = null
    return
  }
  if (typeof raw !== 'string') return
  const trimmed = raw.trim()
  payload[key] = trimmed.length ? trimmed : null
}

export function buildCompanyEditPayload(
  values: CompanyEditFormValues,
  organizationId?: string | null,
  locale?: string,
  options?: CompanyRelationshipPayloadOptions & { initialParentCompanyId?: string | null },
): Record<string, unknown> {
  const payload = buildCompanyPayload(values, organizationId, locale, options)
  payload.id = values.id
  const parentCompanyId = payload.parentCompanyId ?? null
  const initialParentCompanyId = options?.initialParentCompanyId?.trim().toLowerCase() || null
  const includeParentCompany = options && ('initialParentCompanyId' in options || Object.keys(options).length === 0)
  if (includeParentCompany && values.parentCompanyId !== undefined && parentCompanyId !== initialParentCompanyId) {
    payload.parentCompanyId = parentCompanyId
  } else {
    delete payload.parentCompanyId
  }

  assignClearable(payload, 'primaryEmail', values.primaryEmail)
  assignClearable(payload, 'primaryPhone', values.primaryPhone)
  assignClearable(payload, 'websiteUrl', values.websiteUrl)
  assignClearable(payload, 'domain', typeof values.domain === 'string' ? values.domain.toLowerCase() : values.domain)

  // Plain nullable string fields that must transmit null when blanked on edit (#3050).
  assignClearable(payload, 'legalName', values.legalName)
  assignClearable(payload, 'taxId', values.taxId)
  assignClearable(payload, 'brandName', values.brandName)
  assignClearable(payload, 'sizeBucket', values.sizeBucket)
  assignClearable(payload, 'description', values.description)

  // Annual revenue maps to a nullable numeric column: a blanked value must clear it.
  // Non-empty values are already validated/normalized by buildCompanyPayload; an omitted
  // (undefined) value stays a no-op like the other clearable fields. (#3050)
  const annualRevenueRaw = values.annualRevenue
  const annualRevenueBlank =
    annualRevenueRaw === null ||
    (typeof annualRevenueRaw === 'string' && annualRevenueRaw.trim().length === 0)
  if (annualRevenueBlank) payload.annualRevenue = null

  return payload
}

export function buildPersonEditPayload(
  values: PersonEditFormValues,
  organizationId?: string | null,
  options?: RelationshipHealthPayloadOptions,
): Record<string, unknown> {
  const payload = buildPersonPayload(values, organizationId, options)
  payload.id = values.id

  const department = typeof values.department === 'string' ? values.department.trim() : ''
  if (department.length) payload.department = department

  assignClearable(payload, 'primaryEmail', values.primaryEmail)
  assignClearable(payload, 'primaryPhone', values.primaryPhone)
  assignClearable(payload, 'linkedInUrl', values.linkedInUrl)
  assignClearable(payload, 'twitterUrl', values.twitterUrl)

  return payload
}

// ---------------------------------------------------------------------------
// Overview types (shared between v1 and v2 detail pages)
// ---------------------------------------------------------------------------

import type {
  TagSummary,
  CommentSummary,
  ActivitySummary,
  DealSummary,
  TodoLinkSummary,
  InteractionSummary,
} from './detail/types'

export type { TagSummary, CommentSummary, ActivitySummary, DealSummary, TodoLinkSummary, InteractionSummary }

export type CompanyPersonSummary = {
  id: string
  displayName: string
  primaryEmail?: string | null
  primaryPhone?: string | null
  status?: string | null
  lifecycleStage?: string | null
  jobTitle?: string | null
  department?: string | null
  createdAt?: string | null
  organizationId?: string | null
  source?: string | null
  temperature?: string | null
  linkedAt?: string | null
}

export type CompanyOverview = {
  parentCompanyId?: string | null
  parentCompany?: z.infer<typeof companyRefSchema> | null
  company: {
    id: string
    displayName: string
    relationshipType?: string[]
    description?: string | null
    ownerUserId?: string | null
    primaryEmail?: string | null
    primaryPhone?: string | null
    status?: string | null
    lifecycleStage?: string | null
    relationshipHealth?: string | null
    source?: string | null
    lastContactedAt?: string | null
    nextInteractionAt?: string | null
    nextInteractionName?: string | null
    nextInteractionRefId?: string | null
    nextInteractionIcon?: string | null
    nextInteractionColor?: string | null
    temperature?: string | null
    renewalQuarter?: string | null
    organizationId?: string | null
    updatedAt?: string | null
  }
  profile: {
    id: string
    legalName?: string | null
    brandName?: string | null
    domain?: string | null
    websiteUrl?: string | null
    industry?: string | null
    sizeBucket?: string | null
    taxId?: string | null
    annualRevenue?: string | null
  } | null
  customFields: Record<string, unknown>
  tags: TagSummary[]
  comments: CommentSummary[]
  activities: ActivitySummary[]
  interactions: InteractionSummary[]
  deals: DealSummary[]
  todos: TodoLinkSummary[]
  people: CompanyPersonSummary[]
  counts?: {
    comments: number
    activities: number
    interactions: number
    todos: number
    deals: number
    people: number
    addresses: number
    tags: number
  }
  plannedActivitiesPreview?: InteractionSummary[]
  kpis?: {
    activeDealsBreakdown?: CompanyDealBreakdown
    ltvBreakdown?: CompanyDealBreakdown
    activeDealsCount: number
    activeDealsValue: number | null
    dealCurrency: string | null
    activityCount: number
    activityTrend: {
      value: number
      direction: 'up' | 'down' | 'unchanged'
    } | null
    ltvValue: number | null
    ltvCurrency?: string | null
    completedDealsCount: number
    clientTenureYears: number | null
  }
  interactionMode?: 'canonical' | 'legacy'
  viewer?: {
    userId: string | null
    name?: string | null
    email?: string | null
  } | null
}

export type PersonOverview = {
  canViewCompanies?: boolean
  person: {
    id: string
    displayName: string
    description?: string | null
    ownerUserId?: string | null
    primaryEmail?: string | null
    primaryPhone?: string | null
    status?: string | null
    lifecycleStage?: string | null
    relationshipHealth?: string | null
    source?: string | null
    temperature?: string | null
    renewalQuarter?: string | null
    lastContactedAt?: string | null
    nextInteractionAt?: string | null
    nextInteractionName?: string | null
    nextInteractionRefId?: string | null
    nextInteractionIcon?: string | null
    nextInteractionColor?: string | null
    organizationId?: string | null
    updatedAt?: string | null
    updated_at?: string | null
  }
  profile: {
    id: string
    firstName?: string | null
    lastName?: string | null
    preferredName?: string | null
    jobTitle?: string | null
    department?: string | null
    seniority?: string | null
    timezone?: string | null
    linkedInUrl?: string | null
    twitterUrl?: string | null
    companyEntityId?: string | null
  } | null
  customFields: Record<string, unknown>
  tags: TagSummary[]
  comments: CommentSummary[]
  activities: ActivitySummary[]
  interactions: InteractionSummary[]
  deals: DealSummary[]
  todos: TodoLinkSummary[]
  counts?: {
    comments: number
    activities: number
    interactions: number
    todos: number
    deals: number
    companies: number
    addresses: number
    tags: number
  }
  plannedActivitiesPreview?: InteractionSummary[]
  interactionMode?: 'canonical' | 'legacy'
  /** Whether this person is the primary contact for any linked company. */
  isPrimary?: boolean
  companies?: Array<{
    id: string
    displayName: string
    isPrimary: boolean
  }>
  company?: {
    id: string
    displayName: string
  } | null
  viewer?: {
    userId: string | null
    name?: string | null
    email?: string | null
  } | null
}

// ---------------------------------------------------------------------------
// API response → form values mapping
// ---------------------------------------------------------------------------

export function mapCompanyOverviewToFormValues(overview: CompanyOverview, locale = 'en'): Partial<CompanyEditFormValues> {
  const rawPhone = overview.company.primaryPhone
  const phoneValue = rawPhone == null ? '' : String(rawPhone)
  const annualRevenue = overview.profile?.annualRevenue ?? ''
  return {
    ...extractResponseEnricherNamespaces(overview.company),
    id: overview.company.id,
    updatedAt: overview.company.updatedAt,
    ...initialHealthValues(overview.company.relationshipHealth, readLegacyRelationshipHealthState(overview.customFields)),
    organizationId: overview.company.organizationId ?? null,
    parentCompanyId: overview.parentCompanyId ?? '',
    parentCompanyName: overview.parentCompany?.displayName ?? '',
    ...(Array.isArray(overview.company.relationshipType) && { relationshipType: overview.company.relationshipType }),
    displayName: coerceDisplayName(overview.company.displayName),
    primaryEmail: overview.company.primaryEmail ?? '',
    primaryPhone: phoneValue,
    status: overview.company.status ?? '',
    lifecycleStage: overview.company.lifecycleStage ?? '',
    source: overview.company.source ?? '',
    description: overview.company.description ?? '',
    legalName: overview.profile?.legalName ?? '',
    brandName: overview.profile?.brandName ?? '',
    domain: overview.profile?.domain ?? '',
    websiteUrl: overview.profile?.websiteUrl ?? '',
    industry: overview.profile?.industry ?? '',
    sizeBucket: overview.profile?.sizeBucket ?? '',
    taxId: overview.profile?.taxId ?? '',
    annualRevenue: isDecimalInput(annualRevenue) ? formatLocaleDecimalInput(annualRevenue, locale) : annualRevenue,
    ...extractCustomFieldEntries({ customFields: withoutLegacyRelationshipHealth(overview.customFields ?? {}) }),
  }
}

export function mapPersonOverviewToFormValues(overview: PersonOverview): Partial<PersonEditFormValues> {
  const rawPhone = overview.person.primaryPhone
  const phoneValue = rawPhone == null ? '' : String(rawPhone)
  return {
    ...extractResponseEnricherNamespaces(overview.person),
    id: overview.person.id,
    updatedAt: overview.person.updatedAt,
    ...initialHealthValues(overview.person.relationshipHealth),
    organizationId: overview.person.organizationId ?? null,
    displayName: coerceDisplayName(overview.person.displayName),
    firstName: overview.profile?.firstName ?? '',
    lastName: overview.profile?.lastName ?? '',
    primaryEmail: overview.person.primaryEmail ?? '',
    primaryPhone: phoneValue,
    companyEntityId: overview.profile?.companyEntityId ?? '',
    jobTitle: overview.profile?.jobTitle ?? '',
    status: overview.person.status ?? '',
    lifecycleStage: overview.person.lifecycleStage ?? '',
    source: overview.person.source ?? '',
    description: overview.person.description ?? '',
    department: overview.profile?.department ?? '',
    linkedInUrl: overview.profile?.linkedInUrl ?? '',
    twitterUrl: overview.profile?.twitterUrl ?? '',
    ...extractCustomFieldEntries({ customFields: overview.customFields }),
  }
}
