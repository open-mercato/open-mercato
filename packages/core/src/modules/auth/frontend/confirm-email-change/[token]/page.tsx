"use client"

import * as React from 'react'
import Link from 'next/link'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@open-mercato/ui/primitives/card'
import { Button } from '@open-mercato/ui/primitives/button'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useT } from '@open-mercato/shared/lib/i18n/context'

type PageState = 'checking' | 'ready' | 'invalid' | 'confirmed'

type ConfirmResponse = {
  ok?: boolean
  email?: string
  redirect?: string
  error?: string
}

export default function ConfirmEmailChangePage({ params }: { params: { token: string } }) {
  const t = useT()
  const [pageState, setPageState] = React.useState<PageState>('checking')
  const [submitting, setSubmitting] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [confirmedEmail, setConfirmedEmail] = React.useState<string | null>(null)
  const [loginRedirect, setLoginRedirect] = React.useState('/login')

  React.useEffect(() => {
    let cancelled = false
    async function checkToken() {
      // Fail open on transient network failures so a user with a valid link is not
      // stranded; the explicit POST confirm endpoint remains authoritative.
      try {
        const { ok, result } = await apiCall<{ ok?: boolean; valid?: boolean }>(
          '/api/auth/profile/email-change/validate',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ token: params.token }),
          },
        )
        if (cancelled) return
        setPageState(ok && result?.valid === false ? 'invalid' : 'ready')
      } catch {
        if (cancelled) return
        setPageState('ready')
      }
    }
    void checkToken()
    return () => { cancelled = true }
  }, [params.token])

  async function handleConfirm(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting) return
    setError(null)
    setSubmitting(true)
    try {
      const { ok, result } = await apiCall<ConfirmResponse>(
        '/api/auth/profile/email-change/confirm',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: params.token }),
        },
      )
      if (!ok || result?.ok === false) {
        setError(
          result?.error
          || t('auth.confirmEmailChange.errors.failed', 'Unable to confirm email change.'),
        )
        return
      }
      setConfirmedEmail(typeof result?.email === 'string' ? result.email : null)
      setLoginRedirect(typeof result?.redirect === 'string' && result.redirect.startsWith('/') ? result.redirect : '/login')
      setPageState('confirmed')
    } finally {
      setSubmitting(false)
    }
  }

  if (pageState === 'checking') {
    return (
      <div className="min-h-svh flex items-center justify-center p-4">
        <Card className="w-full max-w-md">
          <CardHeader>
            <CardTitle>{t('auth.confirmEmailChange.title', 'Confirm email change')}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="flex items-center gap-2 text-sm text-muted-foreground" data-auth-email-confirm-state="checking">
              <Spinner size="sm" />
              <span>{t('auth.confirmEmailChange.checking', 'Checking your confirmation link...')}</span>
            </div>
          </CardContent>
        </Card>
      </div>
    )
  }

  if (pageState === 'invalid') {
    return (
      <div className="min-h-svh flex items-center justify-center p-4">
        <Card className="w-full max-w-md">
          <CardHeader>
            <CardTitle>{t('auth.confirmEmailChange.invalidTitle', 'This confirmation link is no longer valid')}</CardTitle>
            <CardDescription>
              {t(
                'auth.confirmEmailChange.invalidSubtitle',
                'It has already been used, superseded, or expired. Sign in and request a new email change from your profile settings.',
              )}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="grid gap-3" data-auth-email-confirm-state="invalid">
              <Button asChild className="w-full">
                <Link href="/login">{t('auth.confirmEmailChange.goToLogin', 'Go to sign in')}</Link>
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    )
  }

  if (pageState === 'confirmed') {
    return (
      <div className="min-h-svh flex items-center justify-center p-4">
        <Card className="w-full max-w-md">
          <CardHeader>
            <CardTitle>{t('auth.confirmEmailChange.confirmedTitle', 'Email address updated')}</CardTitle>
            <CardDescription>
              {confirmedEmail
                ? t(
                    'auth.confirmEmailChange.confirmedSubtitleWithEmail',
                    'Your sign-in email is now {email}. Existing sessions have been signed out for security.',
                    { email: confirmedEmail },
                  )
                : t(
                    'auth.confirmEmailChange.confirmedSubtitle',
                    'Your sign-in email has been updated and existing sessions have been signed out for security.',
                  )}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="grid gap-3" data-auth-email-confirm-state="confirmed">
              <Alert status="success" style="lighter" size="default">
                <AlertTitle>{t('auth.confirmEmailChange.confirmedAlertTitle', 'Sign in with your new email')}</AlertTitle>
                <AlertDescription>
                  {t('auth.confirmEmailChange.confirmedAlertBody', 'Use your new email address and existing password to sign in again.')}
                </AlertDescription>
              </Alert>
              <Button asChild className="w-full">
                <Link href={loginRedirect}>{t('auth.confirmEmailChange.goToLogin', 'Go to sign in')}</Link>
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    )
  }

  return (
    <div className="min-h-svh flex items-center justify-center p-4">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>{t('auth.confirmEmailChange.title', 'Confirm email change')}</CardTitle>
          <CardDescription>
            {t(
              'auth.confirmEmailChange.subtitle',
              'Click the button below to finish updating your sign-in email address. All active sessions will be signed out once confirmed.',
            )}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form className="grid gap-3" onSubmit={handleConfirm} data-auth-email-confirm-state="ready">
            {error ? (
              <Alert status="error" style="lighter" size="sm">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}
            <Button type="submit" className="w-full" disabled={submitting}>
              {submitting
                ? t('auth.confirmEmailChange.submitting', 'Confirming...')
                : t('auth.confirmEmailChange.submit', 'Confirm new email address')}
            </Button>
            <div className="text-center">
              <Link href="/login" className="text-xs text-muted-foreground underline">
                {t('auth.reset.backToLogin', 'Back to login')}
              </Link>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  )
}
