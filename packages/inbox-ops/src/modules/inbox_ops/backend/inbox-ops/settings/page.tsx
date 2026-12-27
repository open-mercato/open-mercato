"use client"

import * as React from 'react'
import Link from 'next/link'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { ArrowLeft, Copy, CheckCircle } from 'lucide-react'

const LANGUAGE_KEYS = ['en', 'de', 'es', 'pl'] as const

export default function InboxSettingsPage() {
  const t = useT()
  const { runMutation } = useGuardedMutation<Record<string, unknown>>({
    contextId: 'inbox-ops-settings',
  })

  const languageOptions = LANGUAGE_KEYS.map((key) => ({
    value: key,
    label: t(`inbox_ops.settings.language_${key}` as never, key),
  }))
  const [settings, setSettings] = React.useState<{ inboxAddress?: string; isActive?: boolean; workingLanguage?: string; updatedAt?: string | null } | null>(null)
  const [isLoading, setIsLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [copied, setCopied] = React.useState(false)
  const [isSavingLanguage, setIsSavingLanguage] = React.useState(false)

  React.useEffect(() => {
    let cancelled = false
    async function load() {
      setIsLoading(true)
      setError(null)
      try {
        const result = await apiCall<{ settings: { inboxAddress?: string; isActive?: boolean; workingLanguage?: string; updatedAt?: string | null } | null }>('/api/inbox_ops/settings')
        if (!cancelled) {
          if (result?.ok) {
            setSettings(result.result?.settings ?? null)
          } else {
            setError(t('inbox_ops.settings.load_failed', 'Failed to load settings'))
          }
        }
      } catch {
        if (!cancelled) setError(t('inbox_ops.settings.load_failed', 'Failed to load settings'))
      } finally {
        if (!cancelled) setIsLoading(false)
      }
    }
    load()
    return () => { cancelled = true }
  }, [t])

  const handleCopy = React.useCallback(async () => {
    if (!settings?.inboxAddress) return
    try {
      await navigator.clipboard.writeText(settings.inboxAddress)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      flash(t('inbox_ops.settings.copy_failed', 'Could not copy the inbox address'), 'error')
    }
  }, [settings, t])

  const handleLanguageChange = React.useCallback(async (workingLanguage: string) => {
    setIsSavingLanguage(true)
    try {
      const result = await runMutation({
        operation: () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader(settings?.updatedAt ?? null),
          () => apiCall<{ ok: boolean; settings: { workingLanguage: string; updatedAt?: string | null } }>('/api/inbox_ops/settings', {
            method: 'PATCH',
            body: JSON.stringify({ workingLanguage }),
          }),
        ),
        context: {},
      })
      if (result?.ok && result.result?.ok) {
        setSettings((prev) => prev ? { ...prev, workingLanguage: result.result!.settings.workingLanguage, updatedAt: result.result!.settings.updatedAt ?? prev.updatedAt } : prev)
        flash(t('inbox_ops.settings.language_saved', 'Working language updated'), 'success')
      } else if (!surfaceRecordConflict({ status: result?.status, body: result?.result }, t)) {
        flash(t('inbox_ops.settings.language_save_failed', 'Failed to update working language'), 'error')
      }
    } catch {
      flash(t('inbox_ops.settings.language_save_failed', 'Failed to update working language'), 'error')
    } finally {
      setIsSavingLanguage(false)
    }
  }, [t, runMutation, settings?.updatedAt])

  return (
    <Page>
      <div className="flex items-center gap-3 px-3 py-3 md:px-6 md:py-4">
        <Link href="/backend/inbox-ops">
          <Button type="button" variant="ghost" size="sm"><ArrowLeft className="h-4 w-4" /></Button>
        </Link>
        <h1 className="text-lg font-semibold">{t('inbox_ops.settings.title', 'Inbox Settings')}</h1>
      </div>

      <PageBody>
        <div className="max-w-lg">
          {isLoading ? (
            <LoadingMessage label={t('inbox_ops.settings.loading', 'Loading settings...')} />
          ) : error ? (
            <ErrorMessage label={error} />
          ) : settings ? (
            <div className="space-y-6">
              <div>
                <label className="text-sm font-medium text-foreground">
                  {t('inbox_ops.settings.forwarding_address', 'Forwarding Address')}
                </label>
                <p className="text-xs text-muted-foreground mt-1">
                  {t('inbox_ops.settings.forwarding_hint', 'Forward email threads to this address to create proposals')}
                </p>
                <div className="mt-2 flex items-center gap-2">
                  <div className="flex-1 bg-muted rounded-lg px-4 py-3">
                    <code className="text-sm font-mono">{settings.inboxAddress}</code>
                  </div>
                  <Button type="button" variant="outline" size="sm" className="h-11 md:h-9" onClick={handleCopy}>
                    {copied ? <CheckCircle className="h-4 w-4 text-status-success-text" /> : <Copy className="h-4 w-4" />}
                    <span className="ml-1">{copied ? t('inbox_ops.settings.copied', 'Copied') : t('inbox_ops.settings.copy', 'Copy')}</span>
                  </Button>
                </div>
              </div>

              <div>
                <label className="text-sm font-medium text-foreground">{t('inbox_ops.settings.status', 'Status')}</label>
                <div className="mt-1">
                  <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${
                    settings.isActive ? 'bg-status-success-bg text-status-success-text' : 'bg-status-error-bg text-status-error-text'
                  }`}>
                    {settings.isActive ? t('inbox_ops.settings.active', 'Active') : t('inbox_ops.settings.inactive', 'Inactive')}
                  </span>
                </div>
              </div>

              <div>
                <label htmlFor="working-language" className="text-sm font-medium text-foreground">
                  {t('inbox_ops.settings.working_language', 'Working Language')}
                </label>
                <p className="text-xs text-muted-foreground mt-1">
                  {t('inbox_ops.settings.working_language_hint', 'AI summaries and action descriptions will be generated in this language')}
                </p>
                <Select
                  value={settings.workingLanguage || 'en'}
                  onValueChange={(value) => handleLanguageChange(value)}
                  disabled={isSavingLanguage}
                >
                  <SelectTrigger id="working-language" className="mt-2 sm:w-[200px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {languageOptions.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">{t('inbox_ops.settings.not_found', 'No inbox settings found. Settings are created when a new tenant is provisioned.')}</p>
          )}
        </div>
      </PageBody>
    </Page>
  )
}
