'use client'

import { sanitizeExternalHttpUrl } from '../lib/external-url'

import * as React from 'react'
import Link from 'next/link'
import { ExternalLink, Link2, MapPin, Plus, UserPlus, Users } from 'lucide-react'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import { useModuleEnabled } from '@open-mercato/ui/backend/modules/useModuleEnabled'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall, apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Spinner } from '@open-mercato/ui/primitives/spinner'

export type ExternalEventDetailsItem = {
  key: string
  sourceId: string
  id: string
  redacted: boolean
  kind: string
  externalUrl?: string | null
}

export type ExternalEventDetailsProps = {
  item: ExternalEventDetailsItem
  onPromoted?: () => void
}

type EventAttendeeDetail = {
  email: string
  name: string | null
  status: string
  isOrganizer: boolean
  personId: string | null
  canCreatePerson: boolean
}

type EventDetailPayload =
  | { redacted: true }
  | {
      redacted: false
      id: string
      providerKey: string
      kind: string
      isPrivate: boolean
      isOwner: boolean
      canPromote: boolean
      requiresPrivateConfirmation: boolean
      title: string | null
      description: string | null
      location: string | null
      htmlLink: string | null
      attendees: EventAttendeeDetail[]
    }

type CustomerSearchHit = {
  id: string
  displayName: string
  subtitle?: string | null
}

export function ExternalEventDetails({ item, onPromoted }: ExternalEventDetailsProps) {
  const { payload, isLoading } = useBackendChrome()
  const canManagePeople = !isLoading && hasFeature(payload?.grantedFeatures, 'customers.people.manage')
  const customersEnabled = useModuleEnabled('customers') === true
  const t = useT()
  const { runMutation, retryLastMutation } = useGuardedMutation({
    contextId: 'calendar-sync-promote',
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })
  const createPerson = useGuardedMutation({
    contextId: 'calendar-sync-create-person',
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const [loading, setLoading] = React.useState(true)
  const [detail, setDetail] = React.useState<EventDetailPayload | null>(null)
  const [promoting, setPromoting] = React.useState(false)
  const [linkOpen, setLinkOpen] = React.useState(false)
  const [searchQuery, setSearchQuery] = React.useState('')
  const [searchHits, setSearchHits] = React.useState<CustomerSearchHit[]>([])
  const [searching, setSearching] = React.useState(false)

  React.useEffect(() => {
    if (item.redacted) {
      setDetail({ redacted: true })
      setLoading(false)
      return
    }
    let active = true
    setLoading(true)
    setDetail(null)
    void (async () => {
      try {
        const res = await apiCall<EventDetailPayload>(
          `/api/calendar_sync/events/${encodeURIComponent(item.id)}`,
        )
        if (active && res.ok && res.result) {
          setDetail(res.result)
        }
      } catch {
        if (active) setDetail(null)
      } finally {
        if (active) setLoading(false)
      }
    })()
    return () => {
      active = false
    }
  }, [item.id, item.redacted])

  React.useEffect(() => {
    if (!customersEnabled || !linkOpen) return
    const q = searchQuery.trim()
    if (q.length < 2) {
      setSearchHits([])
      return
    }
    const timer = setTimeout(() => {
      setSearching(true)
      void (async () => {
        try {
          const qs = new URLSearchParams({ search: q, pageSize: '10' })
          const [peopleRes, companiesRes] = await Promise.all([
            apiCall<{ items?: Array<{ id: string; displayName?: string; primaryEmail?: string }> }>(
              `/api/customers/people?${qs.toString()}`,
            ),
            apiCall<{ items?: Array<{ id: string; displayName?: string }> }>(
              `/api/customers/companies?${qs.toString()}`,
            ),
          ])
          const hits: CustomerSearchHit[] = []
          for (const p of peopleRes.result?.items ?? []) {
            hits.push({ id: p.id, displayName: p.displayName || p.primaryEmail || p.id, subtitle: p.primaryEmail })
          }
          for (const c of companiesRes.result?.items ?? []) {
            hits.push({ id: c.id, displayName: c.displayName || c.id })
          }
          setSearchHits(hits.slice(0, 15))
        } finally {
          setSearching(false)
        }
      })()
    }, 250)
    return () => clearTimeout(timer)
  }, [customersEnabled, linkOpen, searchQuery])

  const confirmPrivate = async () => {
    if (!detail || detail.redacted || !detail.canPromote) return false
    if (!detail.requiresPrivateConfirmation) return true
    return confirm({
      title: t('calendar_sync.external.privateConfirmTitle', 'Add private event to CRM?'),
      text: t(
        'calendar_sync.external.privateConfirmBody',
        'This calendar event is marked private. Adding it to CRM will make its title, notes, and attendees visible to teammates with access to the linked customer.',
      ),
      confirmText: t('calendar_sync.external.addToCrm', 'Add to CRM'),
    })
  }

  const runPromote = async (options?: { entityId?: string; confirmed?: boolean }) => {
    if (!detail || detail.redacted || !detail.canPromote) return
    const scopeVersion = getCurrentOrganizationScopeVersion()
    if (!options?.confirmed && !await confirmPrivate()) return
    if (scopeVersion !== getCurrentOrganizationScopeVersion()) return
    const confirmSharePrivate = detail.requiresPrivateConfirmation
    setPromoting(true)
    try {
      const mutationPayload = {
        ...(options?.entityId ? { entityId: options.entityId } : {}),
        ...(confirmSharePrivate ? { confirmSharePrivate: true } : {}),
      }
      await runMutation({
        isCurrent: () => scopeVersion === getCurrentOrganizationScopeVersion(),
        context: {
          formId: `calendar-sync-promote-${detail.id}`,
          resourceKind: 'calendar_sync.external_event',
          resourceId: detail.id,
          retryLastMutation,
        },
        mutationPayload,
        operation: () => apiCallOrThrow(`/api/calendar_sync/events/${encodeURIComponent(detail.id)}/promote`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(mutationPayload),
        }),
        onSuccess: () => {
          flash(t('calendar_sync.external.promoted', 'Event added to CRM'), 'success')
          onPromoted?.()
        },
      })
    } catch {
      flash(t('calendar_sync.external.promoteFailed', 'Could not add event to CRM'), 'error')
    } finally {
      setPromoting(false)
    }
  }

  const handleCreatePersonAndPromote = async (att: EventAttendeeDetail) => {
    const scopeVersion = getCurrentOrganizationScopeVersion()
    if (!canManagePeople || !att.canCreatePerson || !await confirmPrivate()) return
    if (scopeVersion !== getCurrentOrganizationScopeVersion()) return
    setPromoting(true)
    try {
      const displayName = att.name?.trim() || att.email.split('@')[0] || att.email
      const tokens = displayName.split(/\s+/).filter(Boolean)
      const firstName = tokens.length >= 2 ? tokens.slice(0, -1).join(' ') : displayName
      const lastName = tokens.length >= 2 ? tokens[tokens.length - 1] : undefined
      const mutationPayload = {
        displayName,
        firstName,
        ...(lastName ? { lastName } : {}),
        primaryEmail: att.email,
      }
      let entityId: string | undefined
      await createPerson.runMutation({
        isCurrent: () => scopeVersion === getCurrentOrganizationScopeVersion(),
        context: {
          formId: `calendar-sync-create-person-${item.id}`,
          resourceKind: 'customers.person',
          retryLastMutation: createPerson.retryLastMutation,
        },
        mutationPayload,
        operation: async () => {
          const created = await apiCallOrThrow<{ id?: string; entityId?: string }>('/api/customers/people', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(mutationPayload),
          })
          entityId = created.result?.entityId ?? created.result?.id
        },
        onSuccess: async () => {
          if (entityId) await runPromote({ entityId, confirmed: true })
        },
      })
    } catch {
      flash(t('calendar_sync.external.promoteFailed', 'Could not add event to CRM'), 'error')
    } finally {
      setPromoting(false)
    }
  }

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
        <Spinner className="size-4" />
        <span>{t('calendar_sync.events.loading', 'Loading calendar event…')}</span>
      </div>
    )
  }

  if (!detail) return <ErrorMessage label={t('calendar_sync.external.loadFailed')} />
  if (detail.redacted) {
    return (
      <p className="text-xs text-muted-foreground">
        {t('calendar_sync.external.detailsHidden', 'Event details are hidden by the calendar owner.')}
      </p>
    )
  }

  const hasMatchedPerson = detail.attendees.some((a) => Boolean(a.personId))

  const htmlLink = sanitizeExternalHttpUrl(detail.htmlLink)
  return (
    <div className="space-y-3 text-xs">
      {ConfirmDialogElement}

      {detail.location ? (
        <div className="flex items-start gap-2 text-muted-foreground">
          <MapPin className="mt-1 size-4 shrink-0" aria-hidden />
          <span className="break-words">{detail.location}</span>
        </div>
      ) : null}

      {detail.description ? (
        <p className="whitespace-pre-line break-words text-foreground/90">{detail.description}</p>
      ) : null}

      {detail.attendees.length > 0 ? (
        <div className="space-y-2">
          <div className="flex items-center gap-2 font-medium text-foreground">
            <Users className="size-4" aria-hidden />
            <span>{t('calendar_sync.external.attendees', 'Attendees')}</span>
          </div>
          <ul className="space-y-1">
            {detail.attendees.map((att) => (
              <li key={att.email} className="flex items-center justify-between gap-2">
                <div className="min-w-0 truncate">
                  {customersEnabled && att.personId ? (
                    <Link
                      href={`/backend/customers/people/${encodeURIComponent(att.personId)}`}
                      className="font-medium text-primary hover:underline"
                    >
                      {att.name || att.email}
                    </Link>
                  ) : (
                    <span className="text-foreground">
                      {att.name ? `${att.name} (${att.email})` : att.email}
                    </span>
                  )}
                </div>
                {customersEnabled && canManagePeople && detail.canPromote && att.canCreatePerson ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-6 px-2 text-xs"
                    disabled={promoting}
                    onClick={() => void handleCreatePersonAndPromote(att)}
                  >
                    <UserPlus className="size-3" aria-hidden />
                    {t('calendar_sync.external.createPerson', 'Create person')}
                  </Button>
                ) : (
                  <span className="shrink-0 text-muted-foreground">{t(`calendar_sync.external.rsvp.${att.status}`, t('calendar_sync.external.rsvp.needs_action'))}</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {customersEnabled && detail.canPromote ? (
        <div className="space-y-2 border-t border-border pt-2">
          <div className="flex flex-wrap items-center gap-2">
            {hasMatchedPerson ? (
              <Button
                type="button"
                size="sm"
                variant="default"
                disabled={promoting}
                onClick={() => void runPromote()}
              >
                <Plus className="size-4" aria-hidden />
                {promoting
                  ? t('calendar_sync.external.addingToCrm', 'Adding to CRM…')
                  : t('calendar_sync.external.addToCrm', 'Add to CRM')}
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={promoting}
              onClick={() => setLinkOpen((v) => !v)}
            >
              <Link2 className="size-4" aria-hidden />
              {t('calendar_sync.external.linkCustomer', 'Link to existing customer')}
            </Button>
          </div>

          {linkOpen ? (
            <div className="space-y-2">
              <Input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t('calendar_sync.external.searchCustomerPlaceholder', 'Search people or companies…')}
                className="h-8 text-xs"
              />
              {searching ? <Spinner className="size-4" /> : null}
              {searchHits.length > 0 ? (
                <ul className="max-h-36 overflow-y-auto rounded border border-border bg-background divide-y divide-border">
                  {searchHits.map((hit) => (
                    <li key={hit.id}>
                      <button
                        type="button"
                        className="flex w-full items-center justify-between px-2 py-2 text-left hover:bg-muted"
                        disabled={promoting}
                        onClick={() => void runPromote({ entityId: hit.id })}
                      >
                        <span className="truncate font-medium text-foreground">{hit.displayName}</span>
                        {hit.subtitle ? (
                          <span className="ml-2 truncate text-muted-foreground">{hit.subtitle}</span>
                        ) : null}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {htmlLink ? (
        <div>
          <a
            href={htmlLink}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-primary hover:underline"
          >
            <ExternalLink className="size-4" aria-hidden />
            <span>{t('calendar_sync.external.openInProvider', 'Open in external calendar')}</span>
          </a>
        </div>
      ) : null}
    </div>
  )
}
