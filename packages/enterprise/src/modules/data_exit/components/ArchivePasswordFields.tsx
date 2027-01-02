'use client'

import * as React from 'react'
import { Check, Copy, Eye, EyeOff, Lock, RefreshCw } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { FormField } from '@open-mercato/ui/primitives/form-field'
import { Input } from '@open-mercato/ui/primitives/input'
import {
  DATA_EXIT_ARCHIVE_PASSWORD_MAX_LENGTH,
  DATA_EXIT_ARCHIVE_PASSWORD_MIN_LENGTH,
} from '../data/validators'

const PASSWORD_UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ'
const PASSWORD_LOWER = 'abcdefghijkmnopqrstuvwxyz'
const PASSWORD_DIGITS = '23456789'
const PASSWORD_SYMBOLS = '!@#$%^&*-_'
const PASSWORD_ALL = PASSWORD_UPPER + PASSWORD_LOWER + PASSWORD_DIGITS + PASSWORD_SYMBOLS
const GENERATED_PASSWORD_LENGTH = 20

function randomIndex(max: number): number {
  const bytes = new Uint32Array(1)
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes)
    return bytes[0] % max
  }
  return Math.floor(Math.random() * max)
}

export function generateStrongArchivePassword(length: number = GENERATED_PASSWORD_LENGTH): string {
  const required = [
    PASSWORD_UPPER[randomIndex(PASSWORD_UPPER.length)],
    PASSWORD_LOWER[randomIndex(PASSWORD_LOWER.length)],
    PASSWORD_DIGITS[randomIndex(PASSWORD_DIGITS.length)],
    PASSWORD_SYMBOLS[randomIndex(PASSWORD_SYMBOLS.length)],
  ]
  const chars = [...required]
  while (chars.length < length) {
    chars.push(PASSWORD_ALL[randomIndex(PASSWORD_ALL.length)])
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomIndex(i + 1)
    const tmp = chars[i]
    chars[i] = chars[j]
    chars[j] = tmp
  }
  return chars.join('')
}

export type ArchivePasswordValidationErrors = {
  passwordError: string | null
  confirmError: string | null
}

export function validateArchivePasswordInputs(input: {
  enabled: boolean
  password: string
  confirmPassword: string
  t: ReturnType<typeof useT>
}): ArchivePasswordValidationErrors {
  if (!input.enabled) {
    return { passwordError: null, confirmError: null }
  }
  const { password, confirmPassword, t } = input
  let passwordError: string | null = null
  let confirmError: string | null = null

  if (!password || password.trim().length === 0) {
    passwordError = t(
      'data_exit.archivePassword.errors.required',
      'Enter a password to encrypt the archive.',
    )
  } else if (password.length < DATA_EXIT_ARCHIVE_PASSWORD_MIN_LENGTH) {
    passwordError = t(
      'data_exit.archivePassword.errors.minLength',
      'Use at least {min} characters.',
      { min: DATA_EXIT_ARCHIVE_PASSWORD_MIN_LENGTH },
    )
  } else if (password.length > DATA_EXIT_ARCHIVE_PASSWORD_MAX_LENGTH) {
    passwordError = t(
      'data_exit.archivePassword.errors.maxLength',
      'Use at most {max} characters.',
      { max: DATA_EXIT_ARCHIVE_PASSWORD_MAX_LENGTH },
    )
  }

  if (!confirmPassword) {
    confirmError = t(
      'data_exit.archivePassword.errors.confirmRequired',
      'Confirm the archive password.',
    )
  } else if (password !== confirmPassword) {
    confirmError = t(
      'data_exit.archivePassword.errors.mismatch',
      'Passwords do not match.',
    )
  }

  return { passwordError, confirmError }
}

export type ArchivePasswordFieldsProps = {
  enabled: boolean
  password: string
  confirmPassword: string
  passwordError?: string | null
  confirmError?: string | null
  disabled?: boolean
  required?: boolean
  onEnabledChange: (enabled: boolean) => void
  onPasswordChange: (value: string) => void
  onConfirmPasswordChange: (value: string) => void
}

export function ArchivePasswordFields({
  enabled,
  password,
  confirmPassword,
  passwordError,
  confirmError,
  disabled,
  required = false,
  onEnabledChange,
  onPasswordChange,
  onConfirmPasswordChange,
}: ArchivePasswordFieldsProps) {
  const t = useT()
  const [showPassword, setShowPassword] = React.useState(false)
  const [copied, setCopied] = React.useState(false)
  const checkboxId = React.useId()

  const handleToggle = (checked: boolean) => {
    if (required && !checked) return
    onEnabledChange(checked)
    if (!checked) {
      onPasswordChange('')
      onConfirmPasswordChange('')
      setShowPassword(false)
      setCopied(false)
    }
  }

  const handleGenerate = () => {
    const generated = generateStrongArchivePassword()
    onPasswordChange(generated)
    onConfirmPasswordChange(generated)
    setShowPassword(true)
    setCopied(false)
  }

  const handleCopy = async () => {
    if (!password) return
    try {
      await navigator.clipboard.writeText(password)
      setCopied(true)
      flash(t('data_exit.archivePassword.copied', 'Archive password copied to clipboard.'), 'success')
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      flash(t('data_exit.archivePassword.copyFailed', 'Could not copy the password.'), 'error')
    }
  }

  return (
    <div className="rounded-md border border-border bg-muted/20 p-4 space-y-4">
      <div className="flex items-start gap-3">
        <Checkbox
          id={checkboxId}
          checked={enabled}
          disabled={disabled || required}
          data-testid="archive-encrypt-toggle"
          onCheckedChange={(value) => handleToggle(value === true)}
          className="mt-0.5"
        />
        <div className="space-y-1">
          <label
            htmlFor={checkboxId}
            className="flex items-center gap-1.5 text-sm font-medium leading-none cursor-pointer"
          >
            <Lock className="size-3.5 text-muted-foreground" aria-hidden="true" />
            {t('data_exit.archivePassword.toggleLabel', 'Encrypt ZIP archive with a password (AES-256)')}
          </label>
          <p className="text-xs text-muted-foreground">
            {t(
              'data_exit.archivePassword.toggleDescription',
              'Protects every exported ZIP part with WinZip AE-2 (AES-256) encryption so the archive cannot be opened without the password.',
            )}
          </p>
        </div>
      </div>

      {enabled ? (
        <div className="space-y-4 pl-0 sm:pl-7">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <FormField
              label={t('data_exit.archivePassword.passwordLabel', 'Archive password')}
              error={passwordError ?? undefined}
            >
              <div className="flex items-center gap-1.5">
                <Input
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  disabled={disabled}
                  autoComplete="new-password"
                  placeholder={t('data_exit.archivePassword.passwordPlaceholder', 'At least 8 characters')}
                  aria-label={t('data_exit.archivePassword.passwordLabel', 'Archive password')}
                  data-testid="archive-password-input"
                  onChange={(event) => {
                    onPasswordChange(event.target.value)
                    if (copied) setCopied(false)
                  }}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  disabled={disabled}
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={
                    showPassword
                      ? t('data_exit.archivePassword.hidePassword', 'Hide password')
                      : t('data_exit.archivePassword.showPassword', 'Show password')
                  }
                  data-testid="archive-password-toggle-visibility"
                >
                  {showPassword ? (
                    <EyeOff className="size-4" aria-hidden="true" />
                  ) : (
                    <Eye className="size-4" aria-hidden="true" />
                  )}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={disabled}
                  onClick={handleGenerate}
                  data-testid="archive-password-generate"
                >
                  <RefreshCw className="mr-1.5 size-3.5" aria-hidden="true" />
                  {t('data_exit.archivePassword.generate', 'Generate')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  disabled={disabled || !password}
                  onClick={() => void handleCopy()}
                  aria-label={t('data_exit.archivePassword.copy', 'Copy password')}
                  data-testid="archive-password-copy"
                >
                  {copied ? (
                    <Check className="size-4" aria-hidden="true" />
                  ) : (
                    <Copy className="size-4" aria-hidden="true" />
                  )}
                </Button>
              </div>
            </FormField>

            <FormField
              label={t('data_exit.archivePassword.confirmLabel', 'Confirm password')}
              error={confirmError ?? undefined}
            >
              <Input
                type={showPassword ? 'text' : 'password'}
                value={confirmPassword}
                disabled={disabled}
                autoComplete="new-password"
                placeholder={t('data_exit.archivePassword.confirmPlaceholder', 'Re-enter password')}
                aria-label={t('data_exit.archivePassword.confirmLabel', 'Confirm password')}
                data-testid="archive-password-confirm"
                onChange={(event) => onConfirmPasswordChange(event.target.value)}
              />
            </FormField>
          </div>

          <Alert status="information" size="sm">
            <AlertDescription>
              {t(
                'data_exit.archivePassword.notice',
                'The password is encrypted while the export runs and erased once the archive is sealed. Save it now and share it with the recipient over a separate channel.',
              )}
            </AlertDescription>
          </Alert>
        </div>
      ) : null}
    </div>
  )
}
