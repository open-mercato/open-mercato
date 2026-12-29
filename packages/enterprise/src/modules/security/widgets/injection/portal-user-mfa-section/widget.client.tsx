'use client'

import * as React from 'react'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDateTime, type DisplaySettings } from '@open-mercato/ui/primitives/date-format'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'
import { apiCall, apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { normalizeCrudServerError } from '@open-mercato/ui/backend/utils/serverErrors'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { Label } from '@open-mercato/ui/primitives/label'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import MfaComplianceBadge from '../../../components/MfaComplianceBadge'
import { SudoProvider } from '../../../components/SudoProvider'
import { useSudoChallenge } from '../../../components/hooks/useSudoChallenge'
import { PORTAL_PASSKEY_PROVIDER, PORTAL_TOTP_PROVIDER } from '../../../components/portal/portalMfaClient'

const PORTAL_MFA_RESET_SUDO_TARGET = 'security.admin.portal_mfa.reset'
const REASON_MAX_LENGTH = 500

type PortalUserMfaMethod = {
  type: string
  label: string | null
  lastUsedAt: string | null
}

type PortalUserMfaStatus = {
  enrolled: boolean
  methods: PortalUserMfaMethod[]
  recoveryCodesRemaining: number
  enforced: boolean
  compliant: boolean
  deadline?: string | null
}

function readCustomerUserId(context: unknown): string {
  if (!context || typeof context !== 'object') return ''
  const value = (context as Record<string, unknown>).customerUserId
  return typeof value === 'string' ? value : ''
}

function statusPath(customerUserId: string): string {
  return `/api/security/portal/users/${encodeURIComponent(customerUserId)}/mfa/status`
}

function resetPath(customerUserId: string): string {
  return `/api/security/portal/users/${encodeURIComponent(customerUserId)}/mfa/reset`
}

function formatLastUsed(
  value: string | null,
  fallback: string,
  locale: string,
  settings: DisplaySettings,
): string {
  return formatDisplayDateTime(value, locale, settings) ?? fallback
}

type ResetDialogProps = {
  open: boolean
  submitting: boolean
  onSubmit: (reason: string) => Promise<void>
  onClose: () => void
}

function PortalMfaResetDialog({ open, submitting, onSubmit, onClose }: ResetDialogProps) {
  const t = useT()
  const [reason, setReason] = React.useState('')
  const [touched, setTouched] = React.useState(false)

  React.useEffect(() => {
    if (!open) return
    setReason('')
    setTouched(false)
  }, [open])

  const trimmed = reason.trim()
  const showRequired = touched && trimmed.length === 0

  const submit = React.useCallback(() => {
    setTouched(true)
    if (!trimmed || submitting) return
    void onSubmit(trimmed)
  }, [onSubmit, submitting, trimmed])

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen && !submitting) onClose() }}>
      <DialogContent
        className="sm:max-w-md"
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault()
            submit()
          }
        }}
      >
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            submit()
          }}
        >
          <DialogHeader>
            <DialogTitle>{t('security.admin.portalMfa.reset.title', 'Reset multi-factor authentication?')}</DialogTitle>
            <DialogDescription>
              {t(
                'security.admin.portalMfa.reset.description',
                'This removes every verification method and recovery code of this customer user and signs them out of all portal sessions.',
              )}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="portal-user-mfa-reset-reason">
              {t('security.admin.portalMfa.reset.reason', 'Reason')}
            </Label>
            <Textarea
              id="portal-user-mfa-reset-reason"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              onBlur={() => setTouched(true)}
              placeholder={t('security.admin.portalMfa.reset.reasonPlaceholder', 'Enter the reason for the audit trail')}
              maxLength={REASON_MAX_LENGTH}
              rows={3}
              aria-invalid={showRequired || undefined}
              autoFocus
            />
            {showRequired ? (
              <p className="text-xs text-status-error-text" role="alert">
                {t('security.admin.portalMfa.reset.reasonRequired', 'Reason is required.')}
              </p>
            ) : null}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={submitting}>
              {t('ui.actions.cancel', 'Cancel')}
            </Button>
            <Button type="submit" variant="destructive" disabled={submitting || trimmed.length === 0}>
              {t('security.admin.portalMfa.reset.confirm', 'Reset MFA')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function PortalUserMfaSection({ customerUserId }: { customerUserId: string }) {
  const t = useT()
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()
  const { requireSudo } = useSudoChallenge()
  const [status, setStatus] = React.useState<PortalUserMfaStatus | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [dialogOpen, setDialogOpen] = React.useState(false)
  const [submitting, setSubmitting] = React.useState(false)
  const { runMutation, retryLastMutation } = useGuardedMutation<Record<string, unknown>>({
    contextId: 'security-admin-portal-user-mfa',
  })

  const loadStatus = React.useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const call = await apiCall<PortalUserMfaStatus>(statusPath(customerUserId))
      if (!call.ok || !call.result) {
        setStatus(null)
        setError(t('security.admin.portalMfa.errors.load', 'Failed to load multi-factor authentication status.'))
        return
      }
      setStatus(call.result)
    } catch (loadError) {
      setStatus(null)
      setError(
        normalizeCrudServerError(loadError).message
          ?? t('security.admin.portalMfa.errors.load', 'Failed to load multi-factor authentication status.'),
      )
    } finally {
      setLoading(false)
    }
  }, [customerUserId, t])

  React.useEffect(() => {
    void loadStatus()
  }, [loadStatus])

  const methodTypeLabel = React.useCallback((type: string): string => {
    if (type === PORTAL_TOTP_PROVIDER) return t('security.admin.portalMfa.methods.totp', 'Authenticator app')
    if (type === PORTAL_PASSKEY_PROVIDER) return t('security.admin.portalMfa.methods.passkey', 'Passkey')
    return type
  }, [t])

  const handleReset = React.useCallback(async (reason: string) => {
    setSubmitting(true)
    try {
      const sudoToken = await requireSudo(PORTAL_MFA_RESET_SUDO_TARGET)
      if (!sudoToken) {
        flash(t('security.admin.sudo.flash.cancelled', 'Sudo challenge cancelled.'), 'error')
        return
      }
      await runMutation({
        operation: () => apiCallOrThrow(resetPath(customerUserId), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-sudo-token': sudoToken,
          },
          body: JSON.stringify({ reason }),
        }),
        mutationPayload: { customerUserId, reason },
        context: { retryLastMutation },
      })
      setDialogOpen(false)
      flash(t('security.admin.portalMfa.flash.reset', 'Multi-factor authentication was reset.'), 'success')
      await loadStatus()
    } catch (resetError) {
      flash(
        normalizeCrudServerError(resetError).message
          ?? t('security.admin.portalMfa.flash.resetError', 'Failed to reset multi-factor authentication.'),
        'error',
      )
    } finally {
      setSubmitting(false)
    }
  }, [customerUserId, loadStatus, requireSudo, retryLastMutation, runMutation, t])

  return (
    <div className="rounded-lg border p-4 space-y-3" data-testid="portal-user-mfa-section">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">
          {t('security.admin.portalMfa.title', 'Multi-factor authentication')}
        </h2>
        {status ? (
          <Button type="button" variant="destructive" size="sm" onClick={() => setDialogOpen(true)}>
            {t('security.admin.portalMfa.actions.reset', 'Reset MFA')}
          </Button>
        ) : null}
      </div>
      {loading && !status ? (
        <LoadingMessage label={t('security.admin.portalMfa.loading', 'Loading multi-factor authentication status...')} />
      ) : error ? (
        <ErrorMessage
          label={error}
          action={(
            <Button type="button" variant="outline" size="sm" onClick={() => void loadStatus()}>
              {t('ui.actions.retry', 'Retry')}
            </Button>
          )}
        />
      ) : status ? (
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <p className="text-xs text-muted-foreground">{t('security.admin.portalMfa.fields.status', 'Status')}</p>
              {status.enrolled || status.enforced ? (
                <MfaComplianceBadge
                  enrolled={status.enrolled}
                  compliant={status.compliant}
                  deadline={status.deadline}
                />
              ) : (
                <Badge variant="neutral">{t('security.admin.portalMfa.status.notEnrolled', 'Not enrolled')}</Badge>
              )}
            </div>
            <div className="space-y-1">
              <p className="text-xs text-muted-foreground">{t('security.admin.portalMfa.fields.enforcement', 'Enforcement')}</p>
              <p className="text-sm font-medium">
                {status.enforced
                  ? t('security.admin.portalMfa.enforcement.required', 'Required by policy')
                  : t('security.admin.portalMfa.enforcement.optional', 'Optional')}
              </p>
            </div>
            <div className="space-y-1">
              <p className="text-xs text-muted-foreground">
                {t('security.admin.portalMfa.fields.recoveryCodes', 'Recovery codes remaining')}
              </p>
              <p className="text-sm font-medium" data-testid="portal-user-mfa-recovery-codes">{status.recoveryCodesRemaining}</p>
            </div>
          </div>
          {status.methods.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {t('security.admin.portalMfa.noMethods', 'No verification methods enrolled.')}
            </p>
          ) : (
            <div className="divide-y">
              {status.methods.map((method, index) => (
                <div key={`${method.type}-${index}`} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                  <div className="space-y-0.5">
                    <p className="font-medium">{methodTypeLabel(method.type)}</p>
                    {method.label ? <p className="text-xs text-muted-foreground">{method.label}</p> : null}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {t('security.admin.portalMfa.fields.lastUsed', 'Last used')}:{' '}
                    {formatLastUsed(
                      method.lastUsedAt,
                      t('security.admin.portalMfa.lastUsedNever', 'Never'),
                      locale,
                      dateLocaleSettings,
                    )}
                  </p>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}
      <PortalMfaResetDialog
        open={dialogOpen}
        submitting={submitting}
        onSubmit={handleReset}
        onClose={() => setDialogOpen(false)}
      />
    </div>
  )
}

export default function PortalUserMfaSectionWidget({ context }: InjectionWidgetComponentProps) {
  const customerUserId = readCustomerUserId(context)
  if (!customerUserId) return null
  return (
    <SudoProvider>
      <PortalUserMfaSection customerUserId={customerUserId} />
    </SudoProvider>
  )
}
