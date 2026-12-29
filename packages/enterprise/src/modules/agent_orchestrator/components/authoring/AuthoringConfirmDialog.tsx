"use client"

import * as React from 'react'
import { Button } from '@open-mercato/ui/primitives/button'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { Kbd, KbdShortcut } from '@open-mercato/ui/primitives/kbd'
import { useDialogKeyHandler } from '@open-mercato/ui/hooks/useDialogKeyHandler'
import { useT } from '@open-mercato/shared/lib/i18n/context'

export type AuthoringConfirmKind = 'publish' | 'archive' | 'discard' | 'delete'

type AuthoringConfirmDialogProps = {
  open: boolean
  kind: AuthoringConfirmKind
  agentId: string
  version?: number | null
  hasDraft?: boolean
  busy?: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: (opts: { includeDraft: boolean }) => void
}

export function AuthoringConfirmDialog({
  open,
  kind,
  agentId,
  version,
  hasDraft = false,
  busy = false,
  onOpenChange,
  onConfirm,
}: AuthoringConfirmDialogProps) {
  const t = useT()
  const [includeDraft, setIncludeDraft] = React.useState(false)

  React.useEffect(() => {
    if (open) setIncludeDraft(false)
  }, [open, kind])

  const title =
    kind === 'publish'
      ? t('agent_orchestrator.authoring.confirm.publishTitle', 'Publish version v{version}?', { version: version ?? 1 })
      : kind === 'archive'
        ? t('agent_orchestrator.authoring.confirm.archiveTitle', 'Archive {agentId}?', { agentId })
        : kind === 'delete'
          ? t('agent_orchestrator.authoring.confirm.deleteTitle', 'Delete archived agent {agentId}?', { agentId })
          : t('agent_orchestrator.authoring.confirm.discardTitle', 'Discard active draft?')

  const description =
    kind === 'publish'
      ? t(
          'agent_orchestrator.authoring.confirm.publishDescription',
          'Publishing promotes this draft to live immediately and archives any previously published version.',
        )
      : kind === 'archive'
        ? t(
            'agent_orchestrator.authoring.confirm.archiveDescription',
            'Archiving removes this agent from live execution. Any live workflows invoking {agentId} via INVOKE_AGENT will fail until a version is published again.',
            { agentId },
          )
        : kind === 'delete'
          ? t(
              'agent_orchestrator.authoring.confirm.deleteDescription',
              'This soft-deletes all archived versions of {agentId} and removes it from the agents list.',
              { agentId },
            )
          : t(
              'agent_orchestrator.authoring.confirm.discardDescription',
              'This soft-deletes the unpublished draft while keeping any published or archived versions intact.',
            )

  const confirmLabel =
    kind === 'publish'
      ? t('agent_orchestrator.authoring.actions.publish', 'Publish')
      : kind === 'archive'
        ? t('agent_orchestrator.authoring.actions.archive', 'Archive')
        : kind === 'delete'
          ? t('agent_orchestrator.authoring.actions.delete', 'Delete')
          : t('agent_orchestrator.authoring.actions.discardDraft', 'Discard draft')

  const handleConfirm = React.useCallback(() => {
    onConfirm({ includeDraft })
  }, [includeDraft, onConfirm])

  const handleClose = React.useCallback(() => {
    onOpenChange(false)
  }, [onOpenChange])

  const handleKeyDown = useDialogKeyHandler({
    onConfirm: handleConfirm,
    onCancel: busy ? undefined : handleClose,
    disabled: busy,
  })

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        onKeyDown={handleKeyDown}
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault()
        }}
        data-testid={`authoring-confirm-${kind}`}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        {kind === 'archive' && hasDraft ? (
          <label className="flex items-center gap-2 text-sm text-foreground">
            <Checkbox
              checked={includeDraft}
              disabled={busy}
              onCheckedChange={(checked) => setIncludeDraft(checked === true)}
            />
            {t('agent_orchestrator.authoring.confirm.includeDraft', 'Also archive the unpublished draft')}
          </label>
        ) : null}

        <DialogFooter className="gap-2">
          <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>
            <span>{t('agent_orchestrator.authoring.actions.cancel', 'Cancel')}</span>
            <Kbd className="ml-2">Esc</Kbd>
          </Button>
          <Button
            type="button"
            variant={kind === 'publish' ? 'default' : 'destructive'}
            disabled={busy}
            onClick={() => onConfirm({ includeDraft })}
            data-testid={`authoring-confirm-submit-${kind}`}
          >
            <span>{confirmLabel}</span>
            <KbdShortcut keys={['⌘', '↵']} className="ml-2" />
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
