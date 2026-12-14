"use client"
import { useCallback, useEffect, useMemo, useState } from 'react'
import { extensionPoints } from '@open-mercato/core/modules/auth/extension-points'
import type { ReactNode } from 'react'
import Image from 'next/image'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { Card, CardContent, CardHeader, CardDescription } from '@open-mercato/ui/primitives/card'
import { Input } from '@open-mercato/ui/primitives/input'
import { EmailInput } from '@open-mercato/ui/primitives/email-input'
import { PasswordInput } from '@open-mercato/ui/primitives/password-input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Button } from '@open-mercato/ui/primitives/button'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { translateWithFallback } from '@open-mercato/shared/lib/i18n/translate'
import { clearAllOperations } from '@open-mercato/ui/backend/operations/store'
import { notifyAuthIdentityChange } from '@open-mercato/ui/backend/AuthSessionGuard'
import { clearAllPerspectiveState } from '@open-mercato/ui/backend/perspectiveState'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { X } from 'lucide-react'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { InjectionSpot } from '@open-mercato/ui/backend/injection/InjectionSpot'
import { useRegisteredComponent } from '@open-mercato/ui/backend/injection/useRegisteredComponent'
import type { AuthOverride, LoginFormWidgetContext } from './login-injection'

const loginTenantKey = 'om_login_tenant'
const loginTenantCookieMaxAge = 60 * 60 * 24 * 14

function readTenantCookie() {
  if (typeof document === 'undefined') return null
  const entries = document.cookie.split(';')
  for (const entry of entries) {
    const [name, ...rest] = entry.trim().split('=')
    if (name === loginTenantKey) return decodeURIComponent(rest.join('='))
  }
  return null
}

function setTenantCookie(value: string) {
  if (typeof document === 'undefined') return
  document.cookie = `${loginTenantKey}=${encodeURIComponent(value)}; path=/; max-age=${loginTenantCookieMaxAge}; samesite=lax`
}

function clearTenantCookie() {
  if (typeof document === 'undefined') return
  document.cookie = `${loginTenantKey}=; path=/; max-age=0; samesite=lax`
}

function extractErrorMessage(payload: unknown): string | null {
  if (!payload) return null
  if (typeof payload === 'string') return payload
  if (Array.isArray(payload)) {
    for (const entry of payload) {
      const resolved = extractErrorMessage(entry)
      if (resolved) return resolved
    }
    return null
  }
  if (typeof payload === 'object') {
    const record = payload as Record<string, unknown>
    const candidates: unknown[] = [
      record.error,
      record.message,
      record.detail,
      record.details,
      record.description,
    ]
    for (const candidate of candidates) {
      const resolved = extractErrorMessage(candidate)
      if (resolved) return resolved
    }
  }
  return null
}

function looksLikeJsonString(value: string): boolean {
  const trimmed = value.trim()
  return trimmed.startsWith('{') || trimmed.startsWith('[')
}

type LoginResponseEventDetail = Record<string, unknown> | null

type LoginFormSectionProps = {
  children: ReactNode
}

function LoginFormSectionDefault({ children }: LoginFormSectionProps) {
  return <>{children}</>
}

function emitLoginResponseEvent(detail: LoginResponseEventDetail) {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent('om:auth:login-response', { detail }))
}

export default function LoginPage() {
  const t = useT()
  const translate = useCallback(
    (key: string, fallback: string, params?: Record<string, string | number>) =>
      translateWithFallback(t, key, fallback, params),
    [t],
  )
  const router = useRouter()
  const searchParams = useSearchParams()
  const requireRole = (searchParams.get('requireRole') || searchParams.get('role') || '').trim()
  const requireFeature = (searchParams.get('requireFeature') || '').trim()
  const redirectParam = searchParams.get('redirect') || ''
  const requiredRoles = requireRole ? requireRole.split(',').map((value) => value.trim()).filter(Boolean) : []
  const requiredFeatures = requireFeature ? requireFeature.split(',').map((value) => value.trim()).filter(Boolean) : []
  const translatedRoles = requiredRoles.map((role) => translate(`auth.roles.${role}`, role))
  const translatedFeatures = requiredFeatures.map((feature) => translate(`features.${feature}`, feature))
  const [error, setError] = useState<string | null>(null)
  const [loginServiceUnavailable, setLoginServiceUnavailable] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [authOverride, setAuthOverride] = useState<AuthOverride | null>(null)
  const [authOverridePending, setAuthOverridePending] = useState(false)
  const [clientReady, setClientReady] = useState(false)
  const [activeAuthenticatedUser, setActiveAuthenticatedUser] = useState(false)
  const [email, setEmail] = useState('')
  const [tenantId, setTenantId] = useState<string | null>(null)
  const [tenantName, setTenantName] = useState<string | null>(null)
  const [tenantLoading, setTenantLoading] = useState(false)
  const [tenantInvalid, setTenantInvalid] = useState<string | null>(null)
  const showTenantInvalid = tenantId != null && tenantInvalid === tenantId
  const LoginFormSection = useRegisteredComponent<LoginFormSectionProps>(
    'section:auth.login.form',
    LoginFormSectionDefault,
  )

  useEffect(() => {
    setClientReady(true)
  }, [])

  useEffect(() => {
    let cancelled = false
    const hasAclChallenge = requiredFeatures.length > 0 || requiredRoles.length > 0
    void (async () => {
      try {
        const res = await apiCall<{ userId?: string }>('/api/auth/feature-check', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            // Probing for an already-active session: a 401 is the expected answer
            // for an anonymous visitor, never a session that just expired.
            'x-om-unauthorized-redirect': '0',
            'x-om-forbidden-redirect': '0',
          },
          body: JSON.stringify({ features: [] }),
          cache: 'no-store',
        })
        if (cancelled) return
        const activeUserId = typeof res.result?.userId === 'string' ? res.result.userId : ''
        if (!activeUserId) return
        setActiveAuthenticatedUser(true)
        // When a feature/role challenge is present in the URL, the user already
        // failed an ACL check while authenticated. Auto-redirecting back to
        // `redirect` would re-trigger the same 403 and re-bounce here,
        // producing an infinite loop (see GH #2070). Stay on the login page so
        // the access-denied banner is visible.
        if (hasAclChallenge) return
        const rawRedirect = redirectParam
        let destination = '/backend'
        if (rawRedirect) {
          try {
            const resolved = new URL(rawRedirect, window.location.origin)
            if (
              resolved.origin === window.location.origin &&
              resolved.pathname.startsWith('/') &&
              !resolved.pathname.includes('//')
            ) {
              destination = resolved.pathname + resolved.search + resolved.hash
            }
          } catch {
            // fall back to /backend
          }
        }
        router.replace(destination)
      } catch {
        // ignore — leave login form usable on network failure
      }
    })()
    return () => { cancelled = true }
  }, [router, redirectParam, requiredFeatures.length, requiredRoles.length])

  useEffect(() => {
    const tenantParam = (searchParams.get('tenant') || '').trim()
    if (tenantParam) {
      setTenantId(tenantParam)
      window.localStorage.setItem(loginTenantKey, tenantParam)
      setTenantCookie(tenantParam)
      return
    }
    const storedTenant = window.localStorage.getItem(loginTenantKey) || readTenantCookie()
    if (storedTenant) {
      setTenantId(storedTenant)
    }
  }, [searchParams])

  useEffect(() => {
    if (!tenantId) {
      setTenantName(null)
      setTenantInvalid(null)
      return
    }
    if (tenantInvalid === tenantId) {
      setTenantName(null)
      setTenantLoading(false)
      return
    }
    let active = true
    setTenantLoading(true)
    setTenantInvalid(null)
    apiCall<{ ok: boolean; tenant?: { id: string; name: string }; error?: string }>(
      `/api/directory/tenants/lookup?tenantId=${encodeURIComponent(tenantId)}`,
    )
      .then(({ result }) => {
        if (!active) return
        if (result?.ok && result.tenant) {
          setTenantName(result.tenant.name)
          return
        }
        setTenantName(null)
        setTenantInvalid(tenantId)
        setError(null)
      })
      .catch(() => {
        if (!active) return
        setTenantName(null)
        setTenantInvalid(tenantId)
        setError(null)
      })
      .finally(() => {
        if (active) setTenantLoading(false)
      })
    return () => {
      active = false
    }
  }, [tenantId, translate])

  function handleClearTenant() {
    window.localStorage.removeItem(loginTenantKey)
    clearTenantCookie()
    setTenantId(null)
    setTenantName(null)
    setTenantInvalid(null)
    const params = new URLSearchParams(searchParams)
    params.delete('tenant')
    setError(null)
    const query = params.toString()
    router.replace(query ? `/login?${query}` : '/login')
  }

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (!clientReady || authOverridePending) {
      return
    }
    setError(null)
    setLoginServiceUnavailable(false)
    if (authOverride) {
      authOverride.onSubmit()
      return
    }
    setSubmitting(true)
    try {
      const form = new FormData(e.currentTarget)
      if (requiredRoles.length) form.set('requireRole', requiredRoles.join(','))
      const redirectParam = searchParams.get('redirect')
      if (redirectParam) form.set('redirect', redirectParam)
      const res = await fetch('/api/auth/login', { method: 'POST', body: form })
      if (res.redirected) {
        clearAllOperations()
        clearAllPerspectiveState()
        notifyAuthIdentityChange()
        // NextResponse.redirect from API
        router.replace(res.url)
        return
      }
      if (!res.ok) {
        if (res.status >= 500 && res.status < 600) {
          setLoginServiceUnavailable(true)
          return
        }
        const fallback = (() => {
          if (res.status === 403) {
            return translate(
              'auth.login.errors.permissionDenied',
              'You do not have permission to access this area. Please contact your administrator.',
            )
          }
          if (res.status === 401 || res.status === 400) {
            return translate('auth.login.errors.invalidCredentials', 'Invalid email or password')
          }
          return translate('auth.login.errors.generic', 'An error occurred. Please try again.')
        })()
        const cloned = res.clone()
        let errorMessage = ''
        const contentType = res.headers.get('content-type') || ''
        if (contentType.includes('application/json')) {
          try {
            const data = await res.json()
            errorMessage = extractErrorMessage(data) || ''
          } catch {
            try {
              const text = await cloned.text()
              const trimmed = text.trim()
              if (trimmed && !looksLikeJsonString(trimmed)) {
                errorMessage = trimmed
              }
            } catch {
              errorMessage = ''
            }
          }
        } else {
          try {
            const text = await res.text()
            const trimmed = text.trim()
            if (trimmed && !looksLikeJsonString(trimmed)) {
              errorMessage = trimmed
            }
          } catch {
            errorMessage = ''
          }
        }
        setError(errorMessage || fallback)
        return
      }
      // In case API returns 200 with JSON
      const data = await res.json().catch(() => null) as LoginResponseEventDetail
      emitLoginResponseEvent(data)
      clearAllOperations()
      clearAllPerspectiveState()
      notifyAuthIdentityChange()
      if (data && typeof data.redirect === 'string' && data.redirect.length > 0) {
        router.replace(data.redirect)
      }
    } catch (err: unknown) {
      // Handle any errors thrown (e.g., network errors or thrown exceptions)
      const message = err instanceof Error ? err.message : ''
      setError(message || translate('auth.login.errors.generic', 'An error occurred. Please try again.'))
    } finally {
      setSubmitting(false)
    }
  }

  const loginFormContext = useMemo<LoginFormWidgetContext>(() => ({
    email,
    tenantId,
    searchParams,
    setAuthOverride,
    setAuthOverridePending,
    setError,
  }), [email, tenantId, searchParams])

  const formReady = clientReady && !authOverridePending

  return (
    <div className="min-h-svh flex items-center justify-center p-4">
      <Card className="w-full max-w-sm">
        <CardHeader className="flex flex-col items-center gap-4 text-center p-10">
          <Image alt={translate('auth.login.logoAlt', 'Open Mercato logo')} src="/open-mercato.svg" width={150} height={150} priority />
          <h1 className="text-2xl font-semibold">{translate('auth.login.brandName', 'Open Mercato')}</h1>
          <CardDescription>{translate('auth.login.subtitle', 'Access your workspace')}</CardDescription>
        </CardHeader>
        <CardContent>
          <LoginFormSection>
            <form className="grid gap-3" onSubmit={onSubmit} noValidate data-auth-ready={formReady ? '1' : '0'}>
              {tenantId ? (
                <input type="hidden" name="tenantId" value={tenantId} />
              ) : null}
<<<<<<< HEAD
=======
              {(sessionCheckUnavailable || loginServiceUnavailable) && (
                <Alert status="warning" className="text-center" data-testid="login-service-unavailable">
                  <AlertDescription>
                    {translate('api.errors.serviceUnavailable', 'Service temporarily unavailable. Please try again in a moment.')}
                  </AlertDescription>
                </Alert>
              )}
>>>>>>> ec1cebabc4 (fix(auth): show service unavailability on failed staff sign-in (#12416) (#12427))
              {!!translatedRoles.length && (
                <Alert status="information" className="text-center">
                  <AlertDescription>
                    {translate(
                      translatedRoles.length > 1 ? 'auth.login.requireRolesMessage' : 'auth.login.requireRoleMessage',
                      translatedRoles.length > 1
                        ? 'Access requires one of the following roles: {roles}'
                        : 'Access requires role: {roles}',
                      { roles: translatedRoles.join(', ') },
                    )}
                  </AlertDescription>
                </Alert>
              )}
              {!!translatedFeatures.length && (
                <Alert status="information" className="text-center">
                  <AlertDescription>
                    {translate('auth.login.featureDenied', "You don't have access to this feature ({feature}). Please contact your administrator.", {
                      feature: translatedFeatures.join(', '),
                    })}
                  </AlertDescription>
                </Alert>
              )}
              {activeAuthenticatedUser && (translatedRoles.length || translatedFeatures.length) ? (
                <div className="flex justify-center" data-testid="login-return-dashboard">
                  <Button asChild type="button" variant="outline" size="sm">
                    <Link href="/backend">
                      {translate('auth.accessDenied.dashboard', 'Go to Dashboard')}
                    </Link>
                  </Button>
                </div>
              ) : null}
              {showTenantInvalid ? (
                <div className="rounded-md border border-status-error-border bg-status-error-bg px-3 py-2 text-center text-xs text-status-error-text">
                  <div className="font-medium">{translate('auth.login.errors.tenantInvalid', 'Tenant not found. Clear the tenant selection and try again.')}</div>
                  <Button type="button" variant="outline" size="sm" className="mt-2 border-status-error-border text-status-error-text hover:text-status-error-text" onClick={handleClearTenant}>
                    <X className="mr-2 size-4" aria-hidden="true" />
                    {translate('auth.login.tenantClear', 'Clear')}
                  </Button>
                </div>
              ) : tenantId ? (
                <div className="rounded-md border border-status-success-border bg-status-success-bg px-3 py-2 text-center text-xs text-status-success-text">
                  <div className="font-medium">
                    {tenantLoading
                      ? translate('auth.login.tenantLoading', 'Loading tenant details...')
                      : translate('auth.login.tenantBanner', "You're logging in to {tenant}.", {
                          tenant: tenantName || tenantId,
                        })}
                  </div>
                  <Button type="button" variant="outline" size="sm" className="mt-2 border-status-success-border text-status-success-text hover:text-status-success-text" onClick={handleClearTenant}>
                    <X className="mr-2 size-4" aria-hidden="true" />
                    {translate('auth.login.tenantClear', 'Clear')}
                  </Button>
                </div>
              ) : null}
              {error && !showTenantInvalid && (
                <div className="rounded-md border border-status-error-border bg-status-error-bg px-3 py-2 text-center text-sm text-status-error-text" role="alert" aria-live="polite">
                  {error}
                </div>
              )}
              <div className="grid gap-1">
                <Label htmlFor="email">{t('auth.email')}</Label>
                <EmailInput
                  id="email"
                  name="email"
                  required
                  aria-invalid={!!error}
                  onChange={(e) => setEmail(e.target.value)}
                  onBlur={(e) => setEmail(e.target.value)}
                />
              </div>
              <InjectionSpot<LoginFormWidgetContext>
                spotId={extensionPoints.hosts.loginForm.spotId}
                context={loginFormContext}
              />
              {authOverride?.hidePassword ? null : (
                <div className="grid gap-1">
                  <Label htmlFor="password">{t('auth.password')}</Label>
                  <PasswordInput id="password" name="password" required={!authOverride} aria-invalid={!!error} autoComplete="current-password" />
                </div>
              )}
              {!authOverride?.hideRememberMe && !authOverride?.hidePassword && (
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <input type="checkbox" name="remember" className="accent-foreground" />
                  <span>{translate('auth.login.rememberMe', 'Remember me')}</span>
                </label>
              )}
              <Button type="submit" disabled={submitting || !formReady} className="h-10 mt-2">
                {submitting
                  ? translate('auth.login.loading', 'Loading...')
                  : authOverride
                    ? authOverride.providerLabel
                    : translate('auth.signIn', 'Sign in')}
              </Button>
              {!authOverride?.hideForgotPassword && (
                <div className="text-xs text-muted-foreground mt-2">
                  <Link className="underline" href="/reset">
                    {translate('auth.login.forgotPassword', 'Forgot password?')}
                  </Link>
                </div>
              )}
            </form>
          </LoginFormSection>
        </CardContent>
      </Card>
    </div>
  )
}
