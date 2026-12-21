'use client'

import * as React from 'react'
import { ChevronDown } from 'lucide-react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { buildCountryOptions } from '@open-mercato/shared/lib/location/countries'
import type { CrudField } from '@open-mercato/ui/backend/CrudForm'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  Dropdown, DropdownContent, DropdownEmpty, DropdownInput, DropdownItem, DropdownList, DropdownTrigger,
} from '@open-mercato/ui/primitives/dropdown'
import { FormField } from '@open-mercato/ui/primitives/form-field'
import { Input } from '@open-mercato/ui/primitives/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import type { CompanyIdentifierDraft } from '../../data/validators'
import { isCompanyIdentifierCountry, listCompanyIdentifierTypes } from '../../lib/companyIdentifierTypes'
import { CompanyIdentifierPreview } from './CompanyIdentifierPreview'
import type { IdentifierPreviews } from './useIdentifierPreviews'
import { checkIdentifier, editorInputSchema, emptyIdentifier, type IdentifierEditOptions } from './identifierInputs'

export { emptyIdentifier, readIdentifier, rethrowIdentifierError } from './identifierInputs'

type Props = IdentifierEditOptions & {
  companyEntityId?: string
  previews?: IdentifierPreviews
  draft: CompanyIdentifierDraft
  onChange: (draft: CompanyIdentifierDraft) => void
  disabled?: boolean
  showErrors?: boolean
  fieldError?: string
  autoFocus?: boolean
  focusFrom?: React.RefObject<HTMLButtonElement | null>
}

const CUSTOM_TYPE = '__other'

function IdentifierCountry({ country, allowed, optional, disabled, error, onChange }: {
  country: string
  allowed?: readonly string[]
  optional: boolean
  disabled?: boolean
  error?: string
  onChange: (country: string) => void
}) {
  const t = useT()
  const locale = useLocale()
  const [open, setOpen] = React.useState(false)
  const options = React.useMemo(() => buildCountryOptions({ locale })
    .filter(({ code }) => isCompanyIdentifierCountry(code) && (!allowed || allowed.includes(code))), [locale, allowed])
  const label = t('customers.identifiers.editor.country')
  const placeholder = t(optional ? 'customers.identifiers.editor.unspecified' : 'customers.identifiers.editor.chooseCountry')
  const select = (code: string) => {
    onChange(code)
    setOpen(false)
  }
  return (
    <Dropdown open={open && !disabled} onOpenChange={setOpen}>
      <FormField label={label} required={!optional} error={error} className="min-w-0">
        <DropdownTrigger asChild>
          <Button type="button" variant="outline" role="combobox" disabled={disabled} className="w-full justify-between font-normal">
            <span className="truncate">{options.find(({ code }) => code === country)?.label ?? placeholder}</span>
            <ChevronDown className="size-4" aria-hidden />
          </Button>
        </DropdownTrigger>
      </FormField>
      <DropdownContent align="start" aria-label={label} commandProps={{ label }}>
        <DropdownInput placeholder={t('customers.identifiers.editor.chooseCountry')} aria-label={label} />
        <DropdownList>
          <DropdownEmpty>{t('customers.identifiers.editor.noCountry')}</DropdownEmpty>
          {optional && <DropdownItem checked={!country} onSelect={() => select('')}>{placeholder}</DropdownItem>}
          {options.map(({ code, label: name }) => (
            <DropdownItem key={code} value={code} keywords={[name]} checked={country === code} onSelect={() => select(code)}>
              {name}
            </DropdownItem>
          ))}
        </DropdownList>
      </DropdownContent>
    </Dropdown>
  )
}

export function CompanyIdentifierEditor({
  companyEntityId, previews, draft, onChange, disabled, showErrors, fieldError, legacy, isPrimary, autoFocus, focusFrom,
}: Props) {
  const t = useT()
  const categoryTrigger = React.useRef<HTMLButtonElement>(null)
  React.useLayoutEffect(() => {
    if (focusFrom?.current && document.activeElement === focusFrom.current) categoryTrigger.current?.focus()
  }, [focusFrom])
  const descriptors = listCompanyIdentifierTypes()
  const descriptor = descriptors.find(({ type }) => type === draft.type)
  const generic = draft.type === 'generic_tax' && draft.category === 'tax'
  const [custom, setCustom] = React.useState(false)
  const customType = custom || Boolean(draft.type && !descriptor && !generic)
  const [valueTouched, setValueTouched] = React.useState(false)
  const checked = checkIdentifier(draft, { legacy, isPrimary })
  const error = (key: keyof CompanyIdentifierDraft) => {
    if ('error' in checked) return (showErrors || fieldError || valueTouched) && checked.error === key ? t(checked.key) : undefined
    return key === 'value' ? fieldError : undefined
  }

  function changeCategory(category: string) {
    if (category === draft.category || (category !== 'tax' && category !== 'registration')) return
    onChange({ ...draft, category, type: customType ? draft.type : '' })
  }

  function changeType(type: string) {
    if (!type) return
    setCustom(type === CUSTOM_TYPE)
    const countries = descriptors.find((entry) => entry.type === type)?.countries
    const country = countries?.length === 1 ? countries[0] : countries && !countries.includes(draft.country) ? '' : draft.country
    onChange({ ...draft, type: type === CUSTOM_TYPE ? '' : type, country })
  }

  return (
    <div className="@container space-y-field-stack">
      <div className="grid gap-x-gutter gap-y-field-stack @2xl:grid-cols-3">
        <Select value={draft.category} onValueChange={changeCategory} disabled={disabled}>
          <FormField label={t('customers.identifiers.editor.category')} required error={error('category')}>
            <SelectTrigger ref={categoryTrigger} autoFocus={autoFocus} data-crud-focus-target=""><SelectValue /></SelectTrigger>
          </FormField>
          <SelectContent>
            <SelectItem value="tax">{t('customers.identifiers.editor.tax')}</SelectItem>
            <SelectItem value="registration">{t('customers.identifiers.editor.registration')}</SelectItem>
          </SelectContent>
        </Select>
        <Select value={customType ? CUSTOM_TYPE : draft.type} onValueChange={changeType} disabled={disabled}>
          <FormField label={t('customers.identifiers.editor.type')} required error={customType ? undefined : error('type')} className="min-w-0 @2xl:col-span-2">
            <SelectTrigger title={descriptor && !customType ? t(descriptor.labelKey, descriptor.type) : undefined}>
              <SelectValue placeholder={t('customers.identifiers.editor.chooseType')} />
            </SelectTrigger>
          </FormField>
          <SelectContent>
            {descriptors.filter(({ category }) => category === draft.category).map(({ type, labelKey }) => (
              <SelectItem key={type} value={type}>{t(labelKey, type)}</SelectItem>
            ))}
            {draft.category === 'tax' && (
              <SelectItem value="generic_tax">{t('customers.identifiers.editor.genericTax')}</SelectItem>
            )}
            <SelectItem value={CUSTOM_TYPE}>{t('customers.identifiers.editor.other')}</SelectItem>
          </SelectContent>
        </Select>
        {customType && (
          <FormField
            label={t('customers.identifiers.editor.typeCode')} description={t('customers.identifiers.editor.typeHint')}
            required error={error('type')} disabled={disabled} className="col-span-full"
          >
            <Input
              value={draft.type} autoComplete="off" spellCheck={false}
              onChange={(event) => {
                setCustom(true)
                onChange({ ...draft, type: event.target.value })
              }}
            />
          </FormField>
        )}
        <IdentifierCountry
          country={draft.country} allowed={descriptor?.countries} optional={Boolean(legacy && generic)}
          disabled={disabled} error={error('country')} onChange={(country) => onChange({ ...draft, country })}
        />
        <FormField label={t('customers.identifiers.editor.value')} required error={error('value')} disabled={disabled} className="min-w-0 @2xl:col-span-2">
          <Input
            value={draft.value} autoComplete="off" spellCheck={false} onBlur={() => setValueTouched(true)}
            onChange={(event) => onChange({ ...draft, value: event.target.value })}
          />
        </FormField>
      </div>
      {!disabled && previews?.enabled !== false && 'draft' in checked && checked.draft.country && (
        <CompanyIdentifierPreview input={{ ...checked.draft, companyEntityId }} previews={previews} />
      )}
    </div>
  )
}

export function createIdentifierField(companyEntityId: string, options?: IdentifierEditOptions, previews?: IdentifierPreviews): CrudField {
  return {
    id: 'identifier',
    type: 'custom',
    label: '',
    layout: 'full',
    rendersOwnError: true,
    component: ({ value, setValue, disabled, error, autoFocus }) => (
      <CompanyIdentifierEditor
        {...options} companyEntityId={companyEntityId} previews={previews}
        draft={editorInputSchema.safeParse(value).data ?? emptyIdentifier()}
        onChange={(next) => {
          previews?.recordEdit()
          setValue(next)
        }}
        disabled={disabled} fieldError={error} autoFocus={autoFocus}
      />
    ),
  }
}
