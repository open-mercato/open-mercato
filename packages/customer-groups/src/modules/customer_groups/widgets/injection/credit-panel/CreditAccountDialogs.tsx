"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { CrudForm, type CrudField } from '@open-mercato/ui/backend/CrudForm'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { createCrud, updateCrud } from '@open-mercato/ui/backend/utils/crud'
import { extractOptimisticLockConflict } from '@open-mercato/ui/backend/utils/optimisticLock'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { useDialogKeyHandler } from '@open-mercato/ui/hooks/useDialogKeyHandler'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import {
  CREDIT_ACCOUNTS_API_PATH,
  CREDIT_ACCOUNTS_CRUD_PATH,
  parseAdjustAmountInput,
  parseCreditLimitInput,
  parseCurrencyCodeInput,
  readCreditServerError,
  type CreditAccountRow,
} from './creditPanelData'

type CreateFormValues = { currencyCode?: unknown; creditLimit?: unknown }
type EditFormValues = { id?: string; creditLimit?: unknown; isOnHold?: unknown; holdReason?: unknown; updatedAt?: string | null }
type AdjustFormValues = { amount?: unknown; note?: unknown }

function useDialogForm(onClose: () => void) {
  const contentRef = React.useRef<HTMLDivElement | null>(null)
  const submit = React.useCallback(() => contentRef.current?.querySelector('form')?.requestSubmit(), [])
  const onKeyDown = useDialogKeyHandler({ onConfirm: submit, onCancel: onClose })
  return { contentRef, onKeyDown }
}

function CreditDialogShell({
  open,
  title,
  onClose,
  children,
}: {
  open: boolean
  title: string
  onClose: () => void
  children: React.ReactNode
}) {
  const { contentRef, onKeyDown } = useDialogForm(onClose)
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <DialogContent ref={contentRef} onKeyDown={onKeyDown}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        {open ? children : null}
      </DialogContent>
    </Dialog>
  )
}

function trimmedText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function serverFieldError(error: unknown, field: string, codes: string[]): never {
  const server = readCreditServerError(error)
  if (server.code && codes.includes(server.code) && server.message) {
    throw createCrudFormError(server.message, { [field]: server.message })
  }
  throw error
}

export function CreateCreditAccountDialog({
  open,
  customerId,
  onClose,
  onSaved,
}: {
  open: boolean
  customerId: string
  onClose: () => void
  onSaved: () => void
}) {
  const t = useT()
  const fields = React.useMemo<CrudField[]>(
    () => [
      { id: 'currencyCode', label: t('customer_groups.groups.creditTab.field.currency', 'Currency'), type: 'text', required: true },
      { id: 'creditLimit', label: t('customer_groups.groups.creditTab.field.limit', 'Limit'), type: 'decimal', required: true },
    ],
    [t],
  )

  const handleSubmit = React.useCallback(
    async (values: CreateFormValues) => {
      const currencyCode = parseCurrencyCodeInput(values.currencyCode)
      if (!currencyCode) {
        const message = t('customer_groups.groups.creditTab.errors.currencyInvalid', 'Enter a three-letter currency code, for example EUR.')
        throw createCrudFormError(message, { currencyCode: message })
      }
      const amount = parseCreditLimitInput(values.creditLimit)
      if (amount === null) {
        const message = t('customer_groups.groups.creditTab.errors.limitInvalid', 'Enter a limit of zero or more, with up to two decimal places.')
        throw createCrudFormError(message, { creditLimit: message })
      }
      try {
        await createCrud(
          CREDIT_ACCOUNTS_CRUD_PATH,
          { customerId, creditLimit: { amount, currencyCode } },
          { errorMessage: t('customer_groups.groups.creditTab.errors.createFailed', 'Failed to create the credit account.') },
        )
      } catch (error) {
        const server = readCreditServerError(error)
        if (server.code === 'invalid_amount') serverFieldError(error, 'creditLimit', ['invalid_amount'])
        serverFieldError(error, 'currencyCode', ['credit_account_exists', 'credit_currency_unsupported'])
      }
      flash(t('customer_groups.groups.creditTab.created', 'Credit account created.'), 'success')
      onClose()
      onSaved()
    },
    [customerId, onClose, onSaved, t],
  )

  return (
    <CreditDialogShell
      open={open}
      title={t('customer_groups.groups.creditTab.createDialog.title', 'Create credit account')}
      onClose={onClose}
    >
      <CrudForm<CreateFormValues>
        embedded
        fields={fields}
        initialValues={{ currencyCode: '', creditLimit: '' }}
        submitLabel={t('customer_groups.groups.creditTab.createDialog.submit', 'Create')}
        onSubmit={handleSubmit}
      />
    </CreditDialogShell>
  )
}

export function EditCreditAccountDialog({
  account,
  onClose,
  onSaved,
}: {
  account: CreditAccountRow | null
  onClose: () => void
  onSaved: () => void
}) {
  const t = useT()
  const fields = React.useMemo<CrudField[]>(
    () => [
      { id: 'creditLimit', label: t('customer_groups.groups.creditTab.field.limit', 'Limit'), type: 'decimal', required: true },
      { id: 'isOnHold', label: t('customer_groups.groups.creditTab.status.onHold', 'On hold'), type: 'checkbox' },
      {
        id: 'holdReason',
        label: t('customer_groups.groups.creditTab.field.holdReason', 'Hold reason'),
        type: 'textarea',
        maxLength: 2000,
        visibleWhen: { field: 'isOnHold', equals: true },
        description: t('customer_groups.groups.creditTab.field.holdReasonHelp', 'Required while the account is on hold.'),
      },
    ],
    [t],
  )

  const initialValues = React.useMemo<EditFormValues>(
    () => ({
      id: account?.id,
      creditLimit: account?.creditLimit?.amount ?? '',
      isOnHold: account?.isOnHold ?? false,
      holdReason: account?.holdReason ?? '',
      updatedAt: account?.updatedAt ?? null,
    }),
    [account],
  )

  const handleSubmit = React.useCallback(
    async (values: EditFormValues) => {
      if (!account) return
      const amount = parseCreditLimitInput(values.creditLimit)
      if (amount === null) {
        const message = t('customer_groups.groups.creditTab.errors.limitInvalid', 'Enter a limit of zero or more, with up to two decimal places.')
        throw createCrudFormError(message, { creditLimit: message })
      }
      const isOnHold = values.isOnHold === true
      const holdReason = isOnHold ? trimmedText(values.holdReason) : ''
      if (isOnHold && !holdReason) {
        const message = t('customer_groups.errors.creditHoldReasonRequired', 'A hold reason is required while the account is on hold.')
        throw createCrudFormError(message, { holdReason: message })
      }
      try {
        await updateCrud(
          CREDIT_ACCOUNTS_CRUD_PATH,
          {
            id: account.id,
            creditLimit: { amount, currencyCode: account.currencyCode },
            isOnHold,
            holdReason: isOnHold ? holdReason : null,
          },
          { errorMessage: t('customer_groups.groups.creditTab.errors.saveFailed', 'Failed to update the credit account.') },
        )
      } catch (error) {
        serverFieldError(error, 'creditLimit', ['invalid_amount'])
      }
      flash(t('customer_groups.groups.creditTab.saved', 'Credit account updated.'), 'success')
      onClose()
      onSaved()
    },
    [account, onClose, onSaved, t],
  )

  return (
    <CreditDialogShell
      open={account !== null}
      title={t('customer_groups.groups.creditTab.editDialog.title', 'Edit credit account')}
      onClose={onClose}
    >
      <CrudForm<EditFormValues>
        key={account?.id}
        embedded
        fields={fields}
        initialValues={initialValues}
        submitLabel={t('customer_groups.groups.creditTab.editDialog.submit', 'Save')}
        onSubmit={handleSubmit}
      />
    </CreditDialogShell>
  )
}

type IdempotencyState = { key: string; signature: string | null }

function mintIdempotencyKey(): string {
  return crypto.randomUUID()
}

export function AdjustCreditDialog({
  account,
  onClose,
  onPosted,
}: {
  account: CreditAccountRow | null
  onClose: () => void
  onPosted: () => void
}) {
  const t = useT()
  const idempotency = React.useRef<IdempotencyState | null>(null)
  const accountId = account?.id ?? null

  React.useEffect(() => {
    idempotency.current = accountId ? { key: mintIdempotencyKey(), signature: null } : null
  }, [accountId])

  const fields = React.useMemo<CrudField[]>(
    () => [
      {
        id: 'amount',
        label: t('customer_groups.groups.creditTab.field.amount', 'Amount'),
        type: 'decimal',
        required: true,
        description: t(
          'customer_groups.groups.creditTab.field.amountHelp',
          'A positive amount raises exposure and a negative amount lowers it. Payments are not settled automatically: record a received payment as a negative amount.',
        ),
      },
      {
        id: 'note',
        label: t('customer_groups.groups.creditTab.field.note', 'Note'),
        type: 'textarea',
        required: true,
        maxLength: 2000,
      },
    ],
    [t],
  )

  const handleSubmit = React.useCallback(
    async (values: AdjustFormValues) => {
      if (!account) return
      const amount = parseAdjustAmountInput(values.amount)
      if (amount === null) {
        const message = t('customer_groups.groups.creditTab.errors.amountInvalid', 'Enter an amount other than zero, with up to two decimal places.')
        throw createCrudFormError(message, { amount: message })
      }
      const note = trimmedText(values.note)
      if (!note) {
        const message = t('customer_groups.errors.creditAdjustNoteRequired', 'A note is required for every credit adjustment.')
        throw createCrudFormError(message, { note: message })
      }
      const signature = JSON.stringify([amount, note])
      const current = idempotency.current
      const state: IdempotencyState =
        current && (current.signature === null || current.signature === signature)
          ? { key: current.key, signature }
          : { key: mintIdempotencyKey(), signature }
      idempotency.current = state
      try {
        // eslint-disable-next-line om-ds/require-loading-state -- a write inside CrudForm onSubmit; CrudForm owns the pending state.
        await apiCallOrThrow(
          `${CREDIT_ACCOUNTS_API_PATH}/${encodeURIComponent(account.id)}/adjust`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              amount: { amount, currencyCode: account.currencyCode },
              note,
              idempotencyKey: state.key,
            }),
          },
          { errorMessage: t('customer_groups.errors.creditAdjustFailed', 'Failed to post the credit adjustment.') },
        )
      } catch (error) {
        if (extractOptimisticLockConflict(error)) throw error
        const server = readCreditServerError(error)
        if (server.code === 'invalid_amount') serverFieldError(error, 'amount', ['invalid_amount'])
        if (server.code === 'idempotency_key_mismatch') {
          idempotency.current = { key: mintIdempotencyKey(), signature: null }
          throw createCrudFormError(server.message ?? t('customer_groups.errors.idempotency_key_mismatch', 'This idempotency key was already used for a different request.'))
        }
        if (server.message && server.status !== null && server.status >= 400 && server.status < 500) {
          throw createCrudFormError(server.message)
        }
        throw createCrudFormError(t('customer_groups.errors.creditAdjustFailed', 'Failed to post the credit adjustment.'))
      }
      flash(t('customer_groups.groups.creditTab.adjusted', 'Adjustment posted.'), 'success')
      onClose()
      onPosted()
    },
    [account, onClose, onPosted, t],
  )

  return (
    <CreditDialogShell
      open={account !== null}
      title={t('customer_groups.groups.creditTab.adjustDialog.title', 'Post credit adjustment')}
      onClose={onClose}
    >
      <CrudForm<AdjustFormValues>
        key={accountId ?? undefined}
        embedded
        fields={fields}
        initialValues={{ amount: '', note: '' }}
        submitLabel={t('customer_groups.groups.creditTab.adjustDialog.submit', 'Post adjustment')}
        onSubmit={handleSubmit}
      />
    </CreditDialogShell>
  )
}
