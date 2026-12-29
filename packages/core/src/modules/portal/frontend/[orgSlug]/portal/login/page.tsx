"use client"
import { useCallback, useMemo, useState } from 'react'
import { extensionPoints } from '@open-mercato/core/modules/portal/extension-points'
import Link from 'next/link'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { EmailInput } from '@open-mercato/ui/primitives/email-input'
import { PasswordInput } from '@open-mercato/ui/primitives/password-input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Button } from '@open-mercato/ui/primitives/button'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { SearchX } from 'lucide-react'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { navigateWithPageReload, replaceWithPageReload } from '@open-mercato/core/modules/portal/lib/navigation'
import { resolveMfaRedirect } from '@open-mercato/core/modules/portal/lib/mfaRedirect'
import { usePortalContext } from '@open-mercato/ui/portal/PortalContext'
import { InjectionSpot } from '@open-mercato/ui/backend/injection/InjectionSpot'

type Props = { params: { orgSlug: string } }

export default function PortalLoginPage({ params }: Props) {
  const t = useT()
  const orgSlug = params.orgSlug
  const { tenant } = usePortalContext()

  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const handleSubmit = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault()
      setError(null)

      if (!tenant.organizationId) {
        setError(t('portal.org.invalid', 'Organization not found.'))
        return
      }

      setSubmitting(true)
      try {
        const result = await apiCall<{ ok: boolean; error?: string; mfa_required?: boolean; redirect?: string }>('/api/customer_accounts/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ email, password, organizationId: tenant.organizationId }),
        })

        if (result.ok && result.result?.ok) {
          const mfaRedirect = resolveMfaRedirect(result.result, orgSlug)
          if (mfaRedirect) {
            replaceWithPageReload(mfaRedirect)
            return
          }
          navigateWithPageReload(`/${orgSlug}/portal/dashboard`)
          return
        }

        if (result.status === 401) {
          // The login API intentionally returns a single generic 401 for unknown, inactive,
          // locked, and unverified accounts so account existence cannot be enumerated.
          // Lockout/deactivation guidance is delivered out-of-band (e.g. email), never here.
          setError(t('portal.login.error.invalidCredentials', 'Invalid email or password.'))
        } else {
          setError(result.result?.error || t('portal.login.error.generic', 'Login failed. Please try again.'))
        }
      } catch {
        setError(t('portal.login.error.generic', 'Login failed. Please try again.'))
      } finally {
        setSubmitting(false)
      }
    },
    [email, password, tenant.organizationId, orgSlug, t],
  )

  const injectionContext = useMemo(
    () => ({ orgSlug }),
    [orgSlug],
  )

  if (tenant.loading) {
    return <div className="flex items-center justify-center py-20"><Spinner /></div>
  }

  if (tenant.error || !tenant.tenantId || !tenant.organizationId) {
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

  return (
    <div className="mx-auto w-full max-w-sm">
      <div className="mb-8 text-center">
        <h1 className="text-2xl font-bold tracking-tight">{t('portal.login.title', 'Sign In')}</h1>
        <p className="mt-1.5 text-sm text-muted-foreground">{t('portal.login.description', 'Enter your credentials to access the portal.')}</p>
      </div>

      <InjectionSpot spotId={extensionPoints.hosts.loginBefore.spotId} context={injectionContext} />

      <form onSubmit={handleSubmit} className="flex flex-col gap-4">
        {error ? (
          <Alert status="error">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}

        <div className="flex flex-col gap-1.5">
          <Label htmlFor="login-email" className="text-overline font-semibold uppercase tracking-wider text-muted-foreground/70">{t('portal.login.email', 'Email')}</Label>
          <EmailInput id="login-email" required placeholder={t('portal.login.email.placeholder', 'you@example.com')} value={email} onChange={(e) => setEmail(e.target.value)} disabled={submitting} className="rounded-lg" />
        </div>

        <div className="flex flex-col gap-1.5">
          <Label htmlFor="login-password" className="text-overline font-semibold uppercase tracking-wider text-muted-foreground/70">{t('portal.login.password', 'Password')}</Label>
          <PasswordInput id="login-password" autoComplete="current-password" required placeholder={t('portal.login.password.placeholder', '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022')} value={password} onChange={(e) => setPassword(e.target.value)} disabled={submitting} className="rounded-lg" />
        </div>

        <Button type="submit" disabled={submitting} className="mt-1 w-full rounded-lg">
          {submitting ? t('portal.login.submitting', 'Signing in...') : t('portal.login.submit', 'Sign In')}
        </Button>

        <p className="text-center text-sm text-muted-foreground">
          {t('portal.login.noAccount', "Don't have an account?")}{' '}
          <Link href={`/${orgSlug}/portal/signup`} className="font-medium text-foreground underline underline-offset-4 hover:opacity-80">
            {t('portal.login.signupLink', 'Sign up')}
          </Link>
        </p>
      </form>

      <InjectionSpot spotId={extensionPoints.hosts.loginAfter.spotId} context={injectionContext} />
    </div>
  )
}
