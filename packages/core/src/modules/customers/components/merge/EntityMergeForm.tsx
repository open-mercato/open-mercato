'use client'

import * as React from 'react'
import Link from 'next/link'
import { GitMerge, RefreshCw } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { EntityMergeParticipantChoiceSelection } from '@open-mercato/shared/lib/entities/merge-participants'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { Button } from '@open-mercato/ui/primitives/button'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { Radio, RadioGroup } from '@open-mercato/ui/primitives/radio'
import { Input } from '@open-mercato/ui/primitives/input'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { Card, CardContent, CardHeader, CardTitle } from '@open-mercato/ui/primitives/card'
import { FormFooter, FormHeader } from '@open-mercato/ui/backend/forms'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import type { CrudField } from '@open-mercato/ui/backend/CrudForm'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { calendarInstantToWallTime, calendarWallTimeToInstant } from '@open-mercato/core/helpers/calendar/timezone'
import { defaultCalendarTimezone } from '../../lib/calendar/timezone'
import { createCompanyEditFields, createPersonEditFields } from '../formConfig'
import { DealOwnerSelect } from '../detail/DealOwnerSelect'
import { DealCustomFieldControl } from '../detail/create/dealCustomFieldControl'
import { useCustomerDictionary } from '../detail/hooks/useCustomerDictionary'
import type { CustomerDictionaryKind } from '../../lib/dictionaries'
import { companyMergeValuesSchema, personMergeValuesSchema } from '../../data/validators'
import { CompanyRelationshipTypeField } from '../detail/CompanyRelationshipTypeField'
import { resolveDealMergeShortcut } from '../../backend/customers/deals/merge/components/dealMergeShortcuts'
import {
  isCurrentEntityMergePriceSelection,
  selectEntityMergePriceGroup,
  type EntityMergeKind,
  type EntityMergePreview,
  type EntityMergeRequest,
  type EntityMergeSide,
  type EntityMergeFieldChoice,
  type EntityMergeRecord,
} from './entityMerge'

const DICTIONARY_FIELDS: Record<string, CustomerDictionaryKind> = {
  status: 'statuses', lifecycleStage: 'lifecycle-stages', source: 'sources',
  industry: 'industries', jobTitle: 'job-titles', temperature: 'temperature', renewalQuarter: 'renewal-quarters',
}
const SIDES = ['left', 'right'] as const
const TRANSLATION_KEY_PATTERN = /^[a-z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$/
const valueEquals = (left: unknown, right: unknown) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null)
const isEmptyValue = (value: unknown) => value == null || (typeof value === 'string' && value.trim() === '') || (Array.isArray(value) && value.length === 0)

function DisplayValue({ field, record, value }: { field: string; record: EntityMergeRecord; value: unknown }) {
  const t = useT()
  const scopeVersion = useOrganizationScopeVersion()
  const dictionary = DICTIONARY_FIELDS[field]
  const lookup = useCustomerDictionary(dictionary ?? 'statuses', scopeVersion, undefined, Boolean(dictionary && value))
  if (value === null || value === undefined || value === '') return <span className="text-muted-foreground">{t('customers.merge.empty')}</span>
  if (typeof value === 'boolean') return <>{t(value ? 'customers.merge.yes' : 'customers.merge.no')}</>
  if (field === 'relationshipType' && Array.isArray(value)) return <CompanyRelationshipTypeField readOnly organizationId={record.organizationId ?? null} value={value.map(String)} onChange={() => undefined} />
  if (record.fieldLabels?.[field]) return <>{record.fieldLabels[field]}</>
  if (field === 'ownerUserId' || field === 'companyEntityId') return <span className="text-muted-foreground">{t('customers.merge.unavailableLabel')}</span>
  if (dictionary && typeof value === 'string') return <>{lookup.data?.map[value]?.label ?? value}</>
  if (field === 'nextInteraction' && typeof value === 'object') {
    const interaction = value as { name?: string; at?: string }
    return <>{interaction.name} {interaction.at ? formatDisplayDateTime(interaction.at) : ''}</>
  }
  if (Array.isArray(value)) return <>{value.map(String).join(', ')}</>
  return <>{typeof value === 'object' ? JSON.stringify(value) : String(value)}</>
}

export function NextInteractionEditor({ value, onChange }: { value: unknown; onChange: (value: unknown) => void }) {
  const t = useT()
  const interaction = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  const at = typeof interaction.at === 'string' ? interaction.at : ''
  const timezone = defaultCalendarTimezone()
  const wall = at && !Number.isNaN(Date.parse(at)) ? calendarInstantToWallTime(new Date(at), timezone) : null
  const localDate = wall ? `${wall.date}T${wall.time}` : ''
  const toInstant = (input: string) => {
    const [date, time] = input.split('T')
    return (date && time ? calendarWallTimeToInstant(date, time, timezone) : null)?.toISOString() ?? ''
  }
  return <div className="space-y-2">
    <Input aria-label={t('customers.merge.interactionName')} value={typeof interaction.name === 'string' ? interaction.name : ''} onChange={(event) => onChange({ ...interaction, name: event.target.value })} />
    <Input aria-label={t('customers.merge.interactionDate')} type="datetime-local" value={localDate} onChange={(event) => onChange({ ...interaction, at: event.target.value ? toInstant(event.target.value) : '' })} />
    <Button type="button" variant="outline" onClick={() => onChange(null)}>{t('customers.merge.clear')}</Button>
  </div>
}

type Props = {
  kind: EntityMergeKind
  preview: EntityMergePreview
  customFields: CrudField[]
  pending: boolean
  refreshing: boolean
  shortcutsBlocked: boolean
  submitError: string | null
  survivorSide?: EntityMergeSide
  onSurvivorSideChange?: (side: EntityMergeSide) => void
  onSubmit: (request: EntityMergeRequest) => Promise<void>
  onRefresh: () => void
  onCancel: () => void
}

export function EntityMergeForm({
  kind,
  preview,
  customFields,
  pending,
  refreshing,
  shortcutsBlocked,
  submitError,
  survivorSide: controlledSurvivorSide,
  onSurvivorSideChange,
  onSubmit,
  onRefresh,
  onCancel,
}: Props) {
  const t = useT()
  const formId = `customers-${kind}-merge`
  const formRef = React.useRef<HTMLFormElement>(null)
  const [localSurvivorSide, setLocalSurvivorSide] = React.useState<EntityMergeSide>('left')
  const survivorSide = controlledSurvivorSide ?? localSurvivorSide
  const [differencesOnly, setDifferencesOnly] = React.useState(true)
  const [fieldChoices, setFieldChoices] = React.useState<Record<string, EntityMergeFieldChoice>>({})
  const [customValues, setCustomValues] = React.useState<Record<string, unknown>>({})
  const [fieldErrors, setFieldErrors] = React.useState<Record<string, string>>({})
  const [focusRequest, setFocusRequest] = React.useState<{ key: string; seq: number } | null>(null)
  const [primaryAddressId, setPrimaryAddressId] = React.useState<string | null>(null)
  const [confirmations, setConfirmations] = React.useState<string[]>([])
  const [priceChoices, setPriceChoices] = React.useState<Record<string, EntityMergeParticipantChoiceSelection>>({})
  const [validationError, setValidationError] = React.useState<string | null>(null)
  const survivor = preview[survivorSide]
  const source = preview[survivorSide === 'left' ? 'right' : 'left']
  const addresses = Array.from(new Map([...preview.left.addresses, ...preview.right.addresses].map((address) => [address.id, address])).values())
  const addressId = primaryAddressId && addresses.some(({ id }) => id === primaryAddressId) ? primaryAddressId
    : survivor.addresses.find(({ isPrimary }) => isPrimary)?.id ?? addresses[0]?.id ?? null
  const schema = kind === 'people' ? personMergeValuesSchema : companyMergeValuesSchema
  const fields = React.useMemo(() => {
    const existing = new Map((kind === 'people' ? createPersonEditFields(t) : createCompanyEditFields(t)).map((field) => [field.id, field]))
    return Object.keys(kind === 'people' ? personMergeValuesSchema.shape : companyMergeValuesSchema.shape).map((id): CrudField => {
      if (id === 'ownerUserId') return { id, label: t('customers.merge.fields.ownerUserId'), type: 'custom', component: ({ value, setValue }) => <DealOwnerSelect value={typeof value === 'string' ? value : null} onChange={setValue} initialOption={typeof value === 'string' ? { id: value, name: preview.left.fields.ownerUserId === value ? preview.left.fieldLabels?.ownerUserId : preview.right.fieldLabels?.ownerUserId } : null} /> }
      if (id === 'nextInteraction') return { id, label: t('customers.merge.fields.nextInteraction'), type: 'custom', component: ({ value, setValue }) => <NextInteractionEditor value={value} onChange={setValue} /> }
      if (id === 'relationshipType') return { id, label: t('customers.companies.relationshipTypes.label'), type: 'custom', component: ({ value, setValue }) => <CompanyRelationshipTypeField organizationId={preview.left.organizationId ?? null} value={Array.isArray(value) ? value.filter((token): token is string => typeof token === 'string') : []} onChange={setValue} /> }
      const base = existing.get(id) ?? { id, label: t(`customers.merge.fields.${id}`), type: id === 'isActive' ? 'checkbox' : id === 'description' ? 'textarea' : 'text' }
      return id === 'displayName'
        ? { ...base, required: true }
        : base.required
          ? { ...base, required: false }
          : base
    })
  }, [kind, preview.left.organizationId, preview.left.fieldLabels, preview.left.fields.ownerUserId, preview.right.fieldLabels, preview.right.fields.ownerUserId, t])

  const previousPreviewRef = React.useRef(preview)
  React.useEffect(() => {
    const previousPreview = previousPreviewRef.current
    if (previousPreview === preview) return
    previousPreviewRef.current = preview
    const isDirectionSwitch = Boolean(
      previousPreview.survivorId
      && preview.survivorId
      && previousPreview.survivorId.toLowerCase() !== preview.survivorId.toLowerCase(),
    )
    setConfirmations([])
    setFieldErrors({})
    setValidationError(null)
    if (isDirectionSwitch) {
      setPriceChoices((previous) => {
        const retained: Record<string, EntityMergeParticipantChoiceSelection> = {}
        for (const choice of preview.preflight.choices) {
          const selection = previous[choice.key]
          if (isCurrentEntityMergePriceSelection(choice, selection)) {
            retained[choice.key] = selection
          }
        }
        return retained
      })
    } else {
      setPriceChoices({})
    }
  }, [preview])

  const hasRequirements = preview.preflight.blockers.length > 0
    || preview.preflight.confirmations.length > 0
    || preview.preflight.choices.length > 0
  const hasUnmetRequirements = preview.preflight.blockers.length > 0
    || preview.preflight.confirmations.some(({ code }) => !confirmations.includes(code))
    || preview.preflight.choices.some((choice) => !isCurrentEntityMergePriceSelection(choice, priceChoices[choice.key]))
  const blocked = pending || refreshing || hasUnmetRequirements

  React.useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      const action = resolveDealMergeShortcut(event, shortcutsBlocked || refreshing)
      if (!action) return
      event.preventDefault()
      if (action === 'cancel') onCancel()
      else if (!blocked) formRef.current?.requestSubmit()
    }
    document.addEventListener('keydown', listener)
    return () => document.removeEventListener('keydown', listener)
  }, [blocked, onCancel, refreshing, shortcutsBlocked])

  React.useEffect(() => {
    if (!focusRequest || !formRef.current) return
    const escapedKey = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(focusRequest.key)
      : focusRequest.key.replace(/["\\]/g, '\\$&')
    const section = formRef.current.querySelector<HTMLElement>(`[data-merge-field="${escapedKey}"]`)
    if (!section) return
    const target = section.querySelector<HTMLElement>('[aria-invalid="true"]')
      ?? section.querySelector<HTMLElement>('input:not([type="radio"]):not([type="hidden"]), textarea, select, [role="combobox"], [role="textbox"], [data-slot="date-picker-trigger"]')
      ?? section.querySelector<HTMLElement>('input, button')
    target?.focus()
    setFocusRequest(null)
  }, [differencesOnly, focusRequest])

  const clearFieldError = React.useCallback((key: string) => {
    setFieldErrors((previous) => {
      if (!(key in previous)) return previous
      const next = { ...previous }
      delete next[key]
      if (Object.keys(next).length === 0) setValidationError(null)
      return next
    })
  }, [])

  function resolveValue(key: string, field: string, custom: boolean): unknown {
    const choice = fieldChoices[key] ?? survivorSide
    return choice === 'custom' ? customValues[key] ?? null : custom ? preview[choice].customFields[field] ?? null : preview[choice].fields[field] ?? null
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (blocked) return
    const values = Object.fromEntries(fields.map(({ id }) => [id, resolveValue(id, id, false)]))
    const resolvedCustomFields = Object.fromEntries(customFields.map(({ id }) => [id, resolveValue(`custom:${id}`, id, true)]))
    const parsed = schema.safeParse(values)
    const nextFieldErrors: Record<string, string> = {}
    const invalidLabels: string[] = []
    const requiredMessage = t('ui.forms.errors.required', 'This field is required')
    const fallbackMessage = t('customers.merge.errors.validation_failed')

    const recordFieldError = (key: string, label: string | undefined, message: string) => {
      if (!nextFieldErrors[key]) nextFieldErrors[key] = message
      if (label && !invalidLabels.includes(label)) invalidLabels.push(label)
    }

    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const fieldId = typeof issue.path[0] === 'string' ? issue.path[0] : ''
        if (!fieldId) continue
        const field = fields.find(({ id }) => id === fieldId)
        const rawValue = values[fieldId]
        let message = fallbackMessage
        if (field?.required && isEmptyValue(rawValue)) {
          message = requiredMessage
        } else if (typeof issue.message === 'string' && TRANSLATION_KEY_PATTERN.test(issue.message.trim())) {
          const translated = t(issue.message.trim())
          message = translated === issue.message.trim() ? fallbackMessage : translated
        }
        recordFieldError(fieldId, field?.label ?? fieldId, message)
      }
    }

    for (const field of customFields) {
      if (!field.required) continue
      if (isEmptyValue(resolvedCustomFields[field.id])) {
        recordFieldError(`custom:${field.id}`, field.label || field.id, requiredMessage)
      }
    }

    if (Object.keys(nextFieldErrors).length > 0 || !parsed.success) {
      setFieldErrors(nextFieldErrors)
      const fallbackLabels = invalidLabels.length > 0 ? invalidLabels : Object.keys(nextFieldErrors)
      setValidationError(
        fallbackLabels.length > 0
          ? t('customers.merge.invalidFields', undefined, { fields: fallbackLabels.join(', ') })
          : fallbackMessage,
      )
      const firstInvalidKey = Object.keys(nextFieldErrors)[0]
      if (firstInvalidKey) {
        setFocusRequest((previous) => ({ key: firstInvalidKey, seq: (previous?.seq ?? 0) + 1 }))
      }
      return
    }
    setFieldErrors({})
    setValidationError(null)
    await onSubmit({
      leftId: preview.left.id, rightId: preview.right.id,
      survivorId: survivor.id, sourceId: source.id,
      survivorUpdatedAt: survivor.updatedAt, sourceUpdatedAt: source.updatedAt,
      values: parsed.data,
      customFields: resolvedCustomFields,
      primaryAddressId: addressId, confirmations, choices: priceChoices,
    })
  }

  function fieldRow(field: CrudField, custom = false) {
    const key = custom ? `custom:${field.id}` : field.id
    const leftValue = custom ? preview.left.customFields[field.id] : preview.left.fields[field.id]
    const rightValue = custom ? preview.right.customFields[field.id] : preview.right.fields[field.id]
    const choice = fieldChoices[key] ?? survivorSide
    return <section key={key} data-merge-field={key} className="space-y-3 rounded-lg border border-border p-4">
      <h3 className="text-sm font-semibold">{field.label}</h3>
      <RadioGroup aria-label={field.label} value={choice} onValueChange={(next) => {
        if (next !== 'left' && next !== 'right' && next !== 'custom') return
        if (next === 'custom' && !(key in customValues)) setCustomValues((previous) => ({ ...previous, [key]: resolveValue(key, field.id, custom) }))
        setFieldChoices((previous) => ({ ...previous, [key]: next }))
        clearFieldError(key)
      }} className="grid gap-3 md:grid-cols-3">
        {SIDES.map((side) => <label key={side} className="flex items-start gap-2 rounded-md border border-border p-3">
          <Radio value={side} aria-label={t('customers.merge.chooseField', undefined, { side: t(`customers.merge.${side}`), field: field.label })} />
          <span className="min-w-0 break-words"><DisplayValue field={custom ? `custom:${field.id}` : field.id} record={preview[side]} value={side === 'left' ? leftValue : rightValue} /></span>
        </label>)}
        <label className="flex items-start gap-2 rounded-md border border-border p-3"><Radio value="custom" aria-label={t('customers.merge.customField', undefined, { field: field.label })} />{t('customers.merge.custom')}</label>
      </RadioGroup>
      {choice === 'custom' ? <DealCustomFieldControl field={field} value={customValues[key]} error={fieldErrors[key]} onChange={(value) => { setCustomValues((previous) => ({ ...previous, [key]: value === '' ? null : value })); clearFieldError(key) }} disabled={pending || refreshing} /> : null}
    </section>
  }

  const allEntries = [
    ...fields.map((field) => ({ field, custom: false })),
    ...customFields.map((field) => ({ field, custom: true })),
  ]
  const visibleEntries = allEntries.filter(({ field, custom }) => {
    const key = custom ? `custom:${field.id}` : field.id
    const leftValue = custom ? preview.left.customFields[field.id] : preview.left.fields[field.id]
    const rightValue = custom ? preview.right.customFields[field.id] : preview.right.fields[field.id]
    return !differencesOnly || fieldChoices[key] === 'custom' || !valueEquals(leftValue, rightValue) || Boolean(fieldErrors[key])
  })
  const hiddenCount = allEntries.length - visibleEntries.length
  const previewMatchesSurvivor = preview.survivorId
    ? preview.survivorId.toLowerCase() === survivor.id.toLowerCase()
    : survivorSide === 'left'

  return <form id={formId} ref={formRef} noValidate onSubmit={(event) => void submit(event)} className="space-y-6" aria-describedby={hasUnmetRequirements ? 'entity-merge-requirements' : undefined}>
    <FormHeader mode="edit" title={t(`customers.${kind}.merge.title`)} backHref={`/backend/customers/${kind}`} />
    <fieldset disabled={pending || refreshing} className="space-y-6">
      <Card><CardHeader><CardTitle>{t('customers.merge.survivor')}</CardTitle></CardHeader><CardContent>
        <RadioGroup value={survivorSide} onValueChange={(side) => {
          if (side !== 'left' && side !== 'right') return
          if (controlledSurvivorSide === undefined) setLocalSurvivorSide(side)
          onSurvivorSideChange?.(side)
        }} aria-label={t('customers.merge.survivor')} className="grid gap-4 md:grid-cols-2">
          {SIDES.map((side) => <div key={side} className="space-y-2 rounded-lg border border-border p-4">
            <label className="flex items-center gap-2"><Radio value={side} aria-label={t('customers.merge.survivorSide', undefined, { side: t(`customers.merge.${side}`) })} /><span className="font-semibold">{String(preview[side].fields.displayName ?? '')}</span></label>
            <p className="text-sm text-muted-foreground">{t(`customers.merge.${side}`)} · {formatDisplayDateTime(preview[side].createdAt)}</p>
            <p className="text-sm">{t('customers.merge.fields.ownerUserId')}: <DisplayValue field="ownerUserId" value={preview[side].fields.ownerUserId} record={preview[side]} /></p>
            <Button type="button" variant="outline" asChild><Link href={`/backend/customers/${kind === 'people' ? 'people-v2' : 'companies-v2'}/${preview[side].id}`} target="_blank" rel="noopener noreferrer">{t('customers.merge.open')}</Link></Button>
          </div>)}
        </RadioGroup>
      </CardContent></Card>
      <label className="flex items-center gap-2"><Checkbox checked={differencesOnly} onCheckedChange={(checked) => setDifferencesOnly(checked === true)} />{t('customers.merge.differencesOnly')}</label>
      <div className="space-y-4">
        {visibleEntries.map(({ field, custom }) => fieldRow(field, custom))}
        {visibleEntries.length === 0 ? (
          <p className="rounded-lg border border-border p-3 text-sm text-muted-foreground">{t('customers.merge.noDifferences')}</p>
        ) : null}
        {hiddenCount > 0 ? (
          <p className="text-sm text-muted-foreground">{t('customers.merge.identicalHidden', undefined, { count: hiddenCount })}</p>
        ) : null}
      </div>
      <Card><CardHeader><CardTitle>{t('customers.merge.addresses')}</CardTitle></CardHeader><CardContent>
        {addresses.length ? <RadioGroup value={addressId ?? ''} onValueChange={setPrimaryAddressId} aria-label={t('customers.merge.primaryAddress')} className="space-y-3">
          {addresses.map((address) => <label key={address.id} className="flex items-start gap-2"><Radio value={address.id} /><span>{[address.name, address.addressLine1, address.addressLine2, address.postalCode, address.city, address.region, address.country].filter(Boolean).join(', ')}</span></label>)}
        </RadioGroup> : <p className="text-sm text-muted-foreground">{t('customers.merge.noAddresses')}</p>}
      </CardContent></Card>
      <Card><CardHeader><CardTitle>{t('customers.merge.references')}</CardTitle></CardHeader><CardContent><dl className="space-y-2">
        {preview.participants.map((participant) => <div key={participant.participantId} className="flex flex-wrap justify-between gap-2 text-sm"><dt>{t(participant.label)}</dt><dd>{t('customers.merge.referenceCounts', undefined, { source: previewMatchesSurvivor ? participant.sourceCount : participant.survivorCount, survivor: previewMatchesSurvivor ? participant.survivorCount : participant.sourceCount, overlap: participant.overlapCount })}</dd></div>)}
      </dl></CardContent></Card>
      <div id="entity-merge-requirements" className="space-y-4">
        {preview.preflight.blockers.map((finding) => <Alert key={`${finding.participantId}:${finding.code}`} variant="destructive">{t(finding.label, undefined, finding.params)}</Alert>)}
        {preview.preflight.confirmations.map((finding) => <label key={`${finding.participantId}:${finding.code}`} className="flex items-start gap-2"><Checkbox checked={confirmations.includes(finding.code)} onCheckedChange={(checked) => setConfirmations((previous) => checked === true ? [...new Set([...previous, finding.code])] : previous.filter((code) => code !== finding.code))} />{t(finding.label, undefined, finding.params)}</label>)}
        {preview.preflight.choices.map((choice) => <Card key={choice.key}><CardHeader><CardTitle>{t(choice.label, undefined, choice.params)}</CardTitle><p className="text-sm text-muted-foreground">{t('customers.merge.priceWarning')}</p></CardHeader><CardContent>
          <RadioGroup value={isCurrentEntityMergePriceSelection(choice, priceChoices[choice.key]) ? priceChoices[choice.key].side : ''} onValueChange={(side) => { if (side === 'left' || side === 'right') setPriceChoices((previous) => ({ ...previous, [choice.key]: selectEntityMergePriceGroup(choice, side) })) }} aria-label={t(choice.label, undefined, choice.params)} className="grid gap-4 md:grid-cols-2">
            {SIDES.map((side) => <div key={side} className="rounded-lg border border-border p-4"><label className="mb-3 flex items-center gap-2"><Radio value={side} aria-label={t('customers.merge.keepPrices', undefined, { side: t(`customers.merge.${side}`) })} />{t('customers.merge.keepPrices', undefined, { side: t(`customers.merge.${side}`) })}</label><div className="space-y-4">
              {choice[side].map((price) => <dl key={price.id} className="space-y-1 border-t border-border pt-3">{Object.entries(price.values).filter(([field]) => !(['productId', 'variantId', 'offerId', 'priceKindId'].includes(field) && price.values[field.slice(0, -2)])).map(([field, value]) => <div key={field} className="flex flex-wrap justify-between gap-2 text-sm"><dt className="text-muted-foreground">{t(`customers.merge.priceFields.${field}`)}</dt><dd className="break-words">{value === null ? t('customers.merge.empty') : String(value)}</dd></div>)}</dl>)}
            </div></div>)}
          </RadioGroup>
        </CardContent></Card>)}
        {preview.preflight.notes.map((finding) => <Alert key={`${finding.participantId}:${finding.code}`}>{t(finding.label, undefined, finding.params)}</Alert>)}
      </div>
    </fieldset>
    {validationError || submitError ? <ErrorMessage label={validationError ?? submitError ?? ''} /> : null}
    {hasRequirements ? <p className="text-sm text-muted-foreground">{t('customers.merge.requirementsHint')}</p> : null}
    <FormFooter actions={{ extraActions: <><Button type="button" variant="outline" disabled={pending || refreshing} onClick={onRefresh}><RefreshCw className="mr-2 size-4" />{t('customers.merge.refresh')}</Button><Button type="button" variant="outline" disabled={pending} onClick={onCancel}>{t('customers.merge.cancel')}</Button></>, submit: { formId, pending, disabled: blocked, label: t(`customers.${kind}.merge.action`), icon: GitMerge, ariaDescribedBy: hasUnmetRequirements ? 'entity-merge-requirements' : undefined } }} />
  </form>
}
