"use client"

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useLocale, useLocaleLocked, useSupportedLocales } from '@open-mercato/shared/lib/i18n/context'
import { resolveSupportedLocale } from '@open-mercato/shared/lib/i18n/locale'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { EmbeddedForm, type EmbeddedFormSource } from './EmbeddedForm'
import { resolveRunnerLocale, type PublicFormContext } from './state/runtime-client'

/**
 * Shared bootstrap for the two public runner entry points (`/f/:slug` open
 * links and `/i/:token` personal invitations). It delegates the entire
 * resolve-context → start → mount flow to the shared `<EmbeddedForm>` primitive
 * and supplies only the minimal centered page chrome. No portal auth.
 *
 * As the page owner it also names the browser tab after the form and, for a
 * personal invitation, switches the app language to the invitation's locale
 * when the visitor has not chosen one yet (the same `locale` cookie the
 * language switchers write), so the runner chrome matches the invitation.
 */
export type PublicFormRunnerPageProps =
  | { mode: 'open'; slug: string }
  | { mode: 'personal'; token: string }

export function PublicFormRunnerPage(props: PublicFormRunnerPageProps) {
  const source: EmbeddedFormSource =
    props.mode === 'open'
      ? { kind: 'distribution', slug: props.slug }
      : { kind: 'invitation', token: props.token }
  const [formName, setFormName] = React.useState<string | null>(null)
  const adoptInvitationLocale = useAdoptInvitationLocale()
  useFormDocumentTitle(formName)

  const isInvitation = props.mode === 'personal'
  const handleContextResolved = React.useCallback(
    (context: PublicFormContext) => {
      setFormName(context.form.name?.trim() || null)
      if (!isInvitation) return
      const supportedInvitationLocale = resolveRunnerLocale(
        context.invitation?.locale,
        context.form.supportedLocales,
      )
      if (supportedInvitationLocale) adoptInvitationLocale(supportedInvitationLocale)
    },
    [adoptInvitationLocale, isInvitation],
  )

  return (
    <PublicLayout>
      <EmbeddedForm source={source} onContextResolved={handleContextResolved} />
    </PublicLayout>
  )
}

function PublicLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="min-h-screen bg-background px-4 py-10 sm:px-6 lg:px-8">
      <div className="mx-auto w-full max-w-2xl">{children}</div>
    </main>
  )
}

function hasStoredLocalePreference(): boolean {
  if (typeof document === 'undefined') return false
  return document.cookie.split(';').some((part) => {
    const trimmed = part.trim()
    if (!trimmed.startsWith('locale=')) return false
    return trimmed.slice('locale='.length).trim().length > 0
  })
}

function useAdoptInvitationLocale() {
  const router = useRouter()
  const locale = useLocale()
  const localeLocked = useLocaleLocked()
  const supportedLocales = useSupportedLocales()
  return React.useCallback(
    (invitationLocale: string | null | undefined) => {
      if (localeLocked || hasStoredLocalePreference()) return
      const target = resolveSupportedLocale(invitationLocale, supportedLocales)
      if (!target || target === locale) return
      // eslint-disable-next-line om-ds/require-loading-state -- EmbeddedForm owns loading presentation; this call only persists the invitation locale preference.
      apiCall('/api/auth/locale', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ locale: target }),
      })
        .then((response) => {
          if (response.ok) router.refresh()
        })
        .catch((error) => {
          getTelemetryRuntime()?.reportError(error, {
            module: 'forms',
            code: 'forms.runner_locale_adopt_failed',
          })
        })
    },
    [locale, localeLocked, router, supportedLocales],
  )
}

function useFormDocumentTitle(formName: string | null) {
  const locale = useLocale()
  React.useEffect(() => {
    if (formName) document.title = formName
  }, [formName, locale])
}
