"use client"

import * as React from 'react'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useBackendChrome, useBackendChromePolicy } from '@open-mercato/ui/backend/BackendChromeProvider'
import { extensionPoints } from '@open-mercato/core/modules/messages/extension-points'
import { MessageComposer } from '@open-mercato/ui/backend/messages'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { Button } from '@open-mercato/ui/primitives/button'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
// UMES extension surface — message detail injection spots (SPEC-045d §9.3a)
import { InjectionSpot } from '@open-mercato/ui/backend/injection/InjectionSpot'
import {
  getMessageUiComponentRegistry,
} from './utils/typeUiRegistry'
import {
  MessageDetailActionsSection,
  MessageDetailAttachmentsSection,
  MessageDetailBodySection,
  MessageDetailComposerDialogs,
  MessageDetailDialogs,
  MainMessageHeader,
  MessageListComponent,
  MessageHeader,
  MessageDetailMetaSection,
  MessageDetailScheduledAlert,
  MessageDetailObjectsSection,
} from './message-detail/detail-panels'
import type { MessageDetailDeletion } from './message-detail/types'
import { useMessageDetails } from './message-detail/hooks/useMessageDetails'

function MessageConversationDetailItem({
  messageId,
  deletion,
  isCollapsible,
  isExpanded,
  onToggle,
  onReply,
  onForward,
  canCompose,
  canUseMessageActions,
  userFeatures,
}: {
  messageId: string
  deletion: MessageDetailDeletion
  isCollapsible: boolean
  isExpanded: boolean
  onToggle: () => void
  onReply: (messageId: string) => void
  onForward: (messageId: string) => void
  canCompose: boolean
  canUseMessageActions: boolean
  userFeatures: string[]
}) {
  const state = useMessageDetails(messageId, deletion)
  const messageUiRegistry = React.useMemo(() => getMessageUiComponentRegistry(), [])
  const chromePolicy = useBackendChromePolicy()
  const canExecuteActions = chromePolicy.state === 'ready' && hasFeature(chromePolicy.features, 'messages.actions')

  if (state.isLoadingDetail) {
    return (
      <section className="py-3">
        <LoadingMessage label={state.t('messages.loading.detail', 'Loading message...')} />
      </section>
    )
  }

  if (!state.detail) {
    return (
      <section className="py-3">
        <ErrorMessage label={state.loadErrorMessage} />
      </section>
    )
  }

  const ContentComponent = state.contentComponentKey
    ? messageUiRegistry.contentComponents[state.contentComponentKey] ?? null
    : null
  const ActionsComponent = state.actionsComponentKey
    ? messageUiRegistry.actionsComponents[state.actionsComponentKey] ?? null
    : null

  return (
    <section className="py-3">
      <div className="space-y-4">
        <section className="space-y-2 py-2">
          <MessageHeader
            detail={state.detail}
            updatingState={state.updatingState}
            isArchived={state.isArchived}
            showSubject={false}
            canCompose={canCompose}
            canUseMessageActions={canUseMessageActions}
            collapseToggle={isCollapsible ? { expanded: isExpanded, onToggle } : undefined}
            onReply={() => onReply(messageId)}
            onForward={() => onForward(messageId)}
            onEdit={() => state.setEditOpen(true)}
            onToggleRead={() => void state.toggleRead()}
            onToggleArchive={() => void state.toggleArchive()}
            onDelete={() => state.setDeleteConfirmationOpen(true)}
          />

          <MessageDetailBodySection
            detail={state.detail}
            contentProps={state.contentProps}
            ContentComponent={ContentComponent}
          />

          {/* UMES — channel payload renderer mounts here (channel-linked emails, Slack blocks, etc.). */}
          <InjectionSpot
            spotId={extensionPoints.hosts.detailBodyAfter.spotId}
            context={{ messageId }}
            data={state.detail}
          />

          {state.detail.status === 'scheduled' ? (
            <MessageDetailScheduledAlert
              detail={state.detail}
              onEdit={() => state.setEditOpen(true)}
              onChanged={() => state.refreshDetailWithoutAutoMarkRead()}
            />
          ) : null}

          <MessageDetailMetaSection detail={state.detail} onResent={() => state.refreshDetailWithoutAutoMarkRead()} />

          {/* UMES — channel sidebar widgets (channel info panel, contact preview, delivery status).
              `userFeatures` lets feature-gated widgets (e.g. the channel reassignment editor,
              gated on `communication_channels.assign`) render their controls for permitted users. */}
          <InjectionSpot
            spotId={extensionPoints.hosts.detailSidebar.spotId}
            context={{ messageId, userFeatures }}
            data={state.detail}
          />
        </section>

        <MessageDetailActionsSection
          detail={state.detail}
          canExecuteActions={canExecuteActions}
          messageActions={state.messageActions}
          executingActionId={state.executingActionId}
          ActionsComponent={ActionsComponent}
          onExecuteActionById={state.handleExecuteActionById}
          onExecuteAction={state.handleExecuteAction}
        />

        <MessageDetailObjectsSection
          detail={state.detail}
          canExecuteActions={canExecuteActions}
          objectActionsByObjectId={state.objectActionsByObjectId}
          onExecuteAction={state.handleExecuteAction}
        />

        <MessageDetailAttachmentsSection
          attachmentsQuery={state.attachmentsQuery}
          attachments={state.attachments}
        />
      </div>

      <MessageDetailComposerDialogs
        id={messageId}
        detail={state.detail}
        attachments={state.attachments}
        editOpen={canCompose && state.editOpen}
        setEditOpen={state.setEditOpen}
      />

      <MessageDetailDialogs
        pendingActionConfirmation={canExecuteActions ? state.pendingActionConfirmation : null}
        setPendingActionConfirmation={state.setPendingActionConfirmation}
        executingActionId={state.executingActionId}
        handleConfirmPendingAction={state.handleConfirmPendingAction}
        handleActionConfirmDialogKeyDown={state.handleActionConfirmDialogKeyDown}
        deleteConfirmationOpen={canUseMessageActions && state.deleteConfirmationOpen}
        setDeleteConfirmationOpen={state.setDeleteConfirmationOpen}
        updatingState={state.updatingState}
        handleDelete={state.handleDelete}
        handleDeleteDialogKeyDown={state.handleDeleteDialogKeyDown}
      />
    </section>
  )
}

export function MessageDetailPageClient({ id }: { id: string }) {
  const state = useMessageDetails(id)
  const { payload: chrome } = useBackendChrome()
  const canCompose = hasFeature(chrome?.grantedFeatures, 'messages.compose')
  const canUseMessageActions = hasFeature(chrome?.grantedFeatures, 'messages.view')
  // Resolve the viewer's feature grants once and forward them into the sidebar
  // injection spot so feature-gated widgets (channel reassignment editor) can
  // render their controls. Without this, hub widgets that gate on
  // `context.userFeatures` (e.g. `communication_channels.assign`) stay read-only.
  const [userFeatures, setUserFeatures] = React.useState<string[]>([])
  React.useEffect(() => {
    let cancelled = false
    void (async () => {
      const res = await apiCall<{ ok: boolean; granted?: string[] }>('/api/auth/feature-check', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ features: ['communication_channels.assign'] }),
      }).catch(() => null)
      if (!cancelled && res?.ok && Array.isArray(res.result?.granted)) {
        setUserFeatures(res.result.granted)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])
  const [activeInlineComposer, setActiveInlineComposer] = React.useState<{
    variant: 'reply' | 'forward'
    messageId: string
  } | null>(null)
  const inlineComposerContainerRef = React.useRef<HTMLDivElement | null>(null)
  const { confirm, ConfirmDialogElement } = useConfirmDialog()

  React.useEffect(() => {
    if (!activeInlineComposer) return

    const composerContainer = inlineComposerContainerRef.current
    if (!composerContainer) return

    const firstFocusableElement = composerContainer.querySelector<HTMLElement>(
      'textarea, input, [contenteditable="true"]',
    )
    firstFocusableElement?.focus()
  }, [activeInlineComposer])

  if (state.isLoadingDetail) {
    return <LoadingMessage label={state.t('messages.loading.detail', 'Loading message...')} />
  }

  if (!state.detail) {
    return (
      <ErrorMessage
        label={state.loadErrorMessage}
        action={(
          <Button type="button" variant="outline" onClick={state.backToList}>
            {state.t('messages.actions.backToList', 'Back to messages')}
          </Button>
        )}
      />
    )
  }

  const detail = state.detail
  const firstConversationMessageId = state.conversationItems[0]?.id ?? null
  const latestConversationMessageId = state.conversationItems[state.conversationItems.length - 1]?.id ?? null
  const canRunConversationActions = canUseMessageActions && Boolean(firstConversationMessageId)
  const conversationArchived = Boolean(detail.conversationArchived)
  const conversationAllUnread = Boolean(detail.conversationAllUnread)

  return (
    <div className="space-y-3">
      <MainMessageHeader
        backHref={state.listHref}
        subject={detail.subject}
        priority={(detail.priority as 'low' | 'normal' | 'high' | 'urgent') ?? 'normal'}
        canCompose={canCompose}
        canUseMessageActions={canRunConversationActions}
        canReply={!detail.isDraft && detail.typeDefinition.allowReply && Boolean(firstConversationMessageId)}
        canForwardAll={!detail.isDraft && detail.typeDefinition.allowForward && Boolean(latestConversationMessageId)}
        conversationArchived={conversationArchived}
        conversationAllUnread={conversationAllUnread}
        actionsDisabled={Boolean(state.activeConversationAction)}
        activeActionId={state.activeConversationAction}
        onReply={() => {
          if (!firstConversationMessageId) return
          setActiveInlineComposer({
            variant: 'reply',
            messageId: firstConversationMessageId,
          })
        }}
        onForwardAll={() => {
          if (!latestConversationMessageId) return
          setActiveInlineComposer({
            variant: 'forward',
            messageId: latestConversationMessageId,
          })
        }}
        onToggleArchiveConversation={() => {
          if (!canRunConversationActions) return
          if (conversationArchived) {
            void state.unarchiveConversation(firstConversationMessageId ?? undefined)
          } else {
            void state.archiveConversation(firstConversationMessageId ?? undefined)
          }
        }}
        onToggleReadConversation={() => {
          if (!canRunConversationActions) return
          if (conversationAllUnread) {
            void state.markConversationRead(firstConversationMessageId ?? undefined)
          } else {
            void state.markConversationUnread(firstConversationMessageId ?? undefined)
          }
        }}
        onDeleteConversation={() => {
          if (!canRunConversationActions || state.activeConversationAction) return
          void (async () => {
            const confirmed = await confirm({
              title: state.t('messages.confirm.deleteConversationTitle', 'Delete conversation'),
              text: state.t('messages.confirm.deleteConversation', 'Delete this conversation from your view?'),
              confirmText: state.t('messages.actions.deleteConversation', 'Delete conversation'),
              cancelText: state.t('common.cancel', 'Cancel'),
              variant: 'destructive',
            })
            if (!confirmed) return
            await state.deleteConversation(firstConversationMessageId ?? undefined)
          })()
        }}
      />
      <div className="divide-y border-y">
        {state.conversationItems.map((item) => {
          const isForcedExpanded = item.id === state.forcedExpandedItemId
          const isExpanded = state.isConversationItemExpanded(item.id)
          if (isExpanded) {
            return (
              <MessageConversationDetailItem
                key={item.id}
                messageId={item.id}
                deletion={state.deletion}
                canCompose={canCompose}
                canUseMessageActions={canUseMessageActions}
                userFeatures={userFeatures}
                isCollapsible={!isForcedExpanded}
                isExpanded
                onToggle={() => state.toggleConversationItem(item.id)}
                onReply={(messageId) => {
                  setActiveInlineComposer({
                    variant: 'reply',
                    messageId,
                  })
                }}
                onForward={(messageId) => {
                  setActiveInlineComposer({
                    variant: 'forward',
                    messageId,
                  })
                }}
              />
            )
          }

          return (
            <section key={item.id} className="px-1 py-1">
              <MessageListComponent
                message={state.buildConversationListItemMessage(item)}
                onClick={() => state.toggleConversationItem(item.id)}
              />
            </section>
          )
        })}
      </div>

      {canCompose && activeInlineComposer ? (
        <div ref={inlineComposerContainerRef}>
          <MessageComposer
            inline
            inlineBackHref={null}
            variant={activeInlineComposer.variant}
            messageId={activeInlineComposer.messageId}
            onCancel={() => {
              setActiveInlineComposer(null)
            }}
            onSuccess={() => {
              setActiveInlineComposer(null)
              void state.refetchDetail()
            }}
          />
        </div>
      ) : null}
      {ConfirmDialogElement}
    </div>
  )
}
