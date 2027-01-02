/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render } from '@testing-library/react'
import { useBackendChrome, useBackendChromePolicy } from '@open-mercato/ui/backend/BackendChromeProvider'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { extensionPoints } from '@open-mercato/core/modules/messages/extension-points'
import { MessageDetailPageClient } from '../MessageDetailPageClient'

const mockInjectionSpots = jest.fn()

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: jest.fn(),
  useBackendChromePolicy: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn(async () => false), ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: (props: Record<string, unknown>) => {
    mockInjectionSpots(props)
    return null
  },
}))

jest.mock('@open-mercato/ui/backend/messages', () => ({
  MessageComposer: () => null,
}))

jest.mock('../utils/typeUiRegistry', () => ({
  getMessageUiComponentRegistry: () => ({ contentComponents: {}, actionsComponents: {} }),
}))

jest.mock('../message-detail/detail-panels', () => ({
  MessageDetailActionsSection: () => null,
  MessageDetailAttachmentsSection: () => null,
  MessageDetailBodySection: () => null,
  MessageDetailComposerDialogs: () => null,
  MessageDetailDialogs: () => null,
  MainMessageHeader: () => null,
  MessageListComponent: () => null,
  MessageHeader: () => null,
  MessageDetailMetaSection: () => null,
  MessageDetailScheduledAlert: () => null,
  MessageDetailObjectsSection: () => null,
}))

const mockDetail = {
  id: 'msg-1',
  subject: 'Channel subject',
  body: 'Hello',
  bodyFormat: 'text',
  priority: 'normal',
  status: 'read',
  isDraft: false,
  type: 'default',
  typeDefinition: { allowReply: true, allowForward: true },
  recipients: [],
  conversationArchived: false,
  conversationAllUnread: false,
}

jest.mock('../message-detail/hooks/useMessageDetails', () => ({
  useMessageDetails: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    isLoadingDetail: false,
    detail: mockDetail,
    loadErrorMessage: '',
    backToList: jest.fn(),
    listHref: '/backend/messages',
    conversationItems: [{ id: 'msg-1' }],
    forcedExpandedItemId: 'msg-1',
    isConversationItemExpanded: () => true,
    toggleConversationItem: jest.fn(),
    buildConversationListItemMessage: jest.fn(),
    deletion: {},
    activeConversationAction: null,
    archiveConversation: jest.fn(),
    unarchiveConversation: jest.fn(),
    markConversationRead: jest.fn(),
    markConversationUnread: jest.fn(),
    deleteConversation: jest.fn(),
    refetchDetail: jest.fn(),
    refreshDetailWithoutAutoMarkRead: jest.fn(),
    updatingState: false,
    isArchived: false,
    contentComponentKey: null,
    actionsComponentKey: null,
    contentProps: {},
    messageActions: [],
    executingActionId: null,
    handleExecuteActionById: jest.fn(),
    handleExecuteAction: jest.fn(),
    objectActionsByObjectId: {},
    attachmentsQuery: {},
    attachments: [],
    editOpen: false,
    setEditOpen: jest.fn(),
    toggleRead: jest.fn(),
    toggleArchive: jest.fn(),
    deleteConfirmationOpen: false,
    setDeleteConfirmationOpen: jest.fn(),
    pendingActionConfirmation: null,
    setPendingActionConfirmation: jest.fn(),
    handleConfirmPendingAction: jest.fn(),
    handleActionConfirmDialogKeyDown: jest.fn(),
    handleDelete: jest.fn(),
    handleDeleteDialogKeyDown: jest.fn(),
  }),
}))

function findSidebarSpotProps() {
  const call = mockInjectionSpots.mock.calls.find(
    ([props]) => props.spotId === extensionPoints.hosts.detailSidebar.spotId,
  )
  return call?.[0] as { context?: { messageId?: string; userFeatures?: string[] } } | undefined
}

describe('MessageDetailPageClient sidebar feature forwarding', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(useBackendChromePolicy as jest.Mock).mockReturnValue({ state: 'ready', features: ['messages.view'] })
  })

  it('forwards chromePolicy.features to the sidebar injection spot without calling /api/auth/feature-check', () => {
    const grantedFeatures = ['messages.view', 'communication_channels.assign']
    ;(useBackendChromePolicy as jest.Mock).mockReturnValue({ state: 'ready', features: grantedFeatures })
    ;(useBackendChrome as jest.Mock).mockReturnValue({
      payload: { grantedFeatures },
      isLoading: false,
      isReady: true,
      refresh: jest.fn(),
    })

    render(<MessageDetailPageClient id="msg-1" />)

    expect(apiCall).not.toHaveBeenCalled()
    expect(findSidebarSpotProps()?.context).toEqual({
      messageId: 'msg-1',
      userFeatures: grantedFeatures,
    })
  })

  it('fails closed to an empty feature list while organization chrome policy is pending', () => {
    ;(useBackendChromePolicy as jest.Mock).mockReturnValue({ state: 'pending' })
    ;(useBackendChrome as jest.Mock).mockReturnValue({
      payload: { grantedFeatures: ['messages.view', 'communication_channels.assign'] },
      isLoading: true,
      isReady: true,
      refresh: jest.fn(),
    })

    render(<MessageDetailPageClient id="msg-1" />)

    expect(apiCall).not.toHaveBeenCalled()
    expect(findSidebarSpotProps()?.context).toEqual({
      messageId: 'msg-1',
      userFeatures: [],
    })
  })

  it('passes an empty feature list while backend chrome has not loaded yet', () => {
    ;(useBackendChromePolicy as jest.Mock).mockReturnValue({ state: 'ready' })
    ;(useBackendChrome as jest.Mock).mockReturnValue({
      payload: null,
      isLoading: true,
      isReady: false,
      refresh: jest.fn(),
    })

    render(<MessageDetailPageClient id="msg-1" />)

    expect(apiCall).not.toHaveBeenCalled()
    expect(findSidebarSpotProps()?.context).toEqual({
      messageId: 'msg-1',
      userFeatures: [],
    })
  })
})
