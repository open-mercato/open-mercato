"use client"
import * as React from 'react'
import { MarketingConsentWithdrawal } from './MarketingConsentWithdrawal'
import { ShieldAlert, ShieldCheck, ShieldX } from 'lucide-react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { CollapsibleSection } from '@open-mercato/ui/backend/SectionHeader'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import {
  findConsentTypeDefinition,
  type ConsentEventItem,
  type ConsentItem,
} from '@open-mercato/core/modules/auth/lib/consentTypes'

type ConsentsResponse = {
  ok?: boolean
  items?: ConsentItem[]
}

type ConsentEventsResponse = {
  ok?: boolean
  items?: ConsentEventItem[]
  total?: number
}

function formatDate(iso: string | null): string {
  if (!iso) return '-'
  try {
    return new Date(iso).toLocaleString()
  } catch {
    return iso
  }
}

type UserConsentsPanelProps = {
  userId: string
}

export function UserConsentsPanel({ userId }: UserConsentsPanelProps) {
  const t = useT()
  const tRef = React.useRef(t)
  tRef.current = t
  const [revision, setRevision] = React.useState(0)
  const [consents, setConsents] = React.useState<ConsentItem[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)

  const [historyCollapsed, setHistoryCollapsed] = React.useState(true)
  const [historyLoaded, setHistoryLoaded] = React.useState(false)
  const [historyLoading, setHistoryLoading] = React.useState(false)
  const [historyError, setHistoryError] = React.useState<string | null>(null)
  const [events, setEvents] = React.useState<ConsentEventItem[]>([])
  const [eventsTotal, setEventsTotal] = React.useState<number | undefined>(undefined)

  const formatConsentType = React.useCallback(
    (consentType: string) => {
      const def = findConsentTypeDefinition(consentType)
      if (!def) return consentType
      const fallback =
        consentType === 'marketing_email'
          ? 'Marketing Email'
          : consentType === 'terms'
            ? 'Terms of Service'
            : consentType === 'privacy'
              ? 'Privacy Policy'
              : consentType
      return t(def.labelKey, fallback)
    },
    [t],
  )

  const formatDocumentVersion = React.useCallback(
    (kind: string | null | undefined, version: number | null | undefined) => {
      if (version === null || version === undefined) return null
      const versionText =
        version === 0
          ? t('auth.users.consents.documentSample', 'Sample (v0)')
          : t('auth.users.consents.documentVersion', 'v{version}', { version })
      return kind ? `${kind} ${versionText}` : versionText
    },
    [t],
  )

  React.useEffect(() => {
    let cancelled = false
    setHistoryCollapsed(true)
    setHistoryLoaded(false)
    setEvents([])
    setEventsTotal(undefined)
    setHistoryError(null)
    async function load() {
      setLoading(true)
      setError(null)
      try {
        const { ok, result } = await apiCall<ConsentsResponse>(
          `/api/auth/users/consents?userId=${encodeURIComponent(userId)}`,
        )
        if (!cancelled) {
          if (!ok) {
            setError(tRef.current('auth.users.consents.loadError', 'Failed to load consents'))
          } else {
            setConsents(result?.items ?? [])
          }
        }
      } catch {
        if (!cancelled) setError(tRef.current('auth.users.consents.loadError', 'Failed to load consents'))
      }
      if (!cancelled) setLoading(false)
    }
    load()
    return () => {
      cancelled = true
    }
  }, [userId, revision])

  React.useEffect(() => {
    if (historyCollapsed || historyLoaded) return
    const controller = new AbortController()
    let cancelled = false
    async function loadHistory() {
      setHistoryLoading(true)
      setHistoryError(null)
      try {
        const { ok, result } = await apiCall<ConsentEventsResponse>(
          `/api/auth/users/consents/events?userId=${encodeURIComponent(userId)}&page=1&pageSize=20`,
          { signal: controller.signal },
        )
        if (!cancelled) {
          if (!ok) {
            setHistoryError(
              tRef.current('auth.users.consents.history.loadError', 'Failed to load consent history'),
            )
          } else {
            setEvents(result?.items ?? [])
            setEventsTotal(typeof result?.total === 'number' ? result.total : (result?.items?.length ?? 0))
            setHistoryLoaded(true)
          }
        }
      } catch {
        if (!cancelled && !controller.signal.aborted) {
          setHistoryError(
            tRef.current('auth.users.consents.history.loadError', 'Failed to load consent history'),
          )
        }
      }
      if (!cancelled) setHistoryLoading(false)
    }
    loadHistory()
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [historyCollapsed, historyLoaded, userId])

  if (loading) {
    return <p className="text-sm text-muted-foreground">{t('auth.users.consents.loading', 'Loading consents...')}</p>
  }

  if (error) {
    return <p className="text-sm text-status-error-text">{error}</p>
  }

  return (
    <div className="space-y-4">
      {consents.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {t('auth.users.consents.empty', 'No consent records found.')}
        </p>
      ) : (
        <div className="space-y-3">
          {consents.map((consent) => {
            const docLabel = formatDocumentVersion(consent.documentKind, consent.documentVersion)
            return (
              <div key={consent.id} className="rounded-lg border bg-background p-4 text-sm">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{formatConsentType(consent.consentType)}</span>
                    {docLabel ? (
                      <StatusBadge variant="neutral" appearance="light">
                        {docLabel}
                      </StatusBadge>
                    ) : null}
                  </div>
                  <span className="flex items-center gap-1.5">
                    {consent.isGranted ? (
                      <>
                        <ShieldCheck className="size-4 text-status-success-icon" />
                        <span className="font-medium text-status-success-text">
                          {t('auth.users.consents.granted', 'Granted')}
                        </span>
                      </>
                    ) : (
                      <>
                        <ShieldX className="size-4 text-status-error-icon" />
                        <span className="font-medium text-status-error-text">
                          {t('auth.users.consents.withdrawn', 'Withdrawn')}
                        </span>
                      </>
                    )}
                  </span>
                </div>
                {consent.consentType === 'marketing_email' && consent.isGranted && (
                  <MarketingConsentWithdrawal userId={userId} onWithdrawn={() => setRevision((value) => value + 1)} />
                )}
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs text-muted-foreground">
                  <dt>{t('auth.users.consents.field.grantedAt', 'Granted at')}</dt>
                  <dd>{formatDate(consent.grantedAt)}</dd>
                  {consent.withdrawnAt ? (
                    <>
                      <dt>{t('auth.users.consents.field.withdrawnAt', 'Withdrawn at')}</dt>
                      <dd>{formatDate(consent.withdrawnAt)}</dd>
                    </>
                  ) : null}
                  <dt>{t('auth.users.consents.field.source', 'Source')}</dt>
                  <dd>{consent.source ?? '-'}</dd>
                  <dt>{t('auth.users.consents.field.ipAddress', 'IP address')}</dt>
                  <dd className="font-mono">{consent.ipAddress ?? '-'}</dd>
                  {docLabel ? (
                    <>
                      <dt>{t('auth.users.consents.field.document', 'Document')}</dt>
                      <dd>{docLabel}</dd>
                    </>
                  ) : null}
                  <dt>{t('auth.users.consents.field.integrity', 'Integrity')}</dt>
                  <dd className="flex items-center gap-1">
                    {consent.integrityValid ? (
                      <>
                        <ShieldCheck className="size-3 text-status-success-icon" />
                        <span className="text-status-success-text">
                          {t('auth.users.consents.integrityValid', 'Valid')}
                        </span>
                      </>
                    ) : (
                      <>
                        <ShieldAlert className="size-3 text-status-warning-icon" />
                        <span className="text-status-warning-text">
                          {t('auth.users.consents.integrityInvalid', 'Tampered or missing')}
                        </span>
                      </>
                    )}
                  </dd>
                  <dt>{t('auth.users.consents.field.createdAt', 'Created')}</dt>
                  <dd>{formatDate(consent.createdAt)}</dd>
                </dl>
              </div>
            )
          })}
        </div>
      )}

      <CollapsibleSection
        title={t('auth.users.consents.history.title', 'Consent history')}
        count={eventsTotal}
        collapsed={historyCollapsed}
        onCollapsedChange={setHistoryCollapsed}
        className="rounded-lg border bg-background px-4 py-3"
      >
        {historyLoading ? (
          <p className="text-xs text-muted-foreground">
            {t('auth.users.consents.history.loading', 'Loading consent history...')}
          </p>
        ) : historyError ? (
          <p className="text-xs text-status-error-text">{historyError}</p>
        ) : events.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {t('auth.users.consents.history.empty', 'No recorded consent events.')}
          </p>
        ) : (
          <div className="space-y-2 pt-1">
            {events.map((event) => {
              const eventDoc = formatDocumentVersion(event.documentKind, event.documentVersion)
              return (
                <div
                  key={event.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 px-3 py-2 text-xs"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground">
                      {formatConsentType(event.consentType)}
                    </span>
                    <StatusBadge
                      variant={event.action === 'granted' ? 'success' : 'error'}
                      appearance="light"
                    >
                      {event.action === 'granted'
                        ? t('auth.users.consents.granted', 'Granted')
                        : t('auth.users.consents.withdrawn', 'Withdrawn')}
                    </StatusBadge>
                    {eventDoc ? (
                      <StatusBadge variant="neutral" appearance="stroke">
                        {eventDoc}
                      </StatusBadge>
                    ) : null}
                    {event.source ? (
                      <span className="text-muted-foreground">{event.source}</span>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-2 text-muted-foreground">
                    <span>{formatDate(event.occurredAt)}</span>
                    {event.integrityValid ? (
                      <ShieldCheck
                        className="size-3.5 text-status-success-icon"
                        aria-label={t('auth.users.consents.integrityValid', 'Valid')}
                      />
                    ) : (
                      <ShieldAlert
                        className="size-3.5 text-status-warning-icon"
                        aria-label={t('auth.users.consents.integrityInvalid', 'Tampered or missing')}
                      />
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </CollapsibleSection>
    </div>
  )
}
