"use client"

import * as React from 'react'
import { Users } from 'lucide-react'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { useEffectiveDetailReadOnly } from '@open-mercato/ui/backend/detail/DetailReadOnly'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { createTranslatorWithFallback } from '@open-mercato/shared/lib/i18n/translate'
import type { TabEmptyStateConfig, Translator } from './types'
import {
  LinkedPeopleSection,
  type LinkedPeoplePage,
  type LinkedPeopleSortMode,
  type LinkedPersonSummary,
} from './LinkedPeopleSection'
import { CreatePersonDialog, type CreatedPersonSummary } from './CreatePersonDialog'
import { createPersonLinkAdapter } from '../linking/adapters/personAdapter'

type GuardedMutationRunner = <T>(
  operation: () => Promise<T>,
  mutationPayload?: Record<string, unknown>,
) => Promise<T>

export type DealPeopleSectionProps = {
  dealId: string
  dealName?: string | null
  /** Ids currently linked to the deal; also seeds the link dialog selection. */
  selectedIds: string[]
  /** Persists the whole selection through the deal's optimistic-locked update. */
  onSaveSelection: (nextIds: string[]) => Promise<void>
  fallbackPeople?: LinkedPersonSummary[]
  addActionLabel: string
  disabled?: boolean
  readOnly?: boolean
  canCreatePerson?: boolean
  emptyLabel: string
  emptyState: TabEmptyStateConfig
  translator?: Translator
  runGuardedMutation?: GuardedMutationRunner
  onLoadingChange?: (isLoading: boolean) => void
}

export function DealPeopleSection({
  dealId,
  dealName,
  selectedIds,
  onSaveSelection,
  fallbackPeople,
  addActionLabel,
  disabled = false,
  readOnly: readOnlyProp = false,
  canCreatePerson: canCreatePersonProp,
  emptyLabel,
  emptyState,
  translator,
  runGuardedMutation,
  onLoadingChange,
}: DealPeopleSectionProps) {
  const effectiveReadOnly = useEffectiveDetailReadOnly(readOnlyProp)
  const { payload: chrome, isReady: isChromeReady = true } = useBackendChrome()
  const canCreatePerson = !effectiveReadOnly && (
    canCreatePersonProp !== undefined
      ? canCreatePersonProp
      : isChromeReady && (!chrome || hasFeature(chrome.grantedFeatures, 'customers.people.manage'))
  )
  const tHook = useT()
  const fallbackTranslator = React.useMemo<Translator>(
    () => createTranslatorWithFallback(tHook),
    [tHook],
  )
  const translate: Translator = translator ?? fallbackTranslator
  const [createDialogOpen, setCreateDialogOpen] = React.useState(false)
  React.useEffect(() => {
    if (!canCreatePerson && createDialogOpen) {
      setCreateDialogOpen(false)
    }
  }, [canCreatePerson, createDialogOpen])
  const [refreshKey, setRefreshKey] = React.useState(0)

  const loadPage = React.useCallback(
    async ({
      page,
      pageSize,
      sort,
      search,
    }: {
      page: number
      pageSize: number
      sort: LinkedPeopleSortMode
      search: string
    }): Promise<LinkedPeoplePage> => {
      const params = new URLSearchParams({
        page: String(page),
        pageSize: String(pageSize),
        sort,
      })
      if (search.length > 0) {
        params.set('search', search)
      }
      return readApiResultOrThrow<LinkedPeoplePage>(
        `/api/customers/deals/${encodeURIComponent(dealId)}/people?${params.toString()}`,
        undefined,
        {
          errorMessage: translate(
            'customers.deals.detail.people.loadError',
            'Failed to load people.',
          ),
        },
      )
    },
    [dealId, translate],
  )

  // Both writes go through the deal's own update rather than a per-link endpoint, so they
  // inherit its optimistic lock and the conflict bar the page already renders on a 409.
  const handleUnlink = React.useCallback(
    async (personId: string) => {
      if (effectiveReadOnly) return
      await onSaveSelection(selectedIds.filter((id) => id !== personId))
    },
    [effectiveReadOnly, onSaveSelection, selectedIds],
  )

  const handleLinkConfirm = React.useCallback(
    async ({ nextSelectedIds }: { nextSelectedIds: string[] }) => {
      if (effectiveReadOnly) return
      await onSaveSelection(nextSelectedIds)
    },
    [effectiveReadOnly, onSaveSelection],
  )

  // The people CRUD route can auto-link a new person to a company, but has no deal equivalent,
  // so the deal link is a follow-up write through the same optimistic-locked selection save.
  const handlePersonCreated = React.useCallback(
    async (created?: CreatedPersonSummary) => {
      if (effectiveReadOnly) return
      const createdId = created?.id?.trim()
      if (!createdId || selectedIds.includes(createdId)) {
        setRefreshKey((current) => current + 1)
        return
      }
      try {
        await onSaveSelection([...selectedIds, createdId])
      } catch {
        // onSaveSelection has already reported the failure; the person exists and can be
        // linked manually. Callers invoke this fire-and-forget, so swallowing here is what
        // keeps a reported failure from surfacing again as an unhandled rejection.
      }
      setRefreshKey((current) => current + 1)
    },
    [effectiveReadOnly, onSaveSelection, selectedIds],
  )

  const personLinkAdapter = React.useMemo(
    () =>
      createPersonLinkAdapter({
        dialogTitle: translate('customers.linking.person.dialogTitle', 'Link person'),
        dialogSubtitle: dealName
          ? translate(
              'customers.linking.person.dialogSubtitleFor',
              'Link an existing contact to {{name}}',
              { name: dealName },
            )
          : translate(
              'customers.deals.detail.people.dialogSubtitle',
              'Link an existing contact to this deal',
            ),
        sectionLabel: translate('customers.linking.person.sectionLabel', 'MATCHING CONTACTS'),
        searchPlaceholder: translate(
          'customers.linking.person.searchPlaceholder',
          'Search all people…',
        ),
        searchEmptyHint: translate(
          'customers.linking.person.searchEmpty',
          'No matching people found.',
        ),
        selectedEmptyHint: translate(
          'customers.linking.person.selectedEmpty',
          'No people selected.',
        ),
        confirmButtonLabel: translate('customers.linking.person.confirmButton', 'Link person'),
        defaultAvatarIcon: <Users className="size-4" />,
        excludeLinkedDealId: dealId,
        ...(canCreatePerson
          ? {
              addNew: {
                title: translate('customers.linking.person.addNew', 'Add new contact'),
                subtitle: translate(
                  'customers.deals.detail.people.addNewSubtitle',
                  'The new contact is linked to this deal automatically',
                ),
                // Hand the new person back through `onCreated` rather than saving here. That is the
                // dialog's own flow: it merges the option into the draft, focuses it and closes just
                // the nested form, so anything the user had already ticked survives and the whole
                // selection is written once, on confirm. Saving and force-closing from here would
                // discard those ticks silently.
                render: ({ onCreated, onCancel }) => (
                  <CreatePersonDialog
                    open
                    onClose={onCancel}
                    runGuardedMutation={runGuardedMutation}
                    onPersonCreated={(created) => {
                      const createdId = created?.id?.trim()
                      if (!createdId) {
                        onCancel()
                        return
                      }
                      onCreated({ id: createdId, label: created?.displayName || createdId })
                    }}
                  />
                ),
              },
            }
          : {}),
      }),
    [canCreatePerson, dealId, dealName, runGuardedMutation, translate],
  )

  return (
    <>
      <LinkedPeopleSection
        scopeId={dealId}
        fallbackPeople={fallbackPeople}
        loadPage={loadPage}
        onUnlink={handleUnlink}
        linkAdapter={personLinkAdapter}
        linkedIds={selectedIds}
        onLinkConfirm={handleLinkConfirm}
        refreshKey={refreshKey}
        addActionLabel={canCreatePerson ? addActionLabel : undefined}
        onAddPerson={canCreatePerson ? () => setCreateDialogOpen(true) : undefined}
        sectionTitle={translate('customers.deals.detail.people.sectionTitle', 'People')}
        searchPlaceholder={translate(
          'customers.deals.detail.people.searchPlaceholder',
          'Search by name, role, email...',
        )}
        linkActionLabel={translate(
          'customers.deals.detail.people.linkAction',
          'Link existing person',
        )}
        emptyLabel={emptyLabel}
        emptyState={emptyState}
        disabled={disabled}
        readOnly={effectiveReadOnly}
        translator={translate}
        runGuardedMutation={runGuardedMutation}
        onLoadingChange={onLoadingChange}
      />

      {canCreatePerson ? (
        <CreatePersonDialog
          open={createDialogOpen}
          onClose={() => setCreateDialogOpen(false)}
          runGuardedMutation={runGuardedMutation}
          onPersonCreated={(created) => {
            setCreateDialogOpen(false)
            void handlePersonCreated(created)
          }}
        />
      ) : null}
    </>
  )
}

export default DealPeopleSection
