"use client"

import * as React from 'react'
import { useUrlSearchState } from '@open-mercato/ui/backend/hooks/useUrlSearchState'
import { extensionPoints } from '@open-mercato/core/modules/messages/extension-points'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { ListEmptyState } from '@open-mercato/ui/backend/filters/ListEmptyState'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { Button } from '@open-mercato/ui/primitives/button'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { BRIDGE_RECONNECTED_EVENT_ID, useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'
import { useAppEventCoalesced } from '@open-mercato/ui/backend/injection/useAppEventCoalesced'
import { Archive, ChevronDown, Clock, FilePenLine, Inbox, Info, Layers, Send } from 'lucide-react'
import { getMessageUiComponentRegistry } from './utils/typeUiRegistry'
import { DefaultMessageListItem } from './defaults/DefaultMessageListItem'
import { getMessageListParticipantLabel } from './messageListLabels'
import { toErrorMessage } from './message-detail/utils'
import { useMessagesInboxBulkActions, type MessageFolder } from './useMessagesInboxBulkActions'
import { messageDetailHref, messageListHref, parseMessageFolder } from './messageFolderRoutes'
import {
  buildMessagesInboxFilters,
  buildMessagesListParams,
  buildSenderOptionsFromMessages,
  type SenderOption,
} from './inboxFilters'

type MessageListItem = {
  id: string
  type: string
  subject: string
  bodyPreview: string
  senderUserId: string
  senderName?: string | null
  senderEmail?: string | null
  externalName?: string | null
  externalEmail?: string | null
  sourceEntityType?: string | null
  priority: string
  status: string
  isDraft: boolean
  hasObjects: boolean
  objectCount: number
  hasAttachments: boolean
  attachmentCount: number
  recipientCount?: number
  recipientSummary?: { labels: string[]; total: number } | null
  hasActions: boolean
  actionTaken?: string | null
  sentAt?: string | null
  scheduledAt?: string | null
  readAt?: string | null
  threadId?: string | null
}

type MessageListResponse = {
  items?: MessageListItem[]
  total?: number
  page?: number
  pageSize?: number
  totalPages?: number
  totalIsCapped?: boolean
}

type MessageTypeItem = {
  type: string
  module: string
  labelKey: string
  ui?: {
    listItemComponent?: string | null
  } | null
}

type UserListItem = {
  id: string
  email?: string | null
  name?: string | null
}

export function MessagesInboxPageClient() {
  const router = useRouter()
  const t = useT()
  const queryClient = useQueryClient()
  const scopeVersion = useOrganizationScopeVersion()
  const { payload: chrome } = useBackendChrome()
  const canUseMessageActions = hasFeature(chrome?.grantedFeatures, 'messages.view')
  const canCompose = hasFeature(chrome?.grantedFeatures, 'messages.compose')
  const canListUsers = hasFeature(chrome?.grantedFeatures, 'auth.users.list')

  const invalidateMessageListQueries = React.useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['messages', 'list'] })
  }, [queryClient])

  useAppEventCoalesced('messages.message.*', invalidateMessageListQueries, [invalidateMessageListQueries])

  // Reconnect means events were missed while offline, so it refreshes uncoalesced.
  useAppEvent(BRIDGE_RECONNECTED_EVENT_ID, invalidateMessageListQueries, [invalidateMessageListQueries])

  const searchParams = useSearchParams()
  const [folder, setFolder] = React.useState<MessageFolder>(() => parseMessageFolder(searchParams?.get('folder')))
  const [folderMenuOpen, setFolderMenuOpen] = React.useState(false)
  const [search, setSearch] = useUrlSearchState()
  const [filterValues, setFilterValues] = React.useState<FilterValues>({})
  const [page, setPage] = React.useState(1)
  const pageSize = 20
  const folderMenuRef = React.useRef<HTMLDivElement | null>(null)
  const messageUiRegistry = React.useMemo(() => getMessageUiComponentRegistry(), [])
  const { bulkActions, selectionScopeKey, injectionContext, ConfirmDialogElement } = useMessagesInboxBulkActions<MessageListItem>({
    folder,
    page,
    search,
    filterValues,
  })

  const listQuery = useQuery({
    queryKey: [
      'messages',
      'list',
      folder,
      search,
      page,
      pageSize,
      JSON.stringify(filterValues),
      scopeVersion,
    ],
    queryFn: async ({ signal }) => {
      const params = buildMessagesListParams({
        folder,
        page,
        pageSize,
        search,
        filterValues,
      })

      const call = await apiCall<MessageListResponse>(`/api/messages?${params.toString()}`, { signal })
      if (!call.ok) {
        throw new Error(
          toErrorMessage(call.result)
          ?? t('messages.errors.loadListFailed', 'Failed to load messages.'),
        )
      }

      return {
        items: Array.isArray(call.result?.items) ? call.result?.items ?? [] : [],
        total: Number(call.result?.total ?? 0),
        page: Number(call.result?.page ?? page),
        pageSize: Number(call.result?.pageSize ?? pageSize),
        totalPages: Number(call.result?.totalPages ?? 0),
        totalIsCapped: call.result?.totalIsCapped === true,
      }
    },
  })

  const messageTypesQuery = useQuery({
    queryKey: ['messages', 'types', scopeVersion],
    enabled: canUseMessageActions,
    queryFn: async () => {
      const call = await apiCall<{ items?: MessageTypeItem[] }>('/api/messages/types')
      if (!call.ok) {
        throw new Error(
          toErrorMessage(call.result)
          ?? t('messages.errors.loadTypesFailed', 'Failed to load message types.'),
        )
      }
      return Array.isArray(call.result?.items) ? call.result?.items ?? [] : []
    },
  })

  React.useEffect(() => {
    if (!listQuery.error) return
    flash(
      listQuery.error instanceof Error
        ? listQuery.error.message
        : t('messages.errors.loadListFailed', 'Failed to load messages.'),
      'error',
    )
  }, [listQuery.error, t])

  React.useEffect(() => {
    if (!canUseMessageActions || !messageTypesQuery.error) return
    flash(
      messageTypesQuery.error instanceof Error
        ? messageTypesQuery.error.message
        : t('messages.errors.loadTypesFailed', 'Failed to load message types.'),
      'error',
    )
  }, [canUseMessageActions, messageTypesQuery.error, t])

  const messageTypeLabelMap = React.useMemo(() => {
    const map: Record<string, string> = {}
    for (const item of messageTypesQuery.data ?? []) {
      map[item.type] = t(item.labelKey, item.type)
    }
    return map
  }, [messageTypesQuery.data, t])

  const [senderOptions, setSenderOptions] = React.useState<SenderOption[]>([])
  const senderOptionsScopeRef = React.useRef(scopeVersion)

  const mergeSenderOptions = React.useCallback((incoming: SenderOption[]) => {
    if (incoming.length === 0) return
    setSenderOptions((prev) => {
      const map = new Map<string, SenderOption>()
      for (const opt of prev) map.set(opt.value, opt)
      for (const opt of incoming) map.set(opt.value, opt)
      return Array.from(map.values())
    })
  }, [])

  const loadSenderOptions = React.useCallback(async (query?: string) => {
    if (!canListUsers) return []
    const params = new URLSearchParams()
    params.set('page', '1')
    params.set('pageSize', '20')
    if (query && query.trim().length > 0) {
      params.set('search', query.trim())
    }

    const call = await apiCall<{ items?: UserListItem[] }>(
      `/api/auth/users?${params.toString()}`,
      {
        headers: {
          'x-om-forbidden-redirect': '0',
        },
      },
    ).catch(() => null)
    if (!call) return []
    if (!call.ok) return []

    const items = Array.isArray(call.result?.items) ? call.result?.items ?? [] : []
    const next: SenderOption[] = items.flatMap((item) => {
      if (!item || typeof item.id !== 'string' || item.id.trim().length === 0) return []
      const name = typeof item.name === 'string' && item.name.trim().length > 0 ? item.name.trim() : null
      const email = typeof item.email === 'string' && item.email.trim().length > 0 ? item.email.trim() : null
      const label = name ?? email ?? item.id
      return [{
        value: item.id,
        label,
        description: email && email !== label ? email : null,
      }]
    })
    if (senderOptionsScopeRef.current !== scopeVersion) return []
    mergeSenderOptions(next)
    return next
  }, [canListUsers, mergeSenderOptions, scopeVersion])

  React.useEffect(() => {
    senderOptionsScopeRef.current = scopeVersion
    setSenderOptions([])
  }, [scopeVersion])

  React.useEffect(() => {
    const items = listQuery.data?.items ?? []
    mergeSenderOptions(buildSenderOptionsFromMessages(items))
  }, [listQuery.data?.items, mergeSenderOptions])

  const listItemComponentKeyByType = React.useMemo(() => {
    const map: Record<string, string | null> = {}
    for (const item of messageTypesQuery.data ?? []) {
      map[item.type] = item.ui?.listItemComponent ?? null
    }
    return map
  }, [messageTypesQuery.data])

  const filters = React.useMemo<FilterDef[]>(() => {
    const typeOptions = (messageTypesQuery.data ?? []).map((item) => ({
      value: item.type,
      label: t(item.labelKey, item.type),
    }))

    return buildMessagesInboxFilters({
      t,
      typeOptions,
      senderOptions,
      loadSenderOptions,
    })
  }, [loadSenderOptions, messageTypesQuery.data, senderOptions, t])

  const columns = React.useMemo<ColumnDef<MessageListItem>[]>(() => [
    {
      accessorKey: 'message',
      header: t('messages.title', 'Messages'),
      meta: {
        truncate: false,
        maxWidth: '100%',
      },
      cell: ({ row }) => {
        const item = row.original
        const listItemComponentKey = listItemComponentKeyByType[item.type]
        const ListItemComponent = listItemComponentKey
          ? messageUiRegistry.listItemComponents[listItemComponentKey] ?? null
          : null
        const ComponentToUse = ListItemComponent || DefaultMessageListItem

        return (
          <div className="min-w-0 w-full overflow-hidden" data-message-list-item="">
            <ComponentToUse
              message={{
                id: item.id,
                type: item.type,
                typeLabel: messageTypeLabelMap[item.type] ?? item.type,
                subject: item.subject,
                body: item.bodyPreview,
                bodyFormat: 'text' as const,
                priority: (item.priority as 'low' | 'normal' | 'high' | 'urgent') ?? 'normal',
                sentAt: item.sentAt ? new Date(item.sentAt) : null,
                isDraft: item.isDraft,
                scheduledAt: item.scheduledAt ? new Date(item.scheduledAt) : null,
                senderName: getMessageListParticipantLabel(item, folder, t),
                hasObjects: item.hasObjects,
                objectCount: item.objectCount,
                hasAttachments: item.hasAttachments,
                attachmentCount: item.attachmentCount,
                recipientCount: item.recipientCount ?? 0,
                hasActions: item.hasActions,
                actionTaken: item.actionTaken ?? null,
                unread: item.status === 'unread',
              }}
              onClick={() => router.push(messageDetailHref(item.id, folder))}
            />
          </div>
        )
      },
    },
  ], [folder, listItemComponentKeyByType, messageTypeLabelMap, messageUiRegistry, router, t])

  const folderOptions = React.useMemo(() => [
    { id: 'inbox' as const, label: t('messages.folder.inbox', 'Inbox'), icon: Inbox },
    { id: 'sent' as const, label: t('messages.folder.sent', 'Sent'), icon: Send },
    { id: 'drafts' as const, label: t('messages.folder.drafts', 'Drafts'), icon: FilePenLine },
    { id: 'scheduled' as const, label: t('messages.folder.scheduled', 'Scheduled'), icon: Clock },
    { id: 'archived' as const, label: t('messages.folder.archived', 'Archived'), icon: Archive },
    { id: 'all' as const, label: t('messages.folder.all', 'All'), icon: Layers },
  ], [t])

  const activeFolderOption = folderOptions.find((option) => option.id === folder) ?? folderOptions[0]
  const ActiveFolderIcon = activeFolderOption.icon

  React.useEffect(() => {
    if (!folderMenuOpen) return
    const handleClickOutside = (event: MouseEvent) => {
      if (!folderMenuRef.current) return
      const target = event.target
      if (target instanceof Node && !folderMenuRef.current.contains(target)) {
        setFolderMenuOpen(false)
      }
    }
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setFolderMenuOpen(false)
    }
    document.addEventListener('mousedown', handleClickOutside)
    document.addEventListener('keydown', handleEscape)
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
      document.removeEventListener('keydown', handleEscape)
    }
  }, [folderMenuOpen])

  const rows = listQuery.data?.items ?? []
  const total = listQuery.data?.total ?? 0
  const totalIsCapped = listQuery.data?.totalIsCapped === true
  const totalPages = listQuery.data?.totalPages ?? 0

  return (
    <div className="min-w-0 max-w-full space-y-4 [&_.isolate]:overflow-x-auto [&_td:has([data-message-list-item])]:w-full [&_td:has([data-message-list-item])]:max-w-0">
      {canUseMessageActions && folder === 'all' ? (
        <div
          role="status"
          className="flex items-start gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
        >
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-info-icon" aria-hidden />
          <span>
            {t(
              'messages.bulk.allUnavailable',
              'Bulk actions are unavailable in All because it mixes sent, received, and draft messages. Switch to Inbox, Archived, Sent, or Drafts to select messages in bulk.',
            )}
          </span>
        </div>
      ) : null}
      <DataTable
        title={t('messages.title', 'Messages')}
        titleHeadingLevel={1}
        // UMES extension surface — opt into widget injection at:
        //   data-table:messages:columns / :row-actions / :bulk-actions / :filters / :toolbar / :search-trailing
        // (SPEC-045d §9.3a — communication_channels hub renders channel badge + delivery status here)
        extensionTableId={extensionPoints.hosts.inboxTable.tableId}
        columns={columns}
        data={rows}
        bulkActions={canUseMessageActions ? bulkActions : undefined}
        selectionScopeKey={selectionScopeKey}
        searchValue={search}
        onSearchChange={(value) => {
          setSearch(value)
          setPage(1)
        }}
        searchPlaceholder={t('messages.searchPlaceholder', 'Search messages')}
        filters={filters}
        filterValues={filterValues}
        onFiltersApply={(value) => {
          setFilterValues(value)
          setPage(1)
        }}
        onFiltersClear={() => {
          setFilterValues({})
          setPage(1)
        }}
        injectionContext={injectionContext}
        isLoading={listQuery.isLoading || listQuery.isFetching}
        pagination={{
          page,
          pageSize,
          total,
          totalPages,
          totalIsCapped,
          onPageChange: setPage,
        }}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative" ref={folderMenuRef}>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="gap-2"
                aria-expanded={folderMenuOpen}
                aria-haspopup="menu"
                onClick={() => setFolderMenuOpen((value) => !value)}
              >
                <ActiveFolderIcon className="h-4 w-4" aria-hidden />
                <span>{t('messages.folder.selector', 'Folder')}:</span>
                <span>{activeFolderOption.label}</span>
                <ChevronDown className="h-4 w-4 opacity-70" aria-hidden />
              </Button>
              {folderMenuOpen ? (
                <div
                  className="absolute right-0 z-dropdown mt-1 min-w-52 rounded-md border bg-background p-1 shadow"
                  role="menu"
                >
                  {folderOptions.map((option) => {
                    const Icon = option.icon
                    const isActive = option.id === folder
                    return (
                      <Button
                        key={option.id}
                        type="button"
                        variant="ghost"
                        size="sm"
                        role="menuitemradio"
                        aria-checked={isActive}
                        className={`w-full justify-start h-auto px-2 py-1.5 text-sm font-normal ${isActive ? 'bg-accent/60' : ''}`}
                        onClick={() => {
                          setFolder(option.id)
                          router.replace(messageListHref(option.id, searchParams?.toString()), { scroll: false })
                          setPage(1)
                          setFolderMenuOpen(false)
                        }}
                      >
                        <Icon className="h-4 w-4" aria-hidden />
                        <span>{option.label}</span>
                      </Button>
                    )
                  })}
                </div>
              ) : null}
            </div>
            {canCompose ? (
              <Button asChild>
                <Link href="/backend/messages/compose">{t('messages.compose', 'Compose message')}</Link>
              </Button>
            ) : null}
          </div>
        }
        onRowClick={(row) => {
          router.push(messageDetailHref(row.id, folder))
        }}
        emptyState={(
          <ListEmptyState
            entityName={t('messages.title', 'Messages')}
            createHref={canCompose ? '/backend/messages/compose' : undefined}
            createLabel={t('messages.compose', 'Compose message')}
          />
        )}
        embedded
      />
      {ConfirmDialogElement}
    </div>
  )
}
