"use client"

import * as React from 'react'
import { useDetailReadOnly } from '@open-mercato/ui/backend/detail/DetailReadOnly'
import Link from 'next/link'
import { AtSign, Briefcase, Loader2, Pencil, X } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { MarkdownContent } from '@open-mercato/ui/backend/markdown'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { useQueryClient } from '@tanstack/react-query'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useEmailDuplicateCheck } from '../../backend/hooks/useEmailDuplicateCheck'
import { lookupPhoneDuplicate } from '../../utils/phoneDuplicates'
import {
  InlineMultilineEditor as UiInlineMultilineEditor,
  InlineTextEditor as UiInlineTextEditor,
  type InlineFieldType as UiInlineFieldType,
  type InlineMultilineEditorProps,
  type InlineTextEditorProps,
  InlineSelectEditor as UiInlineSelectEditor,
  INLINE_TRIGGER_HIDDEN_CLASSES,
  type InlineSelectOption,
} from '@open-mercato/ui/backend/detail/InlineEditors'
import {
  DictionaryValue,
  ICON_SUGGESTIONS,
  dictionaryValueAppearance,
  renderDictionaryColor,
  renderDictionaryIcon,
  type CustomerDictionaryKind,
} from '../../lib/dictionaries'
import { DictionarySelectField } from '../formConfig'
import { AppearanceSelector } from '@open-mercato/core/modules/dictionaries/components/AppearanceSelector'
import { createDictionarySelectLabels } from './utils'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import {
  invalidateCustomerDictionary,
  useCustomerDictionary,
} from './hooks/useCustomerDictionary'

export type InlineFieldType = UiInlineFieldType
export type InlineFieldProps = InlineTextEditorProps
export type InlineMultilineDisplayRenderer = NonNullable<InlineMultilineEditorProps['renderDisplay']>

export function InlineTextEditor(props: InlineFieldProps) {
  const { type = 'text', validator, recordId } = props
  const t = useT()
  const normalizeText = React.useCallback((value: unknown) => {
    if (typeof value === 'string') return value
    if (value === null || value === undefined) return ''
    return String(value)
  }, [])
  const [draft, setDraft] = React.useState<string>(() => normalizeText(props.value))
  const setDraftValue = React.useCallback((value: unknown) => {
    setDraft(normalizeText(value))
  }, [normalizeText])
  const [editing, setEditing] = React.useState(false)
  const currentRecordId = React.useMemo(() => (typeof recordId === 'string' ? recordId : null), [recordId])
  const isEmailField = type === 'email'
  const isPhoneField = type === 'tel'
  const trimmedDraft = React.useMemo(() => draft.trim(), [draft])
  const validationError = React.useMemo(() => {
    if (!validator) return null
    return validator(trimmedDraft)
  }, [trimmedDraft, validator])
  const isValidEmailForLookup = React.useMemo(() => {
    if (!isEmailField) return false
    if (!trimmedDraft.length) return false
    return !validationError
  }, [isEmailField, trimmedDraft, validationError])
  const { duplicate: emailDuplicate, checking: emailChecking } = useEmailDuplicateCheck(draft, {
    recordId: currentRecordId,
    disabled: !editing || !isValidEmailForLookup,
    matchMode: 'prefix',
  })
  const [phoneDuplicate, setPhoneDuplicate] = React.useState<{ id: string; label: string; href?: string } | null>(null)
  const [phoneChecking, setPhoneChecking] = React.useState(false)

  React.useEffect(() => {
    if (!editing) {
      setDraftValue(props.value)
    }
  }, [editing, props.value, setDraftValue])

  React.useEffect(() => {
    if (!editing || !isPhoneField) {
      setPhoneDuplicate(null)
      setPhoneChecking(false)
      return
    }
    const digits = draft.replace(/\\D/g, '')
    if (digits.length < 7) {
      setPhoneDuplicate(null)
      setPhoneChecking(false)
      return
    }
    let cancelled = false
    setPhoneChecking(true)
    void lookupPhoneDuplicate(digits, { recordId: currentRecordId })
      .then((result) => {
        if (cancelled) return
        setPhoneDuplicate(result)
      })
      .catch(() => {
        if (cancelled) return
        setPhoneDuplicate(null)
      })
      .finally(() => {
        if (cancelled) return
        setPhoneChecking(false)
      })
    return () => {
      cancelled = true
    }
  }, [currentRecordId, draft, editing, isPhoneField])

  return (
    <UiInlineTextEditor
      {...props}
      type={type}
      validator={validator}
      value={normalizeText(props.value)}
      onDraftChange={setDraftValue}
      onEditingChange={setEditing}
      renderBelowInput={({ resolvedType, error }) => {
        if (resolvedType === 'email') {
          if (error || !editing || !isValidEmailForLookup) return null
          if (emailDuplicate) {
            return (
              <p className="text-xs text-muted-foreground">
                {t('customers.people.detail.inline.emailDuplicate', undefined, { name: emailDuplicate.displayName })}{' '}
                <Link
                  className="font-medium text-primary underline underline-offset-2"
                  href={`/backend/customers/people-v2/${emailDuplicate.id}`}
                >
                  {t('customers.people.detail.inline.emailDuplicateLink')}
                </Link>
              </p>
            )
          }
          if (emailChecking) {
            return <p className="text-xs text-muted-foreground">{t('customers.people.detail.inline.emailChecking')}</p>
          }
        }
        if (resolvedType === 'tel') {
          if (error || !editing) return null
          if (phoneDuplicate) {
            return (
              <p className="text-xs text-muted-foreground">
                {t('customers.people.form.phoneDuplicateNotice', undefined, { name: phoneDuplicate.label })}{' '}
                {phoneDuplicate.href ? (
                  <Link
                    className="font-medium text-primary underline underline-offset-2"
                    href={phoneDuplicate.href}
                  >
                    {t('customers.people.form.phoneDuplicateLink')}
                  </Link>
                ) : null}
              </p>
            )
          }
          if (phoneChecking) {
            return <p className="text-xs text-muted-foreground">{t('customers.people.form.phoneChecking')}</p>
          }
        }
        return null
      }}
    />
  )
}
export const InlineMultilineEditor = UiInlineMultilineEditor
export const InlineSelectEditor = UiInlineSelectEditor

function createSocialRenderDisplay(IconComponent: typeof Briefcase): NonNullable<InlineFieldProps['renderDisplay']> {
  // eslint-disable-next-line react/display-name
  return ({ value, emptyLabel }) => {
    const raw = typeof value === 'string' ? value.trim() : ''
    if (!raw.length) {
      return <span className="text-sm text-muted-foreground">{emptyLabel}</span>
    }
    const display = raw.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '')
    return (
      <a
        className="inline-flex items-center gap-2 text-sm text-primary hover:text-primary/90 hover:underline"
        href={raw}
        target="_blank"
        rel="noreferrer"
      >
        <IconComponent aria-hidden className="h-4 w-4" />
        <span className="truncate">{display}</span>
      </a>
    )
  }
}

export const renderLinkedInDisplay = createSocialRenderDisplay(Briefcase)
export const renderTwitterDisplay = createSocialRenderDisplay(AtSign)

export const renderMultilineMarkdownDisplay: InlineMultilineDisplayRenderer = ({ value, emptyLabel }) => {
  const raw = typeof value === 'string' ? value : ''
  const trimmed = raw.trim()
  if (!trimmed.length) {
    return <span className="text-muted-foreground">{emptyLabel}</span>
  }
  return (
    <MarkdownContent
      format="markdown"
      body={raw}
      className="text-sm text-foreground [&>*]:mb-2 [&>*:last-child]:mb-0 [&_ul]:ml-4 [&_ul]:list-disc [&_ol]:ml-4 [&_ol]:list-decimal [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_pre]:rounded-md [&_pre]:bg-muted [&_pre]:p-3 [&_pre]:text-xs"
    />
  )
}

type DictionaryEditorProps = {
  label: string
  value: string | null | undefined
  emptyLabel: string
  onSave: (value: string | null) => Promise<void>
  kind: CustomerDictionaryKind
  variant?: 'default' | 'muted'
  activateOnClick?: boolean
  containerClassName?: string
  triggerClassName?: string
  selectClassName?: string
}

export function InlineDictionaryEditor({
  label,
  value,
  emptyLabel,
  onSave,
  kind,
  variant = 'default',
  activateOnClick = false,
  containerClassName,
  triggerClassName,
  selectClassName,
}: DictionaryEditorProps) {
  const t = useT()
  const queryClient = useQueryClient()
  const translate = React.useCallback(
    (key: string, fallback: string) => {
      const result = t(key)
      return result === key ? fallback : result
    },
    [t],
  )
  const dictionaryLabels = React.useMemo(() => createDictionarySelectLabels(kind, translate), [kind, translate])
  const scopeVersion = useOrganizationScopeVersion()
  const dictionaryQuery = useCustomerDictionary(kind, scopeVersion)
  const dictionaryMap = dictionaryQuery.data?.map ?? null
  const selectOptions = React.useMemo<InlineSelectOption[]>(() => {
    if (!dictionaryMap) return []
    return Object.values(dictionaryMap).map((entry) => ({ value: entry.value, label: entry.label }))
  }, [dictionaryMap])

  const handleSave = React.useCallback(
    async (nextValue: string | null) => {
      try {
        await onSave(nextValue)
        await invalidateCustomerDictionary(queryClient, kind)
      } catch (err) {
        const message = err instanceof Error ? err.message : t('customers.people.detail.inline.error')
        flash(message, 'error')
      }
    },
    [kind, onSave, queryClient, t],
  )

  return (
    <UiInlineSelectEditor
      label={label}
      value={value}
      emptyLabel={emptyLabel}
      options={selectOptions}
      onSave={handleSave}
      variant={variant}
      activateOnClick={activateOnClick}
      containerClassName={containerClassName}
      triggerClassName={triggerClassName}
      hideLabel={false}
      renderEditor={({ value: selectValue, onChange }) => (
        <>
          <DictionarySelectField
            kind={kind}
            value={selectValue.length ? selectValue : undefined}
            onChange={(next) => onChange(next ?? '')}
            labels={dictionaryLabels}
            selectClassName={selectClassName}
          />
          {dictionaryQuery.isError ? (
            <p className="text-xs text-status-error-text">
              {dictionaryQuery.error instanceof Error
                ? dictionaryQuery.error.message
                : translate('customers.people.form.dictionary.errorLoad', 'Failed to load options')}
            </p>
          ) : null}
        </>
      )}
      renderDisplay={({ value: currentValue }) => {
        if (dictionaryMap) {
          return (
            <DictionaryValue
              value={currentValue}
              map={dictionaryMap}
              fallback={<span className="text-sm text-muted-foreground">{emptyLabel}</span>}
              appearance={dictionaryValueAppearance(kind)}
            />
          )
        }
        if (currentValue && currentValue.length) {
          return <span className="break-words text-sm">{currentValue}</span>
        }
        if (dictionaryQuery.isLoading) {
          return (
            <span className="text-sm text-muted-foreground">
              {translate('customers.people.form.dictionary.loading', 'Loading…')}
            </span>
          )
        }
        return <span className="text-sm text-muted-foreground">{emptyLabel}</span>
      }}
    />
  )
}

export type NextInteractionPayload = {
  at: string
  name: string
  refId?: string | null
  icon?: string | null
  color?: string | null
}

type NextInteractionEditorProps = {
  label: string
  valueAt: string | null | undefined
  valueName: string | null | undefined
  valueRefId: string | null | undefined
  valueIcon: string | null | undefined
  valueColor: string | null | undefined
  emptyLabel: string
  onSave: (next: NextInteractionPayload | null) => Promise<void>
  activateOnClick?: boolean
}

export function InlineNextInteractionEditor({
  label,
  valueAt,
  valueName,
  valueRefId,
  valueIcon,
  valueColor,
  emptyLabel,
  onSave,
  activateOnClick: requestedActivation = false,
}: NextInteractionEditorProps) {
  const t = useT()
  const locale = useLocale()
  const readOnly = useDetailReadOnly()
  const activateOnClick = requestedActivation && !readOnly
  const [editing, setEditing] = React.useState(false)
  const [draftDate, setDraftDate] = React.useState<string>(() => (valueAt ? valueAt.slice(0, 16) : ''))
  const [draftName, setDraftName] = React.useState(valueName ?? '')
  const [draftRefId, setDraftRefId] = React.useState(valueRefId ?? '')
  const [draftIcon, setDraftIcon] = React.useState(valueIcon ?? '')
  const [draftColor, setDraftColor] = React.useState<string | null>(valueColor ?? null)
  const [dateError, setDateError] = React.useState<string | null>(null)
  const [nameError, setNameError] = React.useState<string | null>(null)
  const [submitError, setSubmitError] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)
  const formRef = React.useRef<HTMLFormElement | null>(null)
  const dateErrorId = React.useId()
  const nameErrorId = React.useId()
  const containerClasses = cn('group relative rounded-lg border p-4', activateOnClick && !editing ? 'cursor-pointer' : null)
  const triggerLabel = editing
    ? t('ui.detail.inline.cancel', 'Cancel')
    : t('ui.detail.inline.edit', 'Edit')
  const requiredMessage = React.useMemo(
    () => t('customers.people.detail.inline.required', 'This field is required'),
    [t],
  )

  React.useEffect(() => {
    if (!editing) {
      setDraftDate(valueAt ? valueAt.slice(0, 16) : '')
      setDraftName(valueName ?? '')
      setDraftRefId(valueRefId ?? '')
      setDraftIcon(valueIcon ?? '')
      setDraftColor(valueColor ?? null)
      setDateError(null)
      setNameError(null)
      setSubmitError(null)
    }
  }, [editing, valueAt, valueName, valueRefId, valueIcon, valueColor])

  const appearanceLabels = React.useMemo(
    () => ({
      colorLabel: t('customers.people.detail.inline.nextInteractionColorLabel'),
      colorHelp: t('customers.people.detail.inline.nextInteractionColorHelp'),
      colorClearLabel: t('customers.people.detail.inline.nextInteractionColorClear'),
      iconLabel: t('customers.people.detail.inline.nextInteractionIconLabel'),
      iconPlaceholder: t('customers.people.detail.inline.nextInteractionIconPlaceholder'),
      iconPickerTriggerLabel: t('customers.people.detail.inline.nextInteractionIconBrowse'),
      iconSearchPlaceholder: t('customers.people.detail.inline.nextInteractionIconSearchPlaceholder'),
      iconSearchEmptyLabel: t('customers.people.detail.inline.nextInteractionIconSearchEmpty'),
      iconSuggestionsLabel: t('customers.people.detail.inline.nextInteractionIconSuggestions'),
      iconClearLabel: t('customers.people.detail.inline.nextInteractionIconClear'),
      previewEmptyLabel: t('customers.people.detail.inline.nextInteractionAppearanceEmpty'),
    }),
    [t],
  )

  const handleSave = React.useCallback(async () => {
    setSubmitError(null)
    setDateError(null)
    setNameError(null)
    const trimmedName = draftName.trim()
    let hasError = false
    if (!draftDate) {
      setDateError(requiredMessage)
      hasError = true
    }
    if (!trimmedName.length) {
      setNameError(requiredMessage)
      hasError = true
    }
    if (hasError) return
    const parsedDate = new Date(draftDate)
    if (Number.isNaN(parsedDate.getTime())) {
      setDateError(t('customers.people.detail.inline.nextInteractionInvalid'))
      return
    }
    const iso = parsedDate.toISOString()
    const trimmedRef = draftRefId.trim()
    const trimmedIcon = draftIcon.trim()
    const normalizedColor = (() => {
      if (!draftColor) return null
      const trimmed = draftColor.trim().toLowerCase()
      return /^#([0-9a-f]{6})$/.test(trimmed) ? trimmed : null
    })()
    setSaving(true)
    try {
      await onSave({
        at: iso,
        name: trimmedName,
        refId: trimmedRef.length ? trimmedRef : null,
        icon: trimmedIcon.length ? trimmedIcon : null,
        color: normalizedColor,
      })
      setEditing(false)
    } catch (err) {
      const message = err instanceof Error ? err.message : t('customers.people.detail.inline.error')
      setSubmitError(message)
    } finally {
      setSaving(false)
    }
  }, [draftColor, draftDate, draftIcon, draftName, draftRefId, onSave, requiredMessage, t])

  const handleFormSubmit = React.useCallback(
    (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      if (saving) return
      void handleSave()
    },
    [handleSave, saving],
  )

  const handleFormKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLFormElement>) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setEditing(false)
        return
      }
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        if (saving) return
        try {
          formRef.current?.requestSubmit()
        } catch {
          void handleSave()
        }
      }
    },
    [handleSave, saving],
  )

  const handleActivate = React.useCallback(() => {
    if (!editing) setEditing(true)
  }, [editing])

  const handleKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (!activateOnClick || editing) return
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        handleActivate()
      }
    },
    [activateOnClick, editing, handleActivate],
  )

  const handleInteractiveClick = React.useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (!activateOnClick || editing) return
      const target = event.target as HTMLElement
      const interactiveElement = target.closest('button, input, select, textarea, a, [role=\"link\"]')
      if (interactiveElement) {
        if (interactiveElement.tagName.toLowerCase() === 'a') {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
            return
          }
          event.preventDefault()
        } else {
          return
        }
      }
      handleActivate()
    },
    [activateOnClick, editing, handleActivate],
  )

  const interactiveProps: React.HTMLAttributes<HTMLDivElement> =
    activateOnClick && !editing
      ? {
          role: 'button' as const,
          tabIndex: 0,
          onClick: handleInteractiveClick,
          onKeyDown: handleKeyDown,
        }
      : {}

  return (
    <div className={containerClasses} onClick={handleInteractiveClick}>
      {!readOnly ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={cn(
            'absolute right-3 top-3 transition-opacity duration-150',
            editing ? 'opacity-100' : INLINE_TRIGGER_HIDDEN_CLASSES,
          )}
          onClick={(event) => {
            event.stopPropagation()
            setEditing((state) => !state)
          }}
          aria-label={triggerLabel}
          title={triggerLabel}
        >
          {editing ? <X className="h-4 w-4" aria-hidden /> : <Pencil className="h-4 w-4" aria-hidden />}
        </Button>
      ) : null}
      <div className="flex items-start gap-2" {...interactiveProps}>
        <div className="flex-1">
          <p className="text-xs uppercase tracking-wide text-muted-foreground">{label}</p>
          {editing ? (
            <form
              ref={formRef}
              className="mt-2 space-y-4"
              onSubmit={handleFormSubmit}
              onKeyDown={handleFormKeyDown}
            >
              <input
                type="datetime-local"
                className={cn(
                  'w-full rounded-md border px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  dateError ? 'border-destructive aria-invalid:border-destructive aria-invalid:ring-destructive' : null,
                )}
                value={draftDate}
                aria-invalid={dateError ? 'true' : undefined}
                aria-required="true"
                aria-describedby={dateError ? dateErrorId : undefined}
                onChange={(event) => {
                  if (dateError) setDateError(null)
                  if (submitError) setSubmitError(null)
                  setDraftDate(event.target.value)
                }}
              />
              {dateError ? (
                <p id={dateErrorId} className="text-xs text-destructive">
                  {dateError}
                </p>
              ) : null}
              <input
                placeholder={t('customers.people.detail.inline.nextInteractionName')}
                className={cn(
                  'w-full rounded-md border px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  nameError ? 'border-destructive aria-invalid:border-destructive aria-invalid:ring-destructive' : null,
                )}
                value={draftName}
                aria-invalid={nameError ? 'true' : undefined}
                aria-required="true"
                aria-describedby={nameError ? nameErrorId : undefined}
                onChange={(event) => {
                  if (submitError) setSubmitError(null)
                  if (nameError) setNameError(null)
                  setDraftName(event.target.value)
                }}
              />
              {nameError ? (
                <p id={nameErrorId} className="text-xs text-destructive">
                  {nameError}
                </p>
              ) : null}
              <input
                placeholder={t('customers.people.detail.inline.nextInteractionRef')}
                className="w-full rounded-md border px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                value={draftRefId}
                onChange={(event) => {
                  if (submitError) setSubmitError(null)
                  setDraftRefId(event.target.value)
                }}
              />
              <AppearanceSelector
                icon={draftIcon || null}
                color={draftColor}
                onIconChange={(next) => {
                  if (submitError) setSubmitError(null)
                  setDraftIcon(next ?? '')
                }}
                onColorChange={(next) => {
                  if (submitError) setSubmitError(null)
                  setDraftColor(next)
                }}
                iconSuggestions={ICON_SUGGESTIONS}
                disabled={saving}
                labels={appearanceLabels}
              />
              {submitError && !dateError && !nameError ? (
                <p className="text-xs text-destructive">{submitError}</p>
              ) : null}
              <div className="flex flex-wrap items-center gap-2">
                <Button type="submit" size="sm" disabled={saving}>
                  {saving ? <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" /> : null}
                  {t('customers.people.detail.inline.saveShortcut', 'Save ⌘⏎ / Ctrl+Enter')}
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)} disabled={saving}>
                  {t('customers.people.detail.inline.cancel')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={async () => {
                    setDraftDate('')
                    setDraftName('')
                    setDraftRefId('')
                    setDraftIcon('')
                    setDraftColor(null)
                    setDateError(null)
                    setNameError(null)
                    setSubmitError(null)
                    setSaving(true)
                    try {
                      await onSave(null)
                      setEditing(false)
                    } catch (err) {
                      const message = err instanceof Error ? err.message : t('customers.people.detail.inline.error')
                      setSubmitError(message)
                    } finally {
                      setSaving(false)
                    }
                  }}
                  disabled={saving}
                >
                  {t('customers.people.detail.inline.clear')}
                </Button>
              </div>
            </form>
          ) : (
            <div className="mt-1 text-sm">
              {valueAt ? (
                <div className="flex items-start gap-3">
                  {valueIcon ? (
                    <span className="inline-flex h-8 w-8 items-center justify-center rounded border border-border bg-card">
                      {renderDictionaryIcon(valueIcon, 'h-4 w-4')}
                    </span>
                  ) : null}
                  <div className="flex-1">
                    <span className="block">{formatDisplayDateTime(valueAt, locale)}</span>
                    {valueName ? <span className="text-xs text-muted-foreground">{valueName}</span> : null}
                  </div>
                  {valueColor ? renderDictionaryColor(valueColor, 'h-3 w-3 rounded-full border border-border') : null}
                </div>
              ) : (
                <span className="text-muted-foreground">{emptyLabel}</span>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
