"use client"
import { useCallback, useState, useEffect, type ReactNode } from 'react'
import { useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { PasswordInput } from '@open-mercato/ui/primitives/password-input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Button } from '@open-mercato/ui/primitives/button'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { SearchX } from 'lucide-react'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { usePortalContext } from '@open-mercato/ui/portal/PortalContext'

type Props = {
  params: { orgSlug: string }
  verify?: boolean
  beforeForm?: ReactNode
  afterForm?: ReactNode
}

export function PortalPasswordForm({ params, verify = false, beforeForm, afterForm }: Props) {
  const t = useT()
  const orgSlug = params.orgSlug
  const { tenant } = usePortalContext()
  const searchParams = useSearchParams()

  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<{ passwordSet?: boolean } | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const token = searchParams.get('token')
  const emailChangeConfirmOnly = verify && searchParams.get('mode') === 'email-change'
  const noTokenMessage = verify
    ? t('portal.verify.error.invalidToken', 'Verification token is missing.')
    : t('portal.resetPassword.error.noToken', 'Invalid or missing reset token.')

  useEffect(() => {
    if (!token) setError(noTokenMessage)
  }, [token, noTokenMessage])

  const handleSubmit = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault()
      setError(null)

      if (!token) {
        setError(noTokenMessage)
        return
      }

      if (!emailChangeConfirmOnly) {
        if (password !== confirmPassword) {
          setError(t('portal.resetPassword.error.passwordMismatch', 'Passwords do not match.'))
          return
        }

        if (password.length < 8) {
          setError(t('portal.resetPassword.error.passwordTooShort', 'Password must be at least 8 characters long.'))
          return
        }
      }

      setSubmitting(true)
      try {
        const endpoint = verify ? '/api/customer_accounts/email/verify' : '/api/customer_accounts/password/reset-confirm'
        const payload = emailChangeConfirmOnly ? { token } : { token, password }
        const result = await apiCall<{ ok: boolean; error?: string; passwordSet?: boolean }>(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        })

        if (result.ok && result.result?.ok) {
          setSuccess({ passwordSet: verify ? result.result.passwordSet : true })
          return
        }

        if (result.status === 400 && result.result?.error === 'Validation failed') {
          setError(t('portal.password.error.policy', 'Check the password requirements and your details, then try again.'))
        } else if (verify) {
          setError(t('portal.verify.error.generic', 'Email verification failed. Please try again.'))
        } else if (result.status === 400) {
          setError(t('portal.resetPassword.error.invalidToken', 'Invalid or expired reset token.'))
        } else {
          setError(result.result?.error || t('portal.resetPassword.error.generic', 'Password reset failed. Please try again.'))
        }
      } catch {
        setError(verify
          ? t('portal.verify.error.generic', 'Email verification failed. Please try again.')
          : t('portal.resetPassword.error.generic', 'Password reset failed. Please try again.'))
      } finally {
        setSubmitting(false)
      }
    },
    [token, password, confirmPassword, t, verify, emailChangeConfirmOnly, noTokenMessage],
  )

  if (tenant.loading) {
    return <div className="flex items-center justify-center py-20"><Spinner /></div>
  }

  if (tenant.error) {
    return (
      <div className="mx-auto w-full max-w-md py-12">
        <EmptyState
          variant="subtle"
          size="lg"
          icon={<SearchX className="h-6 w-6" aria-hidden />}
          title={t('portal.org.invalid', 'Organization not found.')}
        />
      </div>
    )
  }

  if (success) {
    const successMessage = success.passwordSet === true
      ? t('portal.resetPassword.success.message', 'You can now sign in with your new password.')
      : emailChangeConfirmOnly
        ? t('portal.verify.emailChange.success.message', 'Your existing password has not changed. You can now sign in with your updated email address.')
        : success.passwordSet === false
          ? t('portal.verify.success.passwordNotSet', 'No new password was set. Use your existing sign-in method or reset your password.')
          : null

    return (
      <div className="mx-auto w-full max-w-sm">
        <div className="mb-8 text-center">
          <h1 className="text-2xl font-bold tracking-tight">{verify
            ? t('portal.verify.success.title', 'Email verified')
            : t('portal.resetPassword.success.title', 'Password Reset Complete')}</h1>
          <p className="mt-1.5 text-sm text-muted-foreground">{verify
            ? t('portal.verify.success.description', 'Your email has been verified. You can now sign in to the portal.')
            : t('portal.resetPassword.success.description', 'Your password has been successfully reset.')}</p>
        </div>

        {successMessage && (
          <Alert>
            <AlertDescription>{successMessage}</AlertDescription>
          </Alert>
        )}

        <div className="mt-6 text-center">
          <Link href={`/${orgSlug}/portal/login`} className="font-medium text-foreground underline underline-offset-4 hover:opacity-80">
            {t('portal.resetPassword.success.loginLink', 'Go to Sign In')}
          </Link>
        </div>
      </div>
    )
  }

  return (
    <div className="mx-auto w-full max-w-sm">
      <div className="mb-8 text-center">
        <h1 className="text-2xl font-bold tracking-tight">{verify
          ? t('portal.verify.title', 'Verify email')
          : t('portal.resetPassword.title', 'Reset Password')}</h1>
        <p className="mt-1.5 text-sm text-muted-foreground">{emailChangeConfirmOnly
          ? t('portal.verify.emailChange.description', 'Confirm your updated email address to sign in to the portal.')
          : t('portal.resetPassword.description', 'Enter your new password below.')}</p>
      </div>

      {beforeForm}

      <form onSubmit={handleSubmit} className="flex flex-col gap-4">
        {error ? (
          <Alert status="error">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}

        {emailChangeConfirmOnly ? null : (
          <>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="reset-password" className="text-overline font-semibold uppercase tracking-wider text-muted-foreground/70">{t('portal.resetPassword.password', 'New Password')}</Label>
              <PasswordInput id="reset-password" autoComplete="new-password" required placeholder={t('portal.resetPassword.password.placeholder', '••••••••')} value={password} onChange={(e) => setPassword(e.target.value)} disabled={submitting || !token} className="rounded-lg" />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="confirm-password" className="text-overline font-semibold uppercase tracking-wider text-muted-foreground/70">{t('portal.resetPassword.confirmPassword', 'Confirm New Password')}</Label>
              <PasswordInput id="confirm-password" autoComplete="new-password" required placeholder={t('portal.resetPassword.confirmPassword.placeholder', '••••••••')} value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} disabled={submitting || !token} className="rounded-lg" />
            </div>
          </>
        )}

        <Button type="submit" disabled={submitting || !token} className="mt-1 w-full rounded-lg">
          {emailChangeConfirmOnly
            ? submitting
              ? t('portal.verify.emailChange.submitting', 'Verifying...')
              : t('portal.verify.emailChange.submit', 'Verify email address')
            : verify
              ? t('portal.verify.submit', 'Verify email and set password')
              : submitting ? t('portal.resetPassword.submitting', 'Resetting password...') : t('portal.resetPassword.submit', 'Reset Password')}
        </Button>

        <p className="text-center text-sm text-muted-foreground">
          {verify ? null : t('portal.resetPassword.backToLogin', 'Remember your password?')}{' '}
          <Link href={`/${orgSlug}/portal/login`} className="font-medium text-foreground underline underline-offset-4 hover:opacity-80">
            {t('portal.resetPassword.loginLink', 'Sign in')}
          </Link>
        </p>
      </form>

      {afterForm}
    </div>
  )
}
