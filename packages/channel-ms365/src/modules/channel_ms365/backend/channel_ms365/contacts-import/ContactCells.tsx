"use client"

import * as React from 'react'
import Link from 'next/link'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { FormField } from '@open-mercato/ui/primitives/form-field'
import { Input } from '@open-mercato/ui/primitives/input'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { SwitchField } from '@open-mercato/ui/primitives/switch-field'
import { SimpleTooltip } from '@open-mercato/ui/primitives/tooltip'
import { useModuleEnabled } from '@open-mercato/ui/backend/modules/useModuleEnabled'
import { MAX_PERSON_NAME_LENGTH, type ContactCandidate, type ContactRowDraft } from './types'
import type { SelectionBlockReason } from './selection'

export function SelectCell({
  draft,
  blockReason,
  onToggle,
}: {
  draft: ContactRowDraft
  blockReason: SelectionBlockReason | null
  onToggle: (selected: boolean) => void
}) {
  const t = useT()
  const disabled = blockReason !== null
  const checkbox = (
    <Checkbox
      checked={draft.selected}
      disabled={disabled}
      onCheckedChange={(checked) => onToggle(checked === true)}
      aria-label={t('channel_ms365.contactsImport.selection.selectRow', 'Select {name}', { name: draft.label })}
      data-testid={`contacts-import-select-${draft.contactId}`}
    />
  )
  if (!blockReason) return checkbox
  const hint = blockReason === 'needs_name'
    ? t('channel_ms365.contactsImport.selection.blocked.needsName', 'Enter a first and last name to select this contact.')
    : blockReason === 'company_name'
      ? t('channel_ms365.contactsImport.selection.blocked.companyName', 'Enter a name for the new company.')
      : blockReason === 'existing'
        ? t('channel_ms365.contactsImport.selection.blocked.existing', 'This contact is already in the CRM.')
        : blockReason === 'imported'
          ? t('channel_ms365.contactsImport.selection.blocked.imported', 'This contact was already imported.')
          : t('channel_ms365.contactsImport.selection.blocked.noPermission', 'You are not allowed to import contacts.')
  return (
    <SimpleTooltip content={hint}>
      <span className="inline-flex" tabIndex={0}>{checkbox}</span>
    </SimpleTooltip>
  )
}

function RowError({ message }: { message: string | null | undefined }) {
  if (!message) return null
  return <span className="text-xs text-status-error-text" role="alert">{message}</span>
}

export function NameCell({
  contact,
  draft,
  disabled,
  error,
  onNameChange,
}: {
  contact: ContactCandidate
  draft: ContactRowDraft
  disabled: boolean
  error?: string | null
  onNameChange: (patch: { firstName?: string; lastName?: string }) => void
}) {
  const t = useT()
  if (!contact.needsName) {
    return (
      <div className="flex min-w-0 max-w-xs flex-col">
        <SimpleTooltip content={draft.label}>
          <span className="truncate text-sm font-medium">{draft.label}</span>
        </SimpleTooltip>
        {contact.jobTitle ? (
          <SimpleTooltip content={contact.jobTitle}>
            <span className="truncate text-xs text-muted-foreground">{contact.jobTitle}</span>
          </SimpleTooltip>
        ) : null}
        <RowError message={error} />
      </div>
    )
  }
  return (
    <div className="flex min-w-56 max-w-xs flex-col gap-2">
      <span className="text-xs text-muted-foreground">
        {t('channel_ms365.contactsImport.needsName', 'This contact has no name in Outlook. Enter one to import it.')}
      </span>
      <div className="grid grid-cols-2 gap-2">
        <FormField label={t('channel_ms365.contactsImport.name.firstName', 'First name')}>
          <Input
            value={draft.firstName}
            maxLength={MAX_PERSON_NAME_LENGTH}
            disabled={disabled}
            onChange={(event) => onNameChange({ firstName: event.target.value })}
          />
        </FormField>
        <FormField label={t('channel_ms365.contactsImport.name.lastName', 'Last name')}>
          <Input
            value={draft.lastName}
            maxLength={MAX_PERSON_NAME_LENGTH}
            disabled={disabled}
            onChange={(event) => onNameChange({ lastName: event.target.value })}
          />
        </FormField>
      </div>
      <RowError message={error} />
    </div>
  )
}

export function EmailCell({ contact }: { contact: ContactCandidate }) {
  const t = useT()
  const [first, ...rest] = contact.emails
  if (!first) {
    return <span className="text-sm text-muted-foreground">{t('channel_ms365.contactsImport.noEmail', 'No email')}</span>
  }
  return (
    <div className="flex min-w-0 flex-col">
      <SimpleTooltip content={contact.emails.join(', ')}>
        <span className="truncate text-sm">{first}</span>
      </SimpleTooltip>
      {rest.length ? (
        <span className="text-xs text-muted-foreground">
          {t('channel_ms365.contactsImport.moreEmails', '+{count} more', { count: rest.length })}
        </span>
      ) : null}
    </div>
  )
}

export type ImportAnywayControl = {
  checked: boolean
  disabled: boolean
  onChange: (checked: boolean) => void
}

export function StateCell({ contact, importAnyway }: { contact: ContactCandidate; importAnyway?: ImportAnywayControl }) {
  const t = useT()
  const customersEnabled = useModuleEnabled('customers')
  let badge: React.ReactNode
  if (contact.state === 'imported') {
    badge = (
      <div className="flex flex-col items-start gap-1">
        <StatusBadge variant="success" dot>{t('channel_ms365.contactsImport.states.imported', 'Imported')}</StatusBadge>
        {contact.importedPersonEntityId && customersEnabled !== false ? (
          <Link
            className="text-xs text-primary underline-offset-4 hover:underline"
            href={`/backend/customers/people-v2/${contact.importedPersonEntityId}`}
          >
            {t('channel_ms365.contactsImport.states.openPerson', 'Open person')}
          </Link>
        ) : null}
      </div>
    )
  } else if (contact.state === 'existing') {
    const matches = contact.existingPeople
      .map((person) => `${person.displayName} (${person.email})`)
      .join(', ')
    badge = (
      <SimpleTooltip
        content={t('channel_ms365.contactsImport.states.existingTooltip', 'Already in the CRM: {people}', { people: matches })}
      >
        <span className="inline-flex" tabIndex={0}>
          <StatusBadge variant="neutral" dot>{t('channel_ms365.contactsImport.states.existing', 'In CRM')}</StatusBadge>
        </span>
      </SimpleTooltip>
    )
  } else {
    badge = <StatusBadge variant="info" dot>{t('channel_ms365.contactsImport.states.new', 'New')}</StatusBadge>
  }
  if (!contact.pendingLink) return <>{badge}</>
  return (
    <div className="flex flex-col items-start gap-1">
      {badge}
      <SimpleTooltip
        content={t('channel_ms365.contactsImport.states.pendingLinkTooltip', 'An earlier import of this contact was interrupted. Importing it again checks for a duplicate first.')}
      >
        <span className="inline-flex" tabIndex={0}>
          <StatusBadge variant="warning">{t('channel_ms365.contactsImport.states.pendingLink', 'Interrupted import')}</StatusBadge>
        </span>
      </SimpleTooltip>
      {importAnyway ? (
        <SwitchField
          flip
          checked={importAnyway.checked}
          disabled={importAnyway.disabled}
          onCheckedChange={importAnyway.onChange}
          label={t('channel_ms365.contactsImport.importAnyway.toggle', 'Import anyway')}
          data-testid={`contacts-import-anyway-${contact.contactId}`}
        />
      ) : null}
    </div>
  )
}
