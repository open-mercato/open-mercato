"use client"
import { useEffect, useState } from 'react'
import Link from 'next/link'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@open-mercato/ui/primitives/card'
import { Button } from '@open-mercato/ui/primitives/button'
import { EmailInput } from '@open-mercato/ui/primitives/email-input'
import { Label } from '@open-mercato/ui/primitives/label'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useT } from '@open-mercato/shared/lib/i18n/context'

export default function ResetPage() {
  const t = useT()
  const [sent, setSent] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [fieldError, setFieldError] = useState<string | null>(null)
  const [clientReady, setClientReady] = useState(false)

  useEffect(() => {
    setClientReady(true)
  }, [])

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setError(null)
    setFieldError(null)
    setSubmitting(true)
    try {
      const form = new FormData(e.currentTarget)
      const tenantId = new URLSearchParams(window.location.search).get('tenant')?.trim()
      if (tenantId) form.set('tenantId', tenantId)
      const { ok, result: data } = await apiCall<{ error?: string; fieldErrors?: { email?: string[] } }>(
        '/api/auth/reset',
        {
          method: 'POST',
          body: form,
          headers: { 'x-om-unauthorized-redirect': '0', 'x-om-forbidden-redirect': '0' },
        },
        { inheritScopedHeaders: false },
      )
      if (!ok) {
        if (data?.fieldErrors?.email?.length) {
          setFieldError(t('auth.reset.errors.emailInvalid', 'Please enter a valid email address.'))
          return
        }
        setError(data?.error || t('auth.reset.error', 'Something went wrong'))
        return
      }
      setSent(true)
    } catch {
      setError(t('auth.reset.errors.transport'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="min-h-svh flex items-center justify-center p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle>{t('auth.resetPassword')}</CardTitle>
          <CardDescription>{t('auth.reset.description', 'Enter your email to receive reset link')}</CardDescription>
        </CardHeader>
        <CardContent>
          {sent ? (
            <div className="grid gap-3">
              <p className="text-sm text-muted-foreground">
                {t('auth.reset.sent', 'If an account with that email exists, we sent a reset link. Please check your inbox.')}
              </p>
              <Link href="/login" className="text-sm underline">
                {t('auth.reset.backToLogin', 'Back to login')}
              </Link>
            </div>
          ) : (
            <form className="grid gap-3" method="post" onSubmit={onSubmit} noValidate data-auth-ready={clientReady ? '1' : '0'}>
              {error && <div role="alert" className="text-sm text-status-error-text">{error}</div>}
              <div className="grid gap-1">
                <Label htmlFor="email">{t('auth.email')}</Label>
                <EmailInput id="email" name="email" required aria-invalid={!!fieldError} aria-describedby={fieldError ? 'email-error' : undefined} />
                {fieldError && <p id="email-error" className="text-sm text-status-error-text">{fieldError}</p>}
              </div>
              <Button type="submit" className="mt-2 w-full" disabled={submitting || !clientReady}>
                {submitting ? '...' : t('auth.sendResetLink')}
              </Button>
              <div className="text-center">
                <Link href="/login" className="text-xs text-muted-foreground underline">
                  {t('auth.reset.backToLogin', 'Back to login')}
                </Link>
              </div>
            </form>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
