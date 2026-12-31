"use client"

import * as React from 'react'
import { format } from 'date-fns/format'
import { parseISO } from 'date-fns/parseISO'
import { useT, type TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import type { CrudField, CrudFieldOption } from '@open-mercato/ui/backend/CrudForm'
import { Label } from '@open-mercato/ui/primitives/label'
import { Input } from '@open-mercato/ui/primitives/input'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { CheckboxField } from '@open-mercato/ui/primitives/checkbox-field'
import { DatePicker } from '@open-mercato/ui/primitives/date-picker'
import { TagInput } from '@open-mercato/ui/primitives/tag-input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'

export type DealCustomFieldControlProps = {
  field: CrudField
  value: unknown
  onChange: (value: unknown) => void
  error?: string
  disabled?: boolean
}

const SELECT_CLEAR_SENTINEL = '__deal_custom_field_select_clear__'

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string')
}

function toDate(value: unknown): Date | null {
  if (value instanceof Date) return value
  if (typeof value === 'string' && value) {
    const parsed = parseISO(value)
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }
  return null
}

function useResolvedOptions(field: CrudField): CrudFieldOption[] {
  const builtin = field.type === 'custom' ? null : field
  const staticOptions = builtin?.options
  const loadOptions = builtin?.loadOptions
  const [loadedOptions, setLoadedOptions] = React.useState<CrudFieldOption[]>([])

  React.useEffect(() => {
    if (staticOptions && staticOptions.length > 0) return
    if (typeof loadOptions !== 'function') return
    let cancelled = false
    loadOptions()
      .then((options) => {
        if (!cancelled) setLoadedOptions(options)
      })
      .catch(() => {
        if (!cancelled) setLoadedOptions([])
      })
    return () => {
      cancelled = true
    }
  }, [staticOptions, loadOptions])

  if (staticOptions && staticOptions.length > 0) return staticOptions
  return loadedOptions
}

const PRIMARY_CONTROL_SELECTOR =
  'input:not([type="radio"]):not([type="hidden"]), textarea, select, [role="combobox"], [role="textbox"], [role="spinbutton"], [role="checkbox"], [role="listbox"], [data-slot="date-picker-trigger"]'

const DIRECT_ID_CONTROL_SELECTOR = `${PRIMARY_CONTROL_SELECTOR}, button`

const ARIA_REQUIRED_ROLES = new Set([
  'checkbox',
  'combobox',
  'gridcell',
  'listbox',
  'radiogroup',
  'spinbutton',
  'textbox',
  'tree',
  'treegrid',
])

function useOptionalTranslate(): TranslateFn | undefined {
  try {
    return useT()
  } catch {
    return undefined
  }
}

function supportsAriaRequired(control: HTMLElement): boolean {
  const role = control.getAttribute('role')
  if (role) return ARIA_REQUIRED_ROLES.has(role)
  const tag = control.tagName.toLowerCase()
  if (tag === 'textarea' || tag === 'select') return true
  if (tag === 'input') {
    const type = (control.getAttribute('type') ?? 'text').toLowerCase()
    return type !== 'button' && type !== 'submit' && type !== 'reset' && type !== 'image' && type !== 'hidden'
  }
  return false
}

function findElementById(container: HTMLElement, targetId: string): HTMLElement | null {
  for (const candidate of Array.from(container.querySelectorAll<HTMLElement>('[id]'))) {
    if (candidate.id === targetId) return candidate
  }
  return null
}

function resolveAccessibleControl(container: HTMLElement, targetId?: string): HTMLElement | null {
  if (targetId) {
    const byId = findElementById(container, targetId)
    if (byId) {
      if (byId.matches(DIRECT_ID_CONTROL_SELECTOR)) return byId
      const nested =
        byId.querySelector<HTMLElement>('[data-crud-focus-target]')
        ?? byId.querySelector<HTMLElement>(PRIMARY_CONTROL_SELECTOR)
      if (nested) return nested
    }
  }
  return (
    container.querySelector<HTMLElement>('[data-crud-focus-target]')
    ?? container.querySelector<HTMLElement>(PRIMARY_CONTROL_SELECTOR)
  )
}

function syncAttribute(element: HTMLElement, name: string, value: string | null) {
  const current = element.getAttribute(name)
  if (value === null) {
    if (current !== null) element.removeAttribute(name)
  } else if (current !== value) {
    element.setAttribute(name, value)
  }
}

function mergeAriaDescribedBy(existing: string | null, managedTokens: string[], activeTokens: string[]): string | null {
  const kept = (existing ?? '')
    .split(/\s+/)
    .filter((token) => token.length > 0 && !managedTokens.includes(token))
  const merged = Array.from(new Set([...kept, ...activeTokens]))
  return merged.length > 0 ? merged.join(' ') : null
}

function useSyncControlAccessibility(
  containerRef: React.RefObject<HTMLDivElement | null>,
  options: {
    enabled: boolean
    targetId?: string
    required?: boolean
    invalid?: boolean
    requiredToken: string
    hasRequiredDescription: boolean
    descriptionToken: string
    hasDescription: boolean
    errorToken: string
    skipInvalidAndDescribedBy?: boolean
  },
) {
  const {
    enabled,
    targetId,
    required,
    invalid,
    requiredToken,
    hasRequiredDescription,
    descriptionToken,
    hasDescription,
    errorToken,
    skipInvalidAndDescribedBy,
  } = options
  const syncedControlRef = React.useRef<HTMLElement | null>(null)

  React.useLayoutEffect(() => {
    if (!enabled) {
      syncedControlRef.current = null
      return
    }
    const container = containerRef.current
    if (!container) return

    const managedTokens = [
      requiredToken,
      descriptionToken,
      ...(skipInvalidAndDescribedBy ? [] : [errorToken]),
    ]
    const activeTokens = [
      hasRequiredDescription ? requiredToken : null,
      hasDescription ? descriptionToken : null,
      !skipInvalidAndDescribedBy && invalid ? errorToken : null,
    ].filter((token): token is string => Boolean(token))

    const clearControl = (previous: HTMLElement) => {
      if (supportsAriaRequired(previous)) {
        syncAttribute(previous, 'aria-required', null)
      }
      if (!skipInvalidAndDescribedBy) {
        syncAttribute(previous, 'aria-invalid', null)
      }
      const nextDescribedBy = mergeAriaDescribedBy(previous.getAttribute('aria-describedby'), managedTokens, [])
      syncAttribute(previous, 'aria-describedby', nextDescribedBy)
    }

    const applySync = () => {
      const control = resolveAccessibleControl(container, targetId)
      const previous = syncedControlRef.current
      if (previous && previous !== control) {
        clearControl(previous)
      }
      syncedControlRef.current = control
      if (!control) return

      if (supportsAriaRequired(control)) {
        syncAttribute(control, 'aria-required', required ? 'true' : null)
      }

      if (!skipInvalidAndDescribedBy) {
        syncAttribute(control, 'aria-invalid', invalid ? 'true' : null)
      }

      const nextDescribedBy = mergeAriaDescribedBy(control.getAttribute('aria-describedby'), managedTokens, activeTokens)
      syncAttribute(control, 'aria-describedby', nextDescribedBy)
    }

    applySync()

    if (typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(() => {
      applySync()
    })
    observer.observe(container, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['id', 'aria-describedby'],
    })
    return () => {
      observer.disconnect()
    }
  }, [
    containerRef,
    descriptionToken,
    enabled,
    errorToken,
    hasDescription,
    hasRequiredDescription,
    invalid,
    required,
    requiredToken,
    skipInvalidAndDescribedBy,
    targetId,
  ])
}

function FieldShell({
  htmlFor,
  labelId,
  label,
  required,
  requiredDescription,
  requiredDescriptionId,
  description,
  descriptionId,
  error,
  errorId,
  controlRef,
  children,
}: {
  htmlFor?: string
  labelId: string
  label: string
  required?: boolean
  requiredDescription?: string
  requiredDescriptionId?: string
  description?: React.ReactNode
  descriptionId?: string
  error?: string
  errorId?: string
  controlRef?: React.RefObject<HTMLDivElement | null>
  children: React.ReactNode
}) {
  return (
    <div className="space-y-1">
      {label.trim().length > 0 ? (
        <Label id={labelId} htmlFor={htmlFor}>
          {label}
          {required ? <span className="text-destructive"> *</span> : null}
        </Label>
      ) : null}
      {controlRef ? <div ref={controlRef}>{children}</div> : children}
      {requiredDescription && requiredDescriptionId ? (
        <span id={requiredDescriptionId} className="sr-only">{requiredDescription}</span>
      ) : null}
      {description ? <p id={descriptionId} className="text-xs text-muted-foreground">{description}</p> : null}
      {error ? <p id={errorId} className="text-xs text-status-error-text">{error}</p> : null}
    </div>
  )
}

export function DealCustomFieldControl({
  field,
  value,
  onChange,
  error,
  disabled = false,
}: DealCustomFieldControlProps) {
  const t = useOptionalTranslate()
  const options = useResolvedOptions(field)
  const fieldId = React.useId()
  const labelId = `${fieldId}-label`
  const requiredToken = `${fieldId}-required`
  const descriptionToken = `${fieldId}-description`
  const errorToken = `${fieldId}-error`
  const hasLabel = field.label.trim().length > 0
  const hasDescription = Boolean(field.description)
  const isCustomField = field.type === 'custom'
  const isDateField =
    field.type === 'date'
    || field.type === 'datepicker'
    || field.type === 'datetime'
    || field.type === 'datetime-local'
  const hasRequiredDescription = isDateField && Boolean(field.required)
  const requiredDescriptionId = hasRequiredDescription ? requiredToken : undefined
  const requiredDescription = hasRequiredDescription
    ? (t ? t('customers.deals.create.fields.required', 'Required') : 'Required')
    : undefined
  const descriptionId = hasDescription ? descriptionToken : undefined
  const errorId = error ? errorToken : undefined
  const describedBy = [requiredDescriptionId, descriptionId, errorId].filter(Boolean).join(' ') || undefined
  const ariaInvalid = error ? true : undefined
  const ariaRequired = field.required || undefined
  const controlRef = React.useRef<HTMLDivElement>(null)
  const rendersOwnError = isCustomField && Boolean(field.rendersOwnError)
  const syncDomControl = isCustomField || isDateField || field.type === 'tags'

  useSyncControlAccessibility(controlRef, {
    enabled: syncDomControl,
    targetId: isCustomField ? field.id : fieldId,
    required: field.required,
    invalid: Boolean(error),
    requiredToken,
    hasRequiredDescription,
    descriptionToken,
    hasDescription,
    errorToken,
    skipInvalidAndDescribedBy: rendersOwnError,
  })

  if (field.type === 'checkbox') {
    return (
      <div className="space-y-1">
        <CheckboxField
          label={field.label}
          description={field.description}
          checked={value === true}
          onCheckedChange={(next) => onChange(next === true)}
          disabled={disabled}
          aria-required={ariaRequired}
          aria-invalid={ariaInvalid}
          aria-describedby={errorId}
        />
        {error ? <p id={errorId} className="text-xs text-status-error-text">{error}</p> : null}
      </div>
    )
  }

  if (field.type === 'custom') {
    return (
      <FieldShell
        htmlFor={field.id}
        labelId={labelId}
        label={field.label}
        required={field.required}
        description={field.description}
        descriptionId={descriptionId}
        error={rendersOwnError ? undefined : error}
        errorId={rendersOwnError ? undefined : errorId}
        controlRef={controlRef}
      >
        {field.component({
          id: field.id,
          value,
          error,
          setValue: onChange,
          disabled,
          autoFocus: false,
        })}
      </FieldShell>
    )
  }

  let control: React.ReactNode
  let shellHtmlFor: string | undefined = fieldId

  switch (field.type) {
    case 'number':
      control = (
        <Input
          id={fieldId}
          type="number"
          inputMode="numeric"
          value={typeof value === 'number' || typeof value === 'string' ? String(value) : ''}
          placeholder={field.placeholder}
          disabled={disabled}
          aria-required={ariaRequired}
          aria-invalid={ariaInvalid}
          aria-describedby={describedBy}
          onChange={(event) => {
            const raw = event.target.value
            if (raw === '') {
              onChange(undefined)
              return
            }
            const parsed = Number(raw)
            onChange(Number.isNaN(parsed) ? raw : parsed)
          }}
        />
      )
      break
    case 'date':
    case 'datepicker':
      control = (
        <DatePicker
          id={fieldId}
          value={toDate(value)}
          onChange={(date) => onChange(date ? format(date, 'yyyy-MM-dd') : undefined)}
          disabled={disabled}
          placeholder={field.placeholder}
          aria-describedby={describedBy}
        />
      )
      break
    case 'datetime':
    case 'datetime-local':
      control = (
        <DatePicker
          id={fieldId}
          withTime
          value={toDate(value)}
          onChange={(date) => onChange(date ? date.toISOString() : undefined)}
          disabled={disabled}
          placeholder={field.placeholder}
          aria-describedby={describedBy}
        />
      )
      break
    case 'tags':
      control = (
        <TagInput
          id={fieldId}
          value={toStringArray(value)}
          onChange={(next) => onChange(next)}
          placeholder={field.placeholder}
          disabled={disabled}
          aria-invalid={ariaInvalid}
        />
      )
      break
    case 'richtext':
      control = (
        <Textarea
          id={fieldId}
          value={value == null ? '' : String(value)}
          placeholder={field.placeholder}
          disabled={disabled}
          aria-required={ariaRequired}
          aria-invalid={ariaInvalid}
          aria-describedby={describedBy}
          onChange={(event) => onChange(event.target.value)}
        />
      )
      break
    case 'select': {
      if (field.multiple) {
        shellHtmlFor = undefined
        const selected = toStringArray(value)
        control = (
          <div
            id={fieldId}
            role="group"
            aria-labelledby={hasLabel ? labelId : undefined}
            aria-describedby={describedBy}
            className="flex flex-wrap gap-3"
          >
            {options.map((option) => {
              const checked = selected.includes(option.value)
              return (
                <label key={option.value} className="inline-flex cursor-pointer items-center gap-2">
                  <Checkbox
                    checked={checked}
                    disabled={disabled}
                    onCheckedChange={(state) => {
                      const next = new Set(selected)
                      if (state === true) next.add(option.value)
                      else next.delete(option.value)
                      onChange(Array.from(next))
                    }}
                  />
                  <span className="text-sm">{option.label}</span>
                </label>
              )
            })}
          </div>
        )
      } else {
        const selectedValue = Array.isArray(value)
          ? String(value[0] ?? '')
          : value == null
            ? ''
            : String(value)
        control = (
          <Select
            value={selectedValue}
            disabled={disabled}
            onValueChange={(next) => {
              if (!next || next === SELECT_CLEAR_SENTINEL) {
                onChange(null)
                return
              }
              onChange(next)
            }}
          >
            <SelectTrigger
              id={fieldId}
              aria-required={ariaRequired}
              aria-invalid={ariaInvalid}
              aria-describedby={describedBy}
            >
              <SelectValue placeholder={field.placeholder} />
            </SelectTrigger>
            <SelectContent>
              {!field.required && selectedValue ? (
                <SelectItem value={SELECT_CLEAR_SENTINEL}>—</SelectItem>
              ) : null}
              {options
                .filter((option) => option.value !== '')
                .map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
            </SelectContent>
          </Select>
        )
      }
      break
    }
    case 'text':
    default:
      control = (
        <Input
          id={fieldId}
          value={value == null ? '' : String(value)}
          placeholder={field.placeholder}
          disabled={disabled}
          aria-required={ariaRequired}
          aria-invalid={ariaInvalid}
          aria-describedby={describedBy}
          onChange={(event) => onChange(event.target.value)}
        />
      )
      break
  }

  return (
    <FieldShell
      htmlFor={shellHtmlFor}
      labelId={labelId}
      label={field.label}
      required={field.required}
      requiredDescription={requiredDescription}
      requiredDescriptionId={requiredDescriptionId}
      description={field.description}
      descriptionId={descriptionId}
      error={error}
      errorId={errorId}
      controlRef={syncDomControl ? controlRef : undefined}
    >
      {control}
    </FieldShell>
  )
}

export default DealCustomFieldControl
