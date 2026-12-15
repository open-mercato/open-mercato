'use client'

import * as React from 'react'
import { z } from 'zod'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { LoadingMessage } from '@open-mercato/ui/backend/detail/LoadingMessage'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import type { CompanyIdentifierPreviewInput } from '../../data/validators'

const previewSchema = z.object({
  matches: z.array(z.object({ companyEntityId: z.string().uuid(), displayName: z.string() })).max(20),
  truncated: z.boolean(),
})

type Preview = 'loading' | 'failed' | 'invalid' | 'organization' | z.infer<typeof previewSchema>

type PreviewCheck = {
  element: HTMLDivElement
  ready: boolean
  run: () => Promise<boolean>
}

export function useIdentifierPreviews(enabled = true) {
  return React.useMemo(() => {
    const checks = new Set<PreviewCheck>()
    let submission: PreviewCheck[] | undefined

    function cancelSubmission() {
      submission = undefined
    }

    function register(check: PreviewCheck) {
      checks.add(check)
      cancelSubmission()
      return () => {
        checks.delete(check)
        cancelSubmission()
      }
    }

    async function onSubmitCapture(event: React.FormEvent<HTMLElement>) {
      const form = event.target
      if (!(form instanceof HTMLFormElement) || event.defaultPrevented) return
      const pending = [...checks].filter((check) => !check.ready && check.element.closest('form') === form)
      if (!pending.length) return
      event.preventDefault()
      event.stopPropagation()
      if (submission) return
      submission = pending
      const scope = getCurrentOrganizationScopeVersion()
      const warnings = await Promise.all(pending.map((check) => check.run()))
      if (submission !== pending) return
      cancelSubmission()
      if (!form.isConnected || scope !== getCurrentOrganizationScopeVersion()) return
      const firstWarning = pending[warnings.indexOf(true)]
      if (firstWarning) {
        window.requestAnimationFrame(() => { if (checks.has(firstWarning)) firstWarning.element.focus() })
      } else {
        form.requestSubmit()
      }
    }

    return { enabled, register, cancelSubmission, onSubmitCapture }
  }, [enabled])
}

export type IdentifierPreviews = ReturnType<typeof useIdentifierPreviews>

async function fetchPreview(body: string, isDraft: boolean, signal: AbortSignal): Promise<Preview> {
  try {
    const response = await apiCall('/api/customers/company-identifiers/duplicates', {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/json', 'x-om-forbidden-redirect': '0' },
      cache: 'no-store',
      signal,
    }, { inheritScopedHeaders: false })
    if (response.ok) return previewSchema.safeParse(response.result).data ?? 'failed'
    if (response.status === 422) return 'invalid'
    return response.status === 400 && isDraft ? 'organization' : 'failed'
  } catch {
    return 'failed'
  }
}

export function CompanyIdentifierPreview({ input, previews }: {
  input: CompanyIdentifierPreviewInput
  previews?: IdentifierPreviews
}) {
  const host = React.useRef<HTMLDivElement>(null)
  const scopeVersion = useOrganizationScopeVersion()
  const [attempt, retry] = React.useReducer((previous: number) => previous + 1, 0)
  const body = JSON.stringify(input)
  const isDraft = !input.companyEntityId
  const request = React.useMemo(() => ({ body, isDraft, scopeVersion, attempt }), [body, isDraft, scopeVersion, attempt])
  const [state, setState] = React.useState<{ request: typeof request; preview: Preview }>()

  React.useLayoutEffect(() => {
    if (!host.current) return
    const controller = new AbortController()
    let active = true
    let timeout: number | undefined
    let result: Promise<boolean> | undefined
    const check: PreviewCheck = { element: host.current, ready: false, run: () => result ??= load() }
    const unregister = previews?.register(check)
    const timer = window.setTimeout(check.run, 350)

    async function load() {
      window.clearTimeout(timer)
      setState({ request, preview: 'loading' })
      timeout = window.setTimeout(() => controller.abort(), 5000)
      const preview = await fetchPreview(request.body, request.isDraft, controller.signal)
      window.clearTimeout(timeout)
      if (!active) return false
      check.ready = true
      setState({ request, preview })
      return typeof preview !== 'string' && (preview.matches.length > 0 || preview.truncated)
    }

    return () => {
      active = false
      unregister?.()
      window.clearTimeout(timer)
      window.clearTimeout(timeout)
      controller.abort()
    }
  }, [previews, request])

  const preview = state?.request === request ? state.preview : null
  const visible = typeof preview === 'string' || Boolean(preview && (preview.matches.length || preview.truncated))
  return (
    <div ref={host} hidden={!visible} tabIndex={-1}>
      <PreviewContent preview={preview} retry={retry} />
    </div>
  )
}

function PreviewContent({ preview, retry }: { preview: Preview | null; retry: () => void }) {
  const t = useT()
  if (!preview) return null
  if (preview === 'loading') {
    return <div role="status"><LoadingMessage label={t('customers.identifiers.preview.checking')} /></div>
  }
  if (typeof preview === 'string') {
    return (
      <Alert
        status={preview === 'invalid' ? 'error' : 'warning'} style="lighter" size="sm"
        action={preview === 'failed' ? (
          <Button type="button" variant="outline" size="sm" onClick={retry}>{t('customers.companies.detail.error.retry')}</Button>
        ) : undefined}
      >
        <AlertDescription>
          {t(preview === 'organization' ? 'customers.identifiers.errors.organization' : `customers.identifiers.preview.${preview}`)}
        </AlertDescription>
      </Alert>
    )
  }
  if (!preview.matches.length && !preview.truncated) return null
  return (
    <Alert status="warning" style="lighter" size="sm">
      {preview.matches.length > 0 && <AlertTitle>{t('customers.identifiers.preview.matches')}</AlertTitle>}
      <AlertDescription>
        {preview.matches.length > 0 && (
          <ul className="list-inside list-disc break-words">
            {preview.matches.map(({ companyEntityId, displayName }) => <li key={companyEntityId}>{displayName}</li>)}
          </ul>
        )}
        {preview.truncated && <p>{t('customers.identifiers.preview.truncated')}</p>}
      </AlertDescription>
    </Alert>
  )
}
