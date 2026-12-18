'use client'

import * as React from 'react'
import { z } from 'zod'
import { CrudForm, type CrudField, type CrudCustomFieldRenderProps } from '@open-mercato/ui/backend/CrudForm'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { PasswordInput } from '@open-mercato/ui/primitives/password-input'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { getPasswordPolicy, getPasswordRequirements, buildPasswordSchema, validatePassword } from '@open-mercato/shared/lib/auth/passwordPolicy'
import { PasswordStrengthStatus } from './PasswordStrengthStatus'

type PasswordChangeValues = {
  currentPassword: string
  newPassword: string
  confirmPassword: string
}

type ChangePasswordResponse = {
  ok: boolean
}

export const passwordChangeFormId = 'security-password-change-form'
const formId = passwordChangeFormId
const requirementsId = `${formId}-requirements`

export type PasswordChangeFormProps = {
  onSuccess?: () => void
  onSavingChange?: (saving: boolean) => void
}

type PasswordInputFieldProps = CrudCustomFieldRenderProps & {
  label: string
  autoComplete: 'current-password' | 'new-password'
  describedBy?: string
  onValueChange?: (value: string) => void
}

function PasswordInputField({
  id,
  value,
  setValue,
  disabled,
  autoFocus,
  label,
  autoComplete,
  describedBy,
  onValueChange,
}: PasswordInputFieldProps) {
  return (
    <PasswordInput
      id={`${formId}-input-${id}`}
      aria-label={label}
      aria-required="true"
      aria-describedby={describedBy}
      autoComplete={autoComplete}
      showLockIcon={false}
      value={typeof value === 'string' ? value : ''}
      onChange={(event) => {
        const nextValue = event.target.value
        onValueChange?.(nextValue)
        setValue(nextValue)
      }}
      disabled={disabled}
      autoFocus={autoFocus}
    />
  )
}

export default function PasswordChangeForm({ onSuccess, onSavingChange }: PasswordChangeFormProps) {
  const t = useT()
  const [newPasswordValue, setNewPasswordValue] = React.useState('')

  const passwordPolicy = React.useMemo(() => getPasswordPolicy(), [])
  const passwordRequirements = React.useMemo(() => getPasswordRequirements(passwordPolicy), [passwordPolicy])

  const schema = React.useMemo(
    () =>
      z
        .object({
          currentPassword: z.string().min(1, t('security.profile.password.form.errors.currentRequired', 'Current password is required.')),
          newPassword: buildPasswordSchema({
            policy: passwordPolicy,
            message: t('security.profile.password.form.errors.passwordPolicy', 'Password does not meet the requirements.'),
          }),
          confirmPassword: z.string().min(1, t('security.profile.password.form.errors.confirmRequired', 'Please confirm the new password.')),
        })
        .superRefine((values, ctx) => {
          if (values.newPassword !== values.confirmPassword) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: t('security.profile.password.form.errors.passwordMismatch', 'Passwords do not match.'),
              path: ['confirmPassword'],
            })
          }
        }),
    [passwordPolicy, t],
  )

  const passwordValidation = React.useMemo(
    () => validatePassword(newPasswordValue, passwordPolicy),
    [newPasswordValue, passwordPolicy],
  )

  const hasNewPasswordInput = newPasswordValue.trim().length > 0
  const fields = React.useMemo<CrudField[]>(() => {
    const currentPasswordLabel = t('security.profile.password.form.currentPassword', 'Current password')
    const newPasswordLabel = t('security.profile.password.form.newPassword', 'New password')
    const confirmPasswordLabel = t('security.profile.password.form.confirmPassword', 'Confirm new password')

    return [
      {
        id: 'currentPassword',
        label: currentPasswordLabel,
        type: 'custom',
        required: true,
        component: (props) => (
          <PasswordInputField {...props} label={currentPasswordLabel} autoComplete="current-password" />
        ),
      },
      {
        id: 'newPassword',
        label: newPasswordLabel,
        type: 'custom',
        required: true,
        component: (props) => (
          <PasswordInputField
            {...props}
            label={newPasswordLabel}
            autoComplete="new-password"
            describedBy={requirementsId}
            onValueChange={setNewPasswordValue}
          />
        ),
      },
      {
        id: 'confirmPassword',
        label: confirmPasswordLabel,
        type: 'custom',
        required: true,
        component: (props) => (
          <PasswordInputField {...props} label={confirmPasswordLabel} autoComplete="new-password" />
        ),
      },
      {
        id: 'passwordRequirements',
        label: '',
        type: 'custom',
        component: () => (
          <div id={requirementsId}>
            <p className="sr-only">
              {t('security.profile.password.form.requirementsTitle', 'Password requirements')}
            </p>
            <PasswordStrengthStatus
              hasInput={hasNewPasswordInput}
              passwordPolicy={passwordPolicy}
              passwordRequirements={passwordRequirements}
              passwordValidation={passwordValidation}
            />
          </div>
        ),
      },
    ]
  }, [hasNewPasswordInput, passwordPolicy, passwordRequirements, passwordValidation, t])

  const changePassword = React.useCallback(
    async (values: PasswordChangeValues) => {
      if (!values.currentPassword.trim() || !values.newPassword.trim()) {
        throw createCrudFormError(
          t('security.profile.password.form.errors.required', 'Both current and new password are required.'),
        )
      }

      await readApiResultOrThrow<ChangePasswordResponse>(
        '/api/security/profile/password',
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            currentPassword: values.currentPassword,
            newPassword: values.newPassword,
          }),
        },
        { errorMessage: t('security.profile.password.form.errors.save', 'Failed to update password.') },
      )
    },
    [t],
  )

  const handleSubmit = React.useCallback(
    async (values: PasswordChangeValues) => {
      onSavingChange?.(true)
      try {
        await changePassword(values)
      } finally {
        onSavingChange?.(false)
      }
      flash(t('security.profile.password.form.success', 'Password updated.'), 'success')
      onSuccess?.()
    },
    [changePassword, onSavingChange, onSuccess, t],
  )

  return (
    <CrudForm<PasswordChangeValues>
      formId={formId}
      schema={schema}
      fields={fields}
      initialValues={{
        currentPassword: '',
        newPassword: '',
        confirmPassword: '',
      }}
      submitLabel={t('security.profile.password.form.submit', 'Update password')}
      onSubmit={handleSubmit}
      embedded
      hideFooterActions
      density="compact"
    />
  )
}
