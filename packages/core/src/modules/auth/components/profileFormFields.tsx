"use client"
import * as React from 'react'
import { Info } from 'lucide-react'
import type { CrudField } from '@open-mercato/ui/backend/CrudForm'
import { Input } from '@open-mercato/ui/primitives/input'
import { PasswordInput } from '@open-mercato/ui/primitives/password-input'

type BuildProfileFormFieldsArgs = {
  formId: string
  emailLabel: string
  currentPasswordLabel: string
  passwordLabel: string
  confirmPasswordLabel: string
  passwordDescription?: string
}

export function buildProfileFormFields({
  formId,
  emailLabel,
  currentPasswordLabel,
  passwordLabel,
  confirmPasswordLabel,
  passwordDescription,
}: BuildProfileFormFieldsArgs): CrudField[] {
  const emailInputId = `${formId}-field-email`
  const currentPasswordInputId = `${formId}-field-currentPassword`
  const passwordInputId = `${formId}-field-password`
  const passwordDescriptionId = `${formId}-field-password-description`
  const confirmPasswordInputId = `${formId}-field-confirmPassword`

  return [
    {
      id: 'email',
      label: '',
      type: 'custom',
      required: true,
      component: ({ value, error, setValue, autoFocus, disabled }) => (
        <>
          <div className="block text-sm font-medium">
            <label htmlFor={emailInputId}>{emailLabel}</label>
            <span aria-hidden="true" className="text-status-error-text"> *</span>
          </div>
          <Input
            id={emailInputId}
            type="text"
            autoComplete="email"
            aria-required="true"
            aria-invalid={Boolean(error) || undefined}
            value={typeof value === 'string' ? value : ''}
            onChange={(event) => setValue(event.target.value)}
            disabled={disabled}
            autoFocus={autoFocus}
            spellCheck={false}
            data-crud-focus-target=""
          />
        </>
      ),
    },
    {
      id: 'currentPassword',
      label: '',
      type: 'custom',
      component: ({ value, error, setValue, autoFocus, disabled }) => (
        <>
          <label htmlFor={currentPasswordInputId} className="block text-sm font-medium">
            {currentPasswordLabel}
          </label>
          <PasswordInput
            id={currentPasswordInputId}
            autoComplete="current-password"
            aria-invalid={Boolean(error) || undefined}
            value={typeof value === 'string' ? value : ''}
            onChange={(event) => setValue(event.target.value)}
            disabled={disabled}
            autoFocus={autoFocus}
            spellCheck={false}
            data-crud-focus-target=""
          />
        </>
      ),
    },
    {
      id: 'password',
      label: '',
      type: 'custom',
      component: ({ value, error, setValue, autoFocus, disabled }) => (
        <>
          <label htmlFor={passwordInputId} className="block text-sm font-medium">
            {passwordLabel}
          </label>
          <PasswordInput
            id={passwordInputId}
            autoComplete="new-password"
            aria-describedby={passwordDescription ? passwordDescriptionId : undefined}
            aria-invalid={Boolean(error) || undefined}
            value={typeof value === 'string' ? value : ''}
            onChange={(event) => setValue(event.target.value)}
            disabled={disabled}
            autoFocus={autoFocus}
            spellCheck={false}
            data-crud-focus-target=""
          />
          {passwordDescription ? (
            <div id={passwordDescriptionId} className="flex items-start gap-2 text-xs text-muted-foreground">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <div>{passwordDescription}</div>
            </div>
          ) : null}
        </>
      ),
    },
    {
      id: 'confirmPassword',
      label: '',
      type: 'custom',
      component: ({ value, error, setValue, autoFocus, disabled }) => (
        <>
          <label htmlFor={confirmPasswordInputId} className="block text-sm font-medium">
            {confirmPasswordLabel}
          </label>
          <PasswordInput
            id={confirmPasswordInputId}
            autoComplete="new-password"
            aria-invalid={Boolean(error) || undefined}
            value={typeof value === 'string' ? value : ''}
            onChange={(event) => setValue(event.target.value)}
            disabled={disabled}
            autoFocus={autoFocus}
            spellCheck={false}
            data-crud-focus-target=""
          />
        </>
      ),
    },
  ]
}
