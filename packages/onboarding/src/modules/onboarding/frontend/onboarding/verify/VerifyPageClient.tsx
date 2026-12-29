'use client'

import Image from 'next/image'
import Link from 'next/link'
import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { translateWithFallback } from '@open-mercato/shared/lib/i18n/translate'
import { formatPasswordRequirements, getPasswordPolicy } from '@open-mercato/shared/lib/auth/passwordPolicy'
import { onboardingVerifyConfirmSchema } from '@open-mercato/onboarding/modules/onboarding/data/validators'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@open-mercato/ui/primitives/card'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { PasswordInput } from '@open-mercato/ui/primitives/password-input'

type FieldErrors = Partial<Record<
  'firstName' | 'lastName' | 'organizationName' | 'password' | 'confirmPassword',
  string
>>

type Props = {
  onboardingEnabled: boolean
  status: 'pending' | 'invalid' | 'processing'
  token?: string
  email?: string
  initialFirstName?: string
  initialLastName?: string
  initialOrganizationName?: string
}

export default function VerifyPageClient({
  onboardingEnabled,
  status,
  token = '',
  email = '',
  initialFirstName = '',
  initialLastName = '',
  initialOrganizationName = '',
}: Props) {
  const t = useT()
  const router = useRouter()
  const locale = useLocale()
  const translate = (key: string, fallback?: string, params?: Record<string, string | number>) =>
    translateWithFallback(t, key, fallback, params)

  const [clientReady, setClientReady] = useState(false)
  const [linkStatus, setLinkStatus] = useState<Props['status']>(status)
  const [firstName, setFirstName] = useState(initialFirstName)
  const [lastName, setLastName] = useState(initialLastName)
  const [organizationName, setOrganizationName] = useState(initialOrganizationName)
  const [submitting, setSubmitting] = useState(false)
  const [globalError, setGlobalError] = useState<string | null>(null)
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({})

  useEffect(() => {
    setClientReady(true)
  }, [])

  const passwordPolicy = getPasswordPolicy()
  const passwordRequirements = formatPasswordRequirements(passwordPolicy, translate, 'onboarding.password.requirements')
  const passwordDescription = passwordRequirements
    ? translate(
        'onboarding.password.requirements.help',
        'Password requirements: {requirements}',
        { requirements: passwordRequirements },
      )
    : ''

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!onboardingEnabled || linkStatus !== 'pending' || submitting) return

    setSubmitting(true)
    setGlobalError(null)
    setErrorCode(null)
    setFieldErrors({})

    const form = new FormData(event.currentTarget)
    const payload = {
      token,
      firstName: firstName.trim(),
      lastName: lastName.trim(),
      organizationName: organizationName.trim(),
      password: String(form.get('password') ?? ''),
      confirmPassword: String(form.get('confirmPassword') ?? ''),
      locale,
    }

    const parsed = onboardingVerifyConfirmSchema.safeParse(payload)
    if (!parsed.success) {
      const issueMap: FieldErrors = {}
      let invalidToken = false
      parsed.error.issues.forEach((issue) => {
        const path = issue.path[0]
        if (!path) return
        const isInvalidText = issue.code === 'custom' || issue.code === 'too_big'
        switch (path) {
          case 'token':
            invalidToken = true
            break
          case 'firstName':
            if (!issueMap.firstName) {
              issueMap.firstName = isInvalidText
                ? translate(
                    'onboarding.errors.firstNameInvalid',
                    'Enter a valid first name without links, domains, email addresses, or control characters.',
                  )
                : translate('onboarding.errors.firstNameRequired', 'First name is required.')
            }
            break
          case 'lastName':
            if (!issueMap.lastName) {
              issueMap.lastName = isInvalidText
                ? translate(
                    'onboarding.errors.lastNameInvalid',
                    'Enter a valid last name without links, domains, email addresses, or control characters.',
                  )
                : translate('onboarding.errors.lastNameRequired', 'Last name is required.')
            }
            break
          case 'organizationName':
            if (!issueMap.organizationName) {
              issueMap.organizationName = isInvalidText
                ? translate(
                    'onboarding.errors.organizationNameInvalid',
                    'Enter a valid organization name without links, domains, email addresses, or control characters.',
                  )
                : translate('onboarding.errors.organizationNameRequired', 'Organization name is required.')
            }
            break
          case 'password':
            if (!issueMap.password) {
              issueMap.password = translate(
                'onboarding.errors.passwordRequired',
                'Password must meet the requirements: {requirements}.',
                { requirements: passwordRequirements },
              )
            }
            break
          case 'confirmPassword':
            if (!issueMap.confirmPassword) {
              issueMap.confirmPassword = translate('onboarding.errors.passwordMismatch', 'Passwords must match.')
            }
            break
          default:
            break
        }
      })
      if (invalidToken && Object.keys(issueMap).length === 0) {
        setLinkStatus('invalid')
      } else {
        setFieldErrors(issueMap)
      }
      setSubmitting(false)
      return
    }

    try {
      const call = await apiCall<{
        ok?: boolean
        code?: string
        error?: string
        redirectUrl?: string
        fieldErrors?: Record<string, string>
      }>(
        '/api/onboarding/verify',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-om-unauthorized-redirect': '0',
            'x-om-forbidden-redirect': '0',
          },
          body: JSON.stringify(parsed.data),
        },
        { inheritScopedHeaders: false },
      )
      const data = call.result ?? {}
      if (!call.ok || data.ok === false) {
        if (data.code === 'invalid') {
          setLinkStatus('invalid')
          setSubmitting(false)
          return
        }
        if (data.fieldErrors && typeof data.fieldErrors === 'object') {
          const mapped: FieldErrors = {}
          for (const key of Object.keys(data.fieldErrors)) {
            const value = data.fieldErrors[key]
            if (typeof value === 'string' && value.trim()) {
              mapped[key as keyof FieldErrors] = value
            }
          }
          setFieldErrors(mapped)
        }
        const message = typeof data.error === 'string' && data.error.trim()
          ? data.error
          : translate('onboarding.verifyStatus.error', 'We could not complete verification. Please try again or contact support.')
        setGlobalError(message)
        setErrorCode(typeof data.code === 'string' ? data.code : null)
        setSubmitting(false)
        return
      }
      const nextUrl = typeof data.redirectUrl === 'string' && data.redirectUrl.startsWith('/') && !data.redirectUrl.startsWith('//')
        ? data.redirectUrl
        : '/onboarding/preparing'
      router.replace(nextUrl)
    } catch (err) {
      const message = err instanceof Error ? err.message : ''
      setGlobalError(
        message || translate('onboarding.verifyStatus.error', 'We could not complete verification. Please try again or contact support.'),
      )
      setSubmitting(false)
    }
  }

  const onboardingDisabled = !onboardingEnabled
  const disabled = onboardingDisabled || submitting
  const passwordDescribedBy = [
    passwordDescription ? 'password-requirements' : null,
    fieldErrors.password ? 'password-error' : null,
  ].filter(Boolean).join(' ') || undefined

  return (
    <div className="relative flex min-h-svh items-center justify-center bg-muted/50 px-4 pb-24">
      <Card className="relative w-full max-w-lg overflow-hidden shadow-lg">
        {onboardingDisabled ? (
          <div className="absolute inset-0 z-10 flex items-center justify-center rounded-lg bg-background/80 p-6 backdrop-blur-[2px]">
            <div
              className="max-w-sm rounded-xl border border-border/70 bg-background/95 px-5 py-4 text-center shadow-sm"
              role="alert"
              aria-live="polite"
            >
              <p className="text-base font-semibold text-foreground">
                {translate('onboarding.disabled.title', 'Self-service onboarding is currently unavailable')}
              </p>
              <p className="mt-2 text-sm text-muted-foreground">
                {translate(
                  'onboarding.disabled.description',
                  'Workspace creation is currently handled manually. Contact the Open Mercato team or your administrator to request access before continuing.',
                )}
              </p>
              <div className="mt-4 flex justify-center">
                <Button asChild variant="outline">
                  <Link href="/login">
                    {translate('onboarding.disabled.cta', 'Go to login')}
                  </Link>
                </Button>
              </div>
            </div>
          </div>
        ) : null}

        <CardHeader className="flex flex-col gap-4 p-10 text-center">
          <div className="flex flex-col items-center gap-3">
            <Image alt="Open Mercato" src="/open-mercato.svg" width={120} height={120} priority />
            <CardTitle className="text-2xl font-semibold">
              {linkStatus === 'invalid'
                ? translate('onboarding.verify.invalidTitle', 'Verification link unavailable')
                : linkStatus === 'processing'
                  ? translate('onboarding.preparing.title', 'We are preparing your workspace')
                  : translate('onboarding.verify.title', 'Finish setting up your workspace')}
            </CardTitle>
            {linkStatus === 'pending' ? (
              <CardDescription>
                {translate('onboarding.verify.subtitle', 'Confirm your details and choose a password to activate your account.')}
              </CardDescription>
            ) : null}
          </div>
        </CardHeader>

        <CardContent className={onboardingDisabled ? 'pb-10 opacity-45' : 'pb-10'}>
          {linkStatus === 'processing' ? (
            <div className="grid gap-4 text-center" data-onboarding-verify-state="processing">
              <p role="status">{translate('onboarding.verify.processing')}</p>
              <Button asChild>
                <a href={`/api/onboarding/onboarding/verify?token=${encodeURIComponent(token)}`} rel="noreferrer">
                  {translate('onboarding.verify.retry')}
                </a>
              </Button>
            </div>
          ) : linkStatus === 'invalid' ? (
            <div className="grid gap-4" data-onboarding-verify-state="invalid">
              <Alert status="error" style="lighter" showIcon={false} className="text-sm" aria-live="assertive">
                <AlertDescription>
                  {translate(
                    'onboarding.verifyStatus.invalid',
                    'The verification link is invalid or expired. Submit the onboarding form again to receive a new link.',
                  )}
                </AlertDescription>
              </Alert>
              <div className="flex flex-col gap-3 sm:flex-row sm:justify-center">
                <Button asChild>
                  <Link href="/onboarding">
                    {translate('onboarding.verify.backToOnboarding', 'Start onboarding again')}
                  </Link>
                </Button>
                <Button asChild variant="outline">
                  <Link href="/login">
                    {translate('onboarding.verify.goToLogin', 'Go to login')}
                  </Link>
                </Button>
              </div>
            </div>
          ) : (
            <>
              {globalError ? (
                <Alert status="error" style="lighter" showIcon={false} className="mb-4 text-sm" aria-live="assertive">
                  <AlertDescription>
                    <p>{globalError}</p>
                    {errorCode === 'already_exists' ? (
                      <p className="mt-2">
                        <Link href="/login" className="font-medium underline">
                          {translate('onboarding.verify.goToLogin', 'Go to login')}
                        </Link>
                      </p>
                    ) : null}
                  </AlertDescription>
                </Alert>
              ) : null}

              <form
                className="grid gap-4"
                onSubmit={onSubmit}
                noValidate
                data-verify-ready={clientReady ? '1' : '0'}
              >
                <div className="grid gap-1">
                  <Label htmlFor="verifiedEmail">{translate('onboarding.verify.emailLabel', 'Verified email')}</Label>
                  <Input
                    id="verifiedEmail"
                    name="email"
                    type="email"
                    value={email}
                    readOnly
                    disabled
                    aria-readonly="true"
                  />
                </div>
                <div className="grid gap-1 sm:grid-cols-2 sm:gap-4">
                  <div className="grid gap-1">
                    <Label htmlFor="firstName">{translate('onboarding.form.firstName', 'First name')}</Label>
                    <Input
                      id="firstName"
                      name="firstName"
                      type="text"
                      required
                      disabled={disabled}
                      value={firstName}
                      onChange={(event) => setFirstName(event.target.value)}
                      autoComplete="given-name"
                      aria-invalid={Boolean(fieldErrors.firstName)}
                      aria-describedby={fieldErrors.firstName ? 'firstName-error' : undefined}
                    />
                    {fieldErrors.firstName ? (
                      <p id="firstName-error" className="text-xs text-status-error-text">{fieldErrors.firstName}</p>
                    ) : null}
                  </div>
                  <div className="grid gap-1">
                    <Label htmlFor="lastName">{translate('onboarding.form.lastName', 'Last name')}</Label>
                    <Input
                      id="lastName"
                      name="lastName"
                      type="text"
                      required
                      disabled={disabled}
                      value={lastName}
                      onChange={(event) => setLastName(event.target.value)}
                      autoComplete="family-name"
                      aria-invalid={Boolean(fieldErrors.lastName)}
                      aria-describedby={fieldErrors.lastName ? 'lastName-error' : undefined}
                    />
                    {fieldErrors.lastName ? (
                      <p id="lastName-error" className="text-xs text-status-error-text">{fieldErrors.lastName}</p>
                    ) : null}
                  </div>
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="organizationName">{translate('onboarding.form.organizationName', 'Organization name')}</Label>
                  <Input
                    id="organizationName"
                    name="organizationName"
                    type="text"
                    required
                    disabled={disabled}
                    value={organizationName}
                    onChange={(event) => setOrganizationName(event.target.value)}
                    autoComplete="organization"
                    aria-invalid={Boolean(fieldErrors.organizationName)}
                    aria-describedby={fieldErrors.organizationName ? 'organizationName-error' : undefined}
                  />
                  {fieldErrors.organizationName ? (
                    <p id="organizationName-error" className="text-xs text-status-error-text">{fieldErrors.organizationName}</p>
                  ) : null}
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="password">{translate('onboarding.form.password', 'Password')}</Label>
                  <PasswordInput
                    id="password"
                    name="password"
                    required
                    disabled={disabled}
                    autoComplete="new-password"
                    minLength={passwordPolicy.minLength}
                    aria-invalid={Boolean(fieldErrors.password)}
                    aria-describedby={passwordDescribedBy}
                  />
                  {passwordDescription ? (
                    <p id="password-requirements" className="text-xs text-muted-foreground">{passwordDescription}</p>
                  ) : null}
                  {fieldErrors.password ? (
                    <p id="password-error" className="text-xs text-status-error-text">{fieldErrors.password}</p>
                  ) : null}
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="confirmPassword">{translate('onboarding.form.confirmPassword', 'Confirm password')}</Label>
                  <PasswordInput
                    id="confirmPassword"
                    name="confirmPassword"
                    required
                    disabled={disabled}
                    autoComplete="new-password"
                    aria-invalid={Boolean(fieldErrors.confirmPassword)}
                    aria-describedby={fieldErrors.confirmPassword ? 'confirmPassword-error' : undefined}
                  />
                  {fieldErrors.confirmPassword ? (
                    <p id="confirmPassword-error" className="text-xs text-status-error-text">{fieldErrors.confirmPassword}</p>
                  ) : null}
                </div>
                <Button
                  type="submit"
                  disabled={disabled}
                  className="mt-2 h-11 bg-foreground text-background transition hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {submitting
                    ? translate('onboarding.verify.loading', 'Activating workspace...')
                    : translate('onboarding.verify.submit', 'Activate workspace')}
                </Button>
              </form>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
