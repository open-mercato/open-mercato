'use client'

import * as React from 'react'
import { Button } from '@open-mercato/ui/primitives/button'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { KbdShortcut } from '@open-mercato/ui/primitives/kbd'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { LoadingMessage } from '@open-mercato/ui/backend/detail'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useT } from '@open-mercato/shared/lib/i18n/context'

const INBOUND_SOURCES_MUTATION_CONTEXT_ID = 'communication-channels-inbound-sources'
const DEFAULT_SOURCE = 'INBOX'

/** Configured entries the provider no longer offers as selectable (deleted, or now outbound / unreadable). */
function staleEntries(view: SourcesView): string[] {
  const selectable = new Set(view.available.filter((option) => option.selectable).map((option) => option.id))
  return (view.inboundSources ?? []).filter((entry) => !selectable.has(entry))
}
const MAX_SOURCES = 20
const SOURCE_FIELD_ERROR_KEY = /^inboundSources\.(\d+)$/

/** The server's translated message and per-entry errors (keyed by source id) from a rejected save. */
function readSaveError(body: unknown, submitted: string[] | null): { message: string | null; bySource: Record<string, string> } {
  if (!body || typeof body !== 'object') return { message: null, bySource: {} }
  const record = body as { error?: unknown; fieldErrors?: unknown }
  const message = typeof record.error === 'string' && record.error.trim().length > 0 ? record.error : null
  const bySource: Record<string, string> = {}
  if (submitted && record.fieldErrors && typeof record.fieldErrors === 'object') {
    for (const [key, value] of Object.entries(record.fieldErrors as Record<string, unknown>)) {
      const match = SOURCE_FIELD_ERROR_KEY.exec(key)
      const source = match ? submitted[Number(match[1])] : undefined
      if (source && typeof value === 'string' && value.length > 0) bySource[source] = value
    }
  }
  return { message, bySource }
}

export type InboundSourcesChannel = {
  id: string
  providerKey: string
  displayName: string
}

type SourceOption = {
  id: string
  name: string
  selectable: boolean
  unselectableReason?: 'not_inbound' | 'not_selectable' | 'unsupported'
}

type SourcesView = {
  supported: boolean
  inboundSources: string[] | null
  effectiveSources: string[]
  version: string | null
  available: SourceOption[]
  missing: string[]
  providerError: { code: string } | null
}

type MutationContext = {
  formId: string
  resourceKind: string
  resourceId: string
  retryLastMutation: () => Promise<boolean>
}

type InboundSourcesDialogProps = {
  channel: InboundSourcesChannel | null
  onClose: () => void
  onSaved: () => void
}

function isGmail(providerKey: string): boolean {
  return providerKey === 'gmail'
}

export function InboundSourcesDialog({ channel, onClose, onSaved }: InboundSourcesDialogProps): React.JSX.Element {
  const t = useT()
  const [view, setView] = React.useState<SourcesView | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [selected, setSelected] = React.useState<string[]>([])
  const [submitting, setSubmitting] = React.useState(false)
  const [formError, setFormError] = React.useState<string | null>(null)
  const [sourceErrors, setSourceErrors] = React.useState<Record<string, string>>({})
  const { runMutation, retryLastMutation } = useGuardedMutation<MutationContext>({
    contextId: INBOUND_SOURCES_MUTATION_CONTEXT_ID,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })
  const gmail = channel ? isGmail(channel.providerKey) : false

  const loadSeqRef = React.useRef(0)

  const load = React.useCallback(async (channelId: string) => {
    const seq = ++loadSeqRef.current
    setLoading(true)
    setLoadError(null)
    setFormError(null)
    setSourceErrors({})
    let response: Awaited<ReturnType<typeof apiCall<SourcesView>>> | null = null
    try {
      response = await apiCall<SourcesView>(
        `/api/communication_channels/channels/${encodeURIComponent(channelId)}/inbound-sources`,
      )
    } catch {
      response = null
    }
    if (seq !== loadSeqRef.current) return
    setLoading(false)
    if (!response || !response.ok || !response.result) {
      setView(null)
      setLoadError(t('communication_channels.profile.inboundSources.errors.load', 'Could not load the mailbox sources.'))
      return
    }
    setView(response.result)
    setSelected(response.result.effectiveSources)
  }, [t])

  const channelId = channel?.id ?? null
  React.useEffect(() => {
    if (channelId) {
      setView(null)
      setSelected([])
      setSubmitting(false)
      void load(channelId)
    } else {
      loadSeqRef.current += 1
      setLoading(false)
    }
    return () => {
      loadSeqRef.current += 1
    }
  }, [channelId, load])

  const toggle = React.useCallback((id: string, checked: boolean) => {
    setFormError(null)
    setSourceErrors({})
    setSelected((current) => (checked ? (current.includes(id) ? current : [...current, id]) : current.filter((entry) => entry !== id)))
  }, [])

  const reasonLabel = React.useCallback(
    (reason: SourceOption['unselectableReason']) => {
      if (reason === 'not_inbound') return t('communication_channels.profile.inboundSources.reasons.notInbound', 'Holds sent or discarded mail')
      if (reason === 'unsupported') return t('communication_channels.profile.inboundSources.reasons.unsupported', 'Not supported as a source')
      return t('communication_channels.profile.inboundSources.reasons.notSelectable', 'Cannot be selected')
    },
    [t],
  )

  const handleSubmit = React.useCallback(async () => {
    if (!channel || !view || submitting || loading || loadError || view.providerError) return
    if (selected.length === 0) {
      setFormError(t('communication_channels.profile.inboundSources.errors.empty', 'Select at least one source.'))
      return
    }
    if (selected.length > MAX_SOURCES) {
      setFormError(t('communication_channels.profile.inboundSources.errors.tooMany', 'Select at most {max} sources.', { max: MAX_SOURCES }))
      return
    }
    const inboundSources = selected.length === 1 && selected[0] === DEFAULT_SOURCE ? null : selected
    const mutationPayload = { inboundSources }
    setSubmitting(true)
    let response
    try {
      response = await runMutation({
        operation: () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader(view.version),
          () => apiCall<{ pushStatus?: string; issues?: Array<{ source: string }> }>(
            `/api/communication_channels/channels/${encodeURIComponent(channel.id)}/inbound-sources`,
            {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(mutationPayload),
            },
          ),
        ),
        context: {
          formId: INBOUND_SOURCES_MUTATION_CONTEXT_ID,
          resourceKind: 'communication_channels.channel',
          resourceId: channel.id,
          retryLastMutation,
        },
        mutationPayload,
      })
    } catch (err) {
      setSubmitting(false)
      if (surfaceRecordConflict(err, t, { onRefresh: () => { void load(channel.id) } })) return
      flash(t('communication_channels.profile.inboundSources.flash.error', 'Failed to save the inbound sources.'), 'error')
      return
    }
    setSubmitting(false)
    if (!response.ok) {
      if (surfaceRecordConflict({ status: response.status, body: response.result }, t, { onRefresh: () => { void load(channel.id) } })) return
      const saveError = readSaveError(response.result, inboundSources)
      setSourceErrors(saveError.bySource)
      setFormError(
        saveError.message ??
          (response.status === 422
            ? t('communication_channels.profile.inboundSources.errors.invalid', 'Some selected sources no longer exist or cannot be read. Reload the list and try again.')
            : t('communication_channels.profile.inboundSources.flash.error', 'Failed to save the inbound sources.')),
      )
      return
    }
    const result = response.result
    if (result?.pushStatus === 'deferred') {
      flash(t('communication_channels.profile.inboundSources.flash.pushFailed', 'Saved. Push delivery is being updated in the background; until then new mail from the selected sources arrives with the next sync.'), 'warning')
    } else if (result?.pushStatus === 'failed') {
      flash(t('communication_channels.profile.inboundSources.flash.pushNotUpdated', 'Saved. Push delivery could not be updated; new mail from the selected sources arrives with the regular sync.'), 'warning')
    } else if (result?.issues && result.issues.length > 0) {
      flash(t('communication_channels.profile.inboundSources.flash.partial', 'Saved. Some sources could not be read yet and start with the next sync.'), 'warning')
    } else {
      flash(t('communication_channels.profile.inboundSources.flash.success', 'Inbound sources saved.'), 'success')
    }
    onSaved()
  }, [channel, view, selected, submitting, loading, loadError, runMutation, retryLastMutation, t, load, onSaved])

  const handleKeyDown = React.useCallback(
    (event: React.KeyboardEvent) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        void handleSubmit()
      }
    },
    [handleSubmit],
  )

  const title = gmail
    ? t('communication_channels.profile.inboundSources.titleGmail', 'Inbound labels')
    : t('communication_channels.profile.inboundSources.title', 'Inbound folders')
  const missing = view && !view.providerError ? staleEntries(view) : []
  const selectableOptions = view?.available.filter((option) => option.selectable) ?? []
  const unselectableOptions = view?.available.filter((option) => !option.selectable && !missing.includes(option.id)) ?? []

  return (
    <Dialog open={channel !== null} onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent onKeyDown={handleKeyDown}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {gmail
              ? t('communication_channels.profile.inboundSources.descriptionGmail', 'This channel ingests only mail with the selected labels. Other mail stays in Gmail and never reaches the platform.')
              : t('communication_channels.profile.inboundSources.description', 'This channel ingests only mail in the selected folders. Other mail stays in the mailbox and never reaches the platform.')}
          </DialogDescription>
        </DialogHeader>

        {loading ? (
          <LoadingMessage label={t('communication_channels.profile.inboundSources.loading', 'Loading sources…')} />
        ) : loadError ? (
          <Alert status="error"><AlertDescription>{loadError}</AlertDescription></Alert>
        ) : view ? (
          <div className="space-y-4">
            {view.providerError ? (
              <Alert status="warning">
                <AlertDescription>
                  {t('communication_channels.profile.inboundSources.errors.provider', 'The mailbox could not be reached, so the list of sources is unavailable. Try again later.')}
                </AlertDescription>
              </Alert>
            ) : null}
            {missing.length > 0 ? (
              <Alert status="warning">
                <AlertDescription>
                  {t('communication_channels.profile.inboundSources.missing', 'These selected sources are no longer available in the mailbox: {sources}. Clear them and save.', { sources: missing.join(', ') })}
                </AlertDescription>
              </Alert>
            ) : null}
            <fieldset className="space-y-2" aria-label={title}>
              {selectableOptions.map((option) => {
                const inputId = `inbound-source-${encodeURIComponent(option.id)}`
                return (
                  <div key={option.id} className="flex items-center gap-2">
                    <Checkbox
                      id={inputId}
                      checked={selected.includes(option.id)}
                      onCheckedChange={(checked) => toggle(option.id, checked === true)}
                    />
                    <label htmlFor={inputId} className="text-sm">{option.name}</label>
                    {sourceErrors[option.id] ? <span className="text-xs text-status-error-text">{sourceErrors[option.id]}</span> : null}
                  </div>
                )
              })}
              {missing.map((id) => {
                const inputId = `inbound-source-missing-${encodeURIComponent(id)}`
                return (
                  <div key={id} className="flex items-center gap-2">
                    <Checkbox id={inputId} checked={selected.includes(id)} onCheckedChange={(checked) => toggle(id, checked === true)} />
                    <label htmlFor={inputId} className="text-sm text-muted-foreground">
                      {t('communication_channels.profile.inboundSources.missingEntry', '{source} (unavailable)', { source: id })}
                    </label>
                    {sourceErrors[id] ? <span className="text-xs text-status-error-text">{sourceErrors[id]}</span> : null}
                  </div>
                )
              })}
              {unselectableOptions.map((option) => {
                const inputId = `inbound-source-${encodeURIComponent(option.id)}`
                return (
                  <div key={option.id} className="flex items-center gap-2">
                    <Checkbox id={inputId} checked={false} disabled />
                    <label htmlFor={inputId} className="text-sm text-muted-foreground">
                      {option.name} — {reasonLabel(option.unselectableReason)}
                    </label>
                  </div>
                )
              })}
            </fieldset>
            <p className="text-xs text-muted-foreground">
              {t('communication_channels.profile.inboundSources.hint', 'Mail already in a newly selected source is not imported automatically; use "Import history" for it. Mail that arrives in a selected source from now on is ingested.')}
            </p>
            {formError ? <p className="text-xs text-status-error-text">{formError}</p> : null}
          </div>
        ) : null}

        <DialogFooter>
          <span className="mr-auto text-xs text-muted-foreground">
            <KbdShortcut keys={['⌘', 'Enter']} />
          </span>
          <Button type="button" variant="outline" onClick={onClose} disabled={submitting}>
            {t('communication_channels.profile.inboundSources.cancel', 'Cancel')}
          </Button>
          <Button type="button" onClick={() => void handleSubmit()} disabled={submitting || loading || !view || Boolean(loadError) || Boolean(view?.providerError)}>
            {submitting
              ? t('communication_channels.profile.inboundSources.saving', 'Saving…')
              : t('communication_channels.profile.inboundSources.save', 'Save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
