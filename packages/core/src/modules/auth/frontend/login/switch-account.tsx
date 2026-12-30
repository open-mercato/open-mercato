"use client"
import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@open-mercato/ui/primitives/card'
import { Button } from '@open-mercato/ui/primitives/button'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { withBasePath } from '@open-mercato/shared/lib/url/basePath'

const EXCHANGE_PATH = '/api/auth/login-tokens/exchange'
const TOKEN_PATTERN = /^[a-f0-9]{64}$/

type SwitchRequest = {
  token: string
  redirect: string | null
  confirm: boolean
}

type PageState = { kind: 'reading' } | { kind: 'invalid' } | { kind: 'ready'; request: SwitchRequest }

function readSwitchRequest(hash: string): SwitchRequest | null {
  const params = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash)
  const token = params.get('token')
  if (!token || !TOKEN_PATTERN.test(token)) return null
  const redirect = params.get('redirect')
  return {
    token,
    redirect: redirect && redirect.startsWith('/') && !redirect.startsWith('//') ? redirect : null,
    confirm: params.get('confirm') === '1',
  }
}

export default function LoginTokenSwitchAccountPage() {
  const t = useT()
  const formRef = useRef<HTMLFormElement>(null)
  const capturedRequestRef = useRef<SwitchRequest | null | undefined>(undefined)
  const autoSubmittedRef = useRef(false)
  const [state, setState] = useState<PageState>({ kind: 'reading' })
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (capturedRequestRef.current === undefined) {
      capturedRequestRef.current = readSwitchRequest(window.location.hash)
      window.history.replaceState(null, '', window.location.pathname + window.location.search)
    }
    const request = capturedRequestRef.current
    setState(request ? { kind: 'ready', request } : { kind: 'invalid' })
  }, [])

  useEffect(() => {
    if (state.kind !== 'ready' || state.request.confirm || autoSubmittedRef.current) return
    autoSubmittedRef.current = true
    setSubmitting(true)
    formRef.current?.submit()
  }, [state])

  if (state.kind === 'reading') {
    return (
      <div className="min-h-svh flex items-center justify-center p-4">
        <Spinner />
      </div>
    )
  }

  if (state.kind === 'invalid') {
    return (
      <div className="min-h-svh flex items-center justify-center p-4">
        <Card className="w-full max-w-sm">
          <CardHeader>
            <CardTitle>{t('auth.loginTokens.switch.invalidTitle', 'This sign-in link cannot be used')}</CardTitle>
            <CardDescription>
              {t('auth.loginTokens.switch.invalidDescription', 'The link is incomplete or has expired. Ask for a new one.')}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Link href="/login" className="text-sm underline">
              {t('auth.loginTokens.switch.goToLogin', 'Go to sign in')}
            </Link>
          </CardContent>
        </Card>
      </div>
    )
  }

  const { request } = state
  return (
    <div className="min-h-svh flex items-center justify-center p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle>
            {request.confirm
              ? t('auth.loginTokens.switch.title', 'Switch account?')
              : t('auth.loginTokens.switch.signingIn', 'Signing you in…')}
          </CardTitle>
          {request.confirm ? (
            <CardDescription>
              {t(
                'auth.loginTokens.switch.description',
                'You are already signed in with a different account. Continuing signs you out of it and signs you in as the user this link was created for. Continue only if you expected this link.',
              )}
            </CardDescription>
          ) : null}
        </CardHeader>
        <CardContent>
          <form
            ref={formRef}
            className="grid gap-3"
            method="post"
            action={withBasePath(EXCHANGE_PATH)}
            onSubmit={() => setSubmitting(true)}
            data-testid="login-token-switch-form"
          >
            <input type="hidden" name="token" value={request.token} />
            {request.redirect ? <input type="hidden" name="redirect" value={request.redirect} /> : null}
            {request.confirm ? <input type="hidden" name="confirmSwitch" value="1" /> : null}
            {request.confirm ? (
              <>
                <Button type="submit" className="w-full" disabled={submitting}>
                  {t('auth.loginTokens.switch.continue', 'Continue as the other user')}
                </Button>
                <Button asChild variant="outline" className="w-full">
                  <Link href="/backend">{t('auth.loginTokens.switch.stay', 'Stay signed in')}</Link>
                </Button>
              </>
            ) : (
              <Button type="submit" variant="outline" className="w-full" disabled={submitting}>
                {t('auth.loginTokens.switch.continueManually', 'Continue')}
              </Button>
            )}
          </form>
        </CardContent>
      </Card>
    </div>
  )
}
