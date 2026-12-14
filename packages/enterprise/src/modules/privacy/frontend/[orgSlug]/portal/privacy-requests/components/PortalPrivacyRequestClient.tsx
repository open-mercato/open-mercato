'use client'

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { PortalCard } from '@open-mercato/ui/portal/components/PortalCard'
import { PortalPageHeader } from '@open-mercato/ui/portal/components/PortalPageHeader'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import type { PrivacyPortalReceiptView } from '../../../../../lib/serialize'
import { formatIsoDate, privacyStateBadgeVariant, sanitizePrivacyContactUrl } from '../../../../../lib/uiHelpers'

export type PortalPrivacyRequestClientProps = {
  orgSlug: string
  organizationName: string
  privacyContactEmail: string | null
  privacyContactUrl?: string | null
  initialReceipt: PrivacyPortalReceiptView | null
  previousReceipts?: PrivacyPortalReceiptView[]
}

function createIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `portal-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

export function PortalPrivacyRequestClient({
  orgSlug,
  organizationName,
  privacyContactEmail,
  privacyContactUrl = '/privacy',
  initialReceipt,
  previousReceipts = [],
}: PortalPrivacyRequestClientProps) {
  const t = useT()
  const safeContactUrl = sanitizePrivacyContactUrl(privacyContactUrl, null)
  const [receipt, setReceipt] = React.useState<PrivacyPortalReceiptView | null>(
    initialReceipt && initialReceipt.status !== 'closed' ? initialReceipt : null,
  )
  const closedReceipts = React.useMemo(
    () =>
      initialReceipt && initialReceipt.status === 'closed'
        ? [initialReceipt, ...previousReceipts.filter((item) => item.receipt !== initialReceipt.receipt)]
        : previousReceipts,
    [initialReceipt, previousReceipts],
  )
  const [submitting, setSubmitting] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [shouldFocusReceipt, setShouldFocusReceipt] = React.useState(false)

  const idempotencyKeyRef = React.useRef<string>(createIdempotencyKey())
  const receiptRef = React.useRef<HTMLDivElement | null>(null)
  const mountedRef = React.useRef(true)

  React.useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  React.useEffect(() => {
    if (shouldFocusReceipt && receipt && receiptRef.current) {
      receiptRef.current.focus()
      setShouldFocusReceipt(false)
    }
  }, [receipt, shouldFocusReceipt])

  const handleSubmit = React.useCallback(async () => {
    setError(null)
    setSubmitting(true)
    try {
      const res = await apiCall<PrivacyPortalReceiptView & { error?: string }>('/api/privacy/portal/requests', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKeyRef.current,
        },
        body: JSON.stringify({}),
      })
      if (!mountedRef.current) return
      if (!res.ok || !res.result?.receipt) {
        setError(res.result?.error || t('privacy.errors.validation_failed', 'Unable to submit request. Please try again.'))
        return
      }
      setReceipt(res.result)
      setShouldFocusReceipt(true)
    } catch {
      if (mountedRef.current) {
        setError(t('privacy.errors.validation_failed', 'Unable to submit request. Please try again.'))
      }
    } finally {
      if (mountedRef.current) setSubmitting(false)
    }
  }, [t])

  return (
    <div className="mx-auto w-full max-w-xl space-y-4 px-2 py-2 sm:px-0" data-org-slug={orgSlug}>
      <PortalPageHeader
        title={t('privacy.portal.title', 'Request data removal')}
        description={t(
          'privacy.portal.description',
          'Ask our team to review and remove your personal data associated with this account.',
        )}
      />

      <PortalCard className="space-y-4 p-4 sm:p-6">
        <p className="text-sm leading-relaxed text-muted-foreground">
          {t(
            'privacy.portal.reviewNotice',
            'Submitting this request records a receipt for our privacy team. Your account is not deactivated or deleted immediately. If removal is completed, you may lose sign-in access and our team will respond through our privacy contact channel.',
          )}
        </p>

        <div className="rounded-md border bg-muted/40 p-3 text-sm" data-testid="portal-privacy-contact">
          <div className="font-medium">{t('privacy.portal.contactHeading', 'Privacy contact')}</div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
            <span>{organizationName}</span>
            {privacyContactEmail ? (
              <a href={`mailto:${privacyContactEmail}`} className="underline">
                {privacyContactEmail}
              </a>
            ) : null}
            {safeContactUrl ? (
              <a href={safeContactUrl} className="underline">
                {t('privacy.portal.privacyPolicyLink', 'Privacy notice')}
              </a>
            ) : null}
          </div>
        </div>

        {error ? (
          <Alert variant="destructive" data-testid="portal-privacy-error">
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
              <span>{error}</span>
              <Button type="button" size="sm" variant="outline" disabled={submitting} onClick={() => void handleSubmit()} data-testid="portal-privacy-retry">
                {t('privacy.portal.retryButton', 'Retry submission')}
              </Button>
            </AlertDescription>
          </Alert>
        ) : null}

        {receipt ? (
          <div
            ref={receiptRef}
            tabIndex={-1}
            role="status"
            aria-live="polite"
            className="rounded-lg border bg-card p-4 outline-none focus:ring-2 focus:ring-ring space-y-2"
            data-testid="portal-privacy-receipt"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold">{t('privacy.portal.receiptHeading', 'Request receipt')}</h2>
              <StatusBadge variant={privacyStateBadgeVariant(receipt.status)} dot>
                {t(`privacy.portal.status.${receipt.status}`, receipt.status)}
              </StatusBadge>
            </div>
            <dl className="grid grid-cols-1 gap-1 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-xs text-muted-foreground">{t('privacy.portal.receiptNumber', 'Receipt')}</dt>
                <dd className="font-mono font-medium" data-testid="portal-privacy-receipt-code">{receipt.receipt}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">{t('privacy.portal.receivedDate', 'Received')}</dt>
                <dd className="text-xs">{formatIsoDate(receipt.receivedAt)}</dd>
              </div>
            </dl>
          </div>
        ) : (
          <Button
            type="button"
            className="w-full sm:w-auto"
            disabled={submitting}
            onClick={() => void handleSubmit()}
            data-testid="portal-privacy-submit"
          >
            {submitting
              ? t('privacy.portal.submitting', 'Submitting request…')
              : t('privacy.portal.submitButton', 'Submit removal request')}
          </Button>
        )}

        {closedReceipts.length > 0 ? (
          <div className="border-t pt-3 space-y-2" data-testid="portal-privacy-previous-receipts">
            <h3 className="text-xs font-medium text-muted-foreground">{t('privacy.portal.previousRequestsHeading', 'Previous requests')}</h3>
            <ul className="space-y-1 text-xs">
              {closedReceipts.map((item) => (
                <li key={item.receipt} className="flex flex-wrap items-center justify-between gap-2 rounded border px-2 py-1">
                  <span className="font-mono">{item.receipt}</span>
                  <span className="text-muted-foreground">
                    {t('privacy.portal.statusLabel', 'Status')}: {t(`privacy.portal.status.${item.status}`, item.status)} · {formatIsoDate(item.receivedAt)}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </PortalCard>
    </div>
  )
}
