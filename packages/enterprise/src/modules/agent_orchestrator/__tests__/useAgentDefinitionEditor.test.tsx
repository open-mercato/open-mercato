/**
 * @jest-environment jsdom
 */

import { act, renderHook, waitFor } from '@testing-library/react'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCall, apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { dismissRecordConflict, getRecordConflictForTest } from '@open-mercato/ui/backend/conflicts'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useAgentDefinitionEditor } from '../components/authoring/useAgentDefinitionEditor'
import {
  buildManagedProposalSchema,
  initialCreateForm,
  recordToForm,
  serializeEditorPayload,
  type AgentDefinitionDetailDto,
  type AuthoringCatalogDto,
} from '../components/authoring/types'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  apiCallOrThrow: jest.fn(),
  withScopedApiRequestHeaders: jest.fn((_headers: Record<string, string>, operation: () => Promise<unknown>) =>
    operation(),
  ),
}))

const mockRunMutation = jest.fn(({ operation }: { operation: () => Promise<unknown> }) => operation())

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: mockRunMutation,
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
}))

const apiCallMock = apiCall as jest.Mock
const apiCallOrThrowMock = apiCallOrThrow as jest.Mock
const flashMock = flash as jest.Mock
const useBackendChromeMock = useBackendChrome as jest.Mock
const useOrganizationScopeVersionMock = useOrganizationScopeVersion as jest.Mock

const CATALOG: AuthoringCatalogDto = {
  tools: [],
  skills: [],
  allowedActions: [],
  providers: [],
  resolvedDefault: null,
}

const DETAIL: AgentDefinitionDetailDto = {
  agentId: 'custom.demo',
  published: null,
  draft: {
    id: 'def-1',
    agentId: 'custom.demo',
    slug: 'demo',
    label: 'Original Agent Label',
    description: 'Original description',
    resultKind: 'research',
    agentType: 'researcher',
    lifecycle: 'draft',
    definitionHash: 'test-hash',
    version: 1,
    instructions: 'Original instructions',
    tools: [],
    skills: [],
    allowedActions: [],
    outcomeSchema: {
      type: 'object',
      properties: { summary: { type: 'string' } },
      required: ['summary'],
      additionalProperties: false,
    },
    facts: null,
    sampleInput: null,
    defaultProvider: null,
    defaultModel: null,
    modelSettings: null,
    maxSteps: 10,
    requiredFeatures: [],
    publishedAt: null,
    createdAt: '2026-12-29T10:00:00.000Z',
    updatedAt: '2026-12-29T10:00:00.000Z',
  },
  latestArchived: null,
  versions: [],
}

function respond(result: unknown) {
  return { ok: true, status: 200, result, response: {}, cacheStatus: null }
}

function setChrome(org: { id: string; name: string } | null, isReady = true) {
  useBackendChromeMock.mockReturnValue({
    payload: {
      grantedFeatures: ['agent_orchestrator.agents.author'],
      currentOrganization: org,
    },
    isLoading: !isReady,
    isReady,
    refresh: jest.fn(),
  })
}

describe('useAgentDefinitionEditor', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockRunMutation.mockImplementation(({ operation }: { operation: () => Promise<unknown> }) => operation())
    dismissRecordConflict()
    useOrganizationScopeVersionMock.mockReturnValue(1)
    apiCallMock.mockImplementation(async (url: string) => {
      if (url.includes('/catalog')) return respond(CATALOG)
      return respond(DETAIL)
    })
  })

  afterEach(() => {
    dismissRecordConflict()
  })

  it.each(['catalog', 'detail'])('blocks writes after a failed %s load and recovers on a successful reload', async (failedResource) => {
    setChrome({ id: 'org-1', name: 'Acme Corp' })
    let failed = true
    apiCallMock.mockImplementation(async (url: string) => {
      const resource = url.includes('/catalog') ? 'catalog' : 'detail'
      if (failed && resource === failedResource) return { ok: false, status: 503, result: { error: 'Unavailable' } }
      return respond(resource === 'catalog' ? CATALOG : DETAIL)
    })
    const { result, rerender } = renderHook(() => useAgentDefinitionEditor('edit', 'custom.demo'))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.loadError).toBe(true)
    expect(result.current.notFound).toBe(false)
    expect(result.current.orgScopeRequired).toBe(false)
    expect(result.current.detail).toBeNull()
    act(() => result.current.setConfirmKind('publish'))
    await act(async () => {
      await result.current.handleSave({ preventDefault: jest.fn() } as unknown as React.FormEvent)
      await result.current.handleConfirmAction({ includeDraft: false })
    })
    expect(apiCallOrThrowMock).not.toHaveBeenCalled()

    failed = false
    useOrganizationScopeVersionMock.mockReturnValue(2)
    rerender()
    await waitFor(() => expect(result.current.form.label).toBe('Original Agent Label'))
    expect(result.current.loadError).toBe(false)
    expect(result.current.loading).toBe(false)
    expect(result.current.detail).toEqual(DETAIL)
    apiCallOrThrowMock.mockResolvedValue({ ok: true, result: { item: DETAIL.draft } })
    await act(async () => {
      await result.current.handleSave({ preventDefault: jest.fn() } as unknown as React.FormEvent)
    })
    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1)
  })

  it('blocks create writes when the catalog fails and settles rejected requests into loadError', async () => {
    setChrome({ id: 'org-1', name: 'Acme Corp' })
    apiCallMock.mockRejectedValue(new TypeError('Network unavailable'))
    const { result } = renderHook(() => useAgentDefinitionEditor('create'))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.loadError).toBe(true)
    await act(async () => {
      await result.current.handleSave({ preventDefault: jest.fn() } as unknown as React.FormEvent)
    })
    expect(apiCallOrThrowMock).not.toHaveBeenCalled()
  })

  it('blocks writes while the definition is still loading', async () => {
    setChrome({ id: 'org-1', name: 'Acme Corp' })
    let resolveDetail: (value: ReturnType<typeof respond>) => void = () => undefined
    const pendingDetail = new Promise<ReturnType<typeof respond>>((resolve) => { resolveDetail = resolve })
    apiCallMock.mockImplementation((url: string) => url.includes('/catalog') ? Promise.resolve(respond(CATALOG)) : pendingDetail)
    const { result } = renderHook(() => useAgentDefinitionEditor('edit', 'custom.demo'))
    expect(result.current.loading).toBe(true)
    await act(async () => {
      await result.current.handleSave({ preventDefault: jest.fn() } as unknown as React.FormEvent)
    })
    expect(apiCallOrThrowMock).not.toHaveBeenCalled()
    await act(async () => { resolveDetail(respond(DETAIL)) })
    expect(result.current.loading).toBe(false)
    expect(result.current.loadError).toBe(false)
    expect(result.current.form.label).toBe('Original Agent Label')
  })

  it.each([
    { status: 404, code: 'not_found', notFound: true, orgScopeRequired: false },
    { status: 400, code: 'organization_scope_required', notFound: false, orgScopeRequired: true },
  ])('preserves the specific detail status $status state', async ({ status, code, notFound, orgScopeRequired }) => {
    setChrome({ id: 'org-1', name: 'Acme Corp' })
    apiCallMock.mockImplementation(async (url: string) => url.includes('/catalog')
      ? respond(CATALOG)
      : { ok: false, status, result: { code } })
    const { result } = renderHook(() => useAgentDefinitionEditor('edit', 'custom.demo'))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.loadError).toBe(false)
    expect(result.current.notFound).toBe(notFound)
    expect(result.current.orgScopeRequired).toBe(orgScopeRequired)
  })

  it('does not reload, toggle loading, or overwrite dirty form state in edit mode when currentOrganization gets a new object reference with the same id', async () => {
    setChrome({ id: 'org-1', name: 'Acme Corp' })
    const loadingHistory: boolean[] = []

    const { result, rerender } = renderHook(() => {
      const state = useAgentDefinitionEditor('edit', 'custom.demo')
      loadingHistory.push(state.loading)
      return state
    })

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(apiCallMock).toHaveBeenCalledTimes(2)
    expect(result.current.form.label).toBe('Original Agent Label')
    expect(result.current.form.instructions).toBe('Original instructions')

    act(() => {
      result.current.updateField('label', 'Unsaved Edited Label')
      result.current.updateField('instructions', 'Unsaved edited instructions')
    })

    loadingHistory.length = 0

    // Simulate BackendChromeProvider refetching on window focus with a fresh object reference and same org id
    setChrome({ id: 'org-1', name: 'Acme Corp' })
    rerender()

    // Flush microtasks to verify no async reload starts
    await act(async () => {
      await Promise.resolve()
    })

    expect(apiCallMock).toHaveBeenCalledTimes(2)
    expect(loadingHistory).not.toContain(true)
    expect(result.current.loading).toBe(false)
    expect(result.current.form.label).toBe('Unsaved Edited Label')
    expect(result.current.form.instructions).toBe('Unsaved edited instructions')
  })

  it('does not reload or toggle loading in create mode when currentOrganization gets a new object reference with the same id', async () => {
    setChrome({ id: 'org-1', name: 'Acme Corp' })
    const loadingHistory: boolean[] = []

    const { result, rerender } = renderHook(() => {
      const state = useAgentDefinitionEditor('create')
      loadingHistory.push(state.loading)
      return state
    })

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(apiCallMock).toHaveBeenCalledTimes(1)

    act(() => {
      result.current.updateField('slug', 'my-draft')
      result.current.updateField('label', 'My Unsaved Draft')
    })

    loadingHistory.length = 0
    setChrome({ id: 'org-1', name: 'Acme Corp' })
    rerender()

    await act(async () => {
      await Promise.resolve()
    })

    expect(apiCallMock).toHaveBeenCalledTimes(1)
    expect(loadingHistory).not.toContain(true)
    expect(result.current.loading).toBe(false)
    expect(result.current.form.slug).toBe('my-draft')
    expect(result.current.form.label).toBe('My Unsaved Draft')
  })

  it('reloads when switching to a different organization id and requires org scope when cleared', async () => {
    setChrome({ id: 'org-1', name: 'Acme Corp' })

    const { result, rerender } = renderHook(() => useAgentDefinitionEditor('edit', 'custom.demo'))

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(apiCallMock).toHaveBeenCalledTimes(2)
    expect(result.current.orgScopeRequired).toBe(false)

    // Switch to a different organization
    setChrome({ id: 'org-2', name: 'Beta Corp' })
    rerender()

    await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(4))
    await waitFor(() => expect(result.current.loading).toBe(false))

    // Switch to all-organizations (null currentOrganization)
    setChrome(null)
    rerender()

    await waitFor(() => expect(result.current.orgScopeRequired).toBe(true))
    expect(result.current.loading).toBe(false)
    expect(apiCallMock).toHaveBeenCalledTimes(4)
  })

  it('preserves user edits on 409 conflict, reloads only after clicking refresh, and clears the conflict banner on retry save', async () => {
    setChrome({ id: 'org-1', name: 'Acme Corp' })
    const updatedDetail: AgentDefinitionDetailDto = {
      ...DETAIL,
      draft: {
        ...DETAIL.draft!,
        label: 'Second Author Label',
        updatedAt: '2026-12-29T10:05:00.000Z',
      },
    }
    let detailCalls = 0
    apiCallMock.mockImplementation(async (url: string) => {
      if (url.includes('/catalog')) return respond(CATALOG)
      detailCalls += 1
      return respond(detailCalls === 1 ? DETAIL : updatedDetail)
    })

    apiCallOrThrowMock
      .mockRejectedValueOnce(
        new CrudHttpError(409, {
          error: 'Record was modified by another user',
          code: 'optimistic_lock_conflict',
          currentUpdatedAt: '2026-12-29T10:05:00.000Z',
          expectedUpdatedAt: '2026-12-29T10:00:00.000Z',
        }),
      )
      .mockResolvedValueOnce({ ok: true, status: 200, result: { item: updatedDetail.draft } })

    const { result } = renderHook(() => useAgentDefinitionEditor('edit', 'custom.demo'))
    await waitFor(() => expect(result.current.loading).toBe(false))

    act(() => {
      result.current.updateField('description', 'First author description')
    })

    await act(async () => {
      await result.current.handleSave({ preventDefault: jest.fn() } as unknown as React.FormEvent)
    })

    const conflict = getRecordConflictForTest()
    expect(conflict).not.toBeNull()
    expect(detailCalls).toBe(1)
    expect(result.current.form.label).toBe('Original Agent Label')
    expect(result.current.form.description).toBe('First author description')

    // User clicks Refresh in the conflict banner -> reloads latest server version
    act(() => {
      conflict?.onRefresh?.()
    })
    await waitFor(() => expect(result.current.form.label).toBe('Second Author Label'))
    expect(detailCalls).toBe(2)

    act(() => {
      result.current.updateField('description', 'First author description')
    })

    await act(async () => {
      await result.current.handleSave({ preventDefault: jest.fn() } as unknown as React.FormEvent)
    })

    expect(getRecordConflictForTest()).toBeNull()
  })

  it('blocks saving visible invalid JSON or incomplete visual fields until corrected', async () => {
    setChrome({ id: 'org-1', name: 'Acme Corp' })
    apiCallOrThrowMock.mockResolvedValue({ ok: true, result: { item: DETAIL.draft } })
    const { result } = renderHook(() => useAgentDefinitionEditor('edit', 'custom.demo'))
    await waitFor(() => expect(result.current.loading).toBe(false))
    for (const raw of ['{broken', '[]', 'null']) {
      act(() => result.current.updateField('outcomeSchemaText', raw))
      await act(async () => {
        await result.current.handleSave({ preventDefault: jest.fn() } as unknown as React.FormEvent)
      })
      expect(apiCallOrThrowMock).not.toHaveBeenCalled()
      expect(result.current.errorMessage).toBe('Invalid JSON')
      expect(result.current.form.outcomeSchemaText).toBe(raw)
    }
    act(() => {
      result.current.updateOutcomeSchema(DETAIL.draft!.outcomeSchema)
      result.current.setPendingVisualFields([{ id: 'vf-1', name: '', type: 'string', required: true, nullable: false }])
    })
    await act(async () => {
      await result.current.handleSave({ preventDefault: jest.fn() } as unknown as React.FormEvent)
    })
    expect(apiCallOrThrowMock).not.toHaveBeenCalled()
    act(() => result.current.setPendingVisualFields(null))
    await act(async () => {
      await result.current.handleSave({ preventDefault: jest.fn() } as unknown as React.FormEvent)
    })
    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1)
  })

  it('preserves unexposed model settings on unrelated edits and clears only an explicitly emptied control', async () => {
    setChrome({ id: 'org-1', name: 'Acme Corp' })
    const modelSettings = {
      temperature: 0.5, maxOutputTokens: 512, topP: 0.7, topK: 25, seed: 42,
      stopSequences: ['STOP'], presencePenalty: 0.2, frequencyPenalty: -0.5,
    }
    apiCallMock.mockImplementation(async (url: string) => url.includes('/catalog')
      ? respond(CATALOG)
      : respond({ ...DETAIL, draft: { ...DETAIL.draft, modelSettings } }))
    apiCallOrThrowMock.mockResolvedValue({ ok: true, result: { item: DETAIL.draft } })
    const { result } = renderHook(() => useAgentDefinitionEditor('edit', 'custom.demo'))
    await waitFor(() => expect(result.current.loading).toBe(false))
    act(() => {
      result.current.updateField('label', 'New label')
      result.current.updateField('temperature', '')
      result.current.updateField('maxOutputTokens', '1024')
    })
    await act(async () => {
      await result.current.handleSave({ preventDefault: jest.fn() } as unknown as React.FormEvent)
    })
    const payload = JSON.parse(apiCallOrThrowMock.mock.calls[0][1].body as string)
    const { temperature: _temperature, ...preserved } = modelSettings
    expect(payload.modelSettings).toEqual({ ...preserved, maxOutputTokens: 1024 })
    expect(modelSettings.temperature).toBe(0.5)
  })

  it('surfaces conflict without automatic reload on confirm 409 and clears banner when retry succeeds after refresh', async () => {
    setChrome({ id: 'org-1', name: 'Acme Corp' })
    let detailCalls = 0
    apiCallMock.mockImplementation(async (url: string) => {
      if (url.includes('/catalog')) return respond(CATALOG)
      detailCalls += 1
      return respond(DETAIL)
    })
    apiCallOrThrowMock
      .mockRejectedValueOnce(
        new CrudHttpError(409, {
          error: 'Record was modified by another user',
          code: 'optimistic_lock_conflict',
          currentUpdatedAt: '2026-12-29T10:05:00.000Z',
          expectedUpdatedAt: '2026-12-29T10:00:00.000Z',
        }),
      )
      .mockResolvedValueOnce({ ok: true, status: 200, result: { item: DETAIL.draft } })

    const { result } = renderHook(() => useAgentDefinitionEditor('edit', 'custom.demo'))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(detailCalls).toBe(1)

    act(() => {
      result.current.setConfirmKind('publish')
    })
    await act(async () => {
      await result.current.handleConfirmAction({ includeDraft: false })
    })
    const conflict = getRecordConflictForTest()
    expect(conflict).not.toBeNull()
    expect(detailCalls).toBe(1)

    act(() => {
      conflict?.onRefresh?.()
    })
    await waitFor(() => expect(detailCalls).toBe(2))
    await waitFor(() => expect(result.current.loading).toBe(false))

    act(() => {
      result.current.setConfirmKind('publish')
    })
    await act(async () => {
      await result.current.handleConfirmAction({ includeDraft: false })
    })
    expect(getRecordConflictForTest()).toBeNull()
  })

  it('blocks publishing when there are unsaved edits, explains to save first, and allows publishing once saved or reverted', async () => {
    setChrome({ id: 'org-1', name: 'Acme Corp' })
    const savedDetail: AgentDefinitionDetailDto = {
      ...DETAIL,
      draft: {
        ...DETAIL.draft!,
        description: 'Saved description',
        updatedAt: '2026-12-29T10:02:00.000Z',
      },
    }
    let detailCalls = 0
    apiCallMock.mockImplementation(async (url: string) => {
      if (url.includes('/catalog')) return respond(CATALOG)
      detailCalls += 1
      return respond(detailCalls === 1 ? DETAIL : savedDetail)
    })
    apiCallOrThrowMock.mockResolvedValue({ ok: true, status: 200, result: { item: savedDetail.draft } })

    const { result } = renderHook(() => useAgentDefinitionEditor('edit', 'custom.demo'))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.hasUnsavedChanges).toBe(false)

    // Edit description -> dirty state blocks publish and surfaces save-first message
    act(() => {
      result.current.updateField('description', 'Saved description')
    })
    expect(result.current.hasUnsavedChanges).toBe(true)

    act(() => {
      result.current.setConfirmKind('publish')
    })
    expect(result.current.confirmKind).toBeNull()
    expect(result.current.errorMessage).toBe('Save your draft changes before publishing.')
    expect(flashMock).toHaveBeenCalledWith('Save your draft changes before publishing.', 'error')
    expect(apiCallOrThrowMock).not.toHaveBeenCalled()

    // Reverting back to original value clears dirty state
    act(() => {
      result.current.updateField('description', 'Original description')
    })
    expect(result.current.hasUnsavedChanges).toBe(false)

    // Invalid visual field state also counts as unsaved and blocks publish
    act(() => {
      result.current.setPendingVisualFields([{ id: 'vf-1', name: '', type: 'string', required: true, nullable: false }])
    })
    expect(result.current.hasUnsavedChanges).toBe(true)
    act(() => {
      result.current.setConfirmKind('publish')
    })
    expect(result.current.confirmKind).toBeNull()
    expect(apiCallOrThrowMock).not.toHaveBeenCalled()
    act(() => {
      result.current.setPendingVisualFields(null)
    })

    // Save edited draft -> clears dirty state -> publish succeeds
    act(() => {
      result.current.updateField('description', 'Saved description')
    })
    await act(async () => {
      await result.current.handleSave({ preventDefault: jest.fn() } as unknown as React.FormEvent)
    })
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.hasUnsavedChanges).toBe(false)

    act(() => {
      result.current.setConfirmKind('publish')
    })
    expect(result.current.confirmKind).toBe('publish')
    await act(async () => {
      await result.current.handleConfirmAction({ includeDraft: false })
    })
    expect(apiCallOrThrowMock).toHaveBeenCalledWith(
      '/api/agent_orchestrator/agent-definitions/custom.demo/publish',
      { method: 'POST' },
    )
  })

  it('defers initial load until chrome finishes hydrating and does not double-load or wipe edits on delayed org hydration', async () => {
    setChrome(null, false)
    const { result, rerender } = renderHook(() => useAgentDefinitionEditor('edit', 'custom.demo'))
    expect(result.current.loading).toBe(true)
    expect(apiCallMock).not.toHaveBeenCalled()

    setChrome({ id: 'org-1', name: 'Acme Corp' }, true)
    rerender()
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(apiCallMock).toHaveBeenCalledTimes(2)

    act(() => {
      result.current.updateField('label', 'Edited label')
    })

    // Background chrome refresh on the same scope must not wipe edits or re-fetch
    useBackendChromeMock.mockReturnValue({
      payload: { currentOrganization: { id: 'org-1', name: 'Acme Corp' }, grantedFeatures: ['agent_orchestrator.agents.author'] },
      isLoading: true,
      isReady: true,
      refresh: jest.fn(),
    })
    rerender()
    setChrome({ id: 'org-1', name: 'Acme Corp' }, true)
    rerender()
    expect(result.current.form.label).toBe('Edited label')
    expect(apiCallMock).toHaveBeenCalledTimes(2)

    // Organization switch: scopeVersion bumps while chrome still holds org-1, then chrome resolves org-2
    apiCallMock.mockClear()
    useOrganizationScopeVersionMock.mockReturnValue(2)
    useBackendChromeMock.mockReturnValue({
      payload: { currentOrganization: { id: 'org-1', name: 'Acme Corp' }, grantedFeatures: ['agent_orchestrator.agents.author'] },
      isLoading: true,
      isReady: true,
      refresh: jest.fn(),
    })
    rerender()
    expect(result.current.loading).toBe(true)
    expect(result.current.detail).toBeNull()
    expect(apiCallMock).not.toHaveBeenCalled()

    setChrome({ id: 'org-2', name: 'Beta Corp' }, true)
    rerender()
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(apiCallMock).toHaveBeenCalledTimes(2)
  })

  it('ignores concurrent handleSave submissions while busy and clears detail/confirmKind on orgScopeRequired', async () => {
    setChrome({ id: 'org-1', name: 'Acme Corp' })
    let resolveSave!: (value: unknown) => void
    apiCallOrThrowMock.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveSave = resolve
      }),
    )
    const { result, rerender } = renderHook(() => useAgentDefinitionEditor('edit', 'custom.demo'))
    await waitFor(() => expect(result.current.loading).toBe(false))

    let firstSave!: Promise<void>
    act(() => {
      firstSave = result.current.handleSave({ preventDefault: jest.fn() } as unknown as React.FormEvent)
    })
    await act(async () => {
      await result.current.handleSave({ preventDefault: jest.fn() } as unknown as React.FormEvent)
    })
    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveSave({ ok: true, result: { item: DETAIL.draft } })
      await firstSave
    })

    act(() => {
      result.current.setConfirmKind('publish')
    })
    setChrome(null, true)
    rerender()
    expect(result.current.orgScopeRequired).toBe(true)
    expect(result.current.detail).toBeNull()
    expect(result.current.confirmKind).toBeNull()
  })

  it('saves edits in place without toggling full-page loading or re-fetching catalog and detail', async () => {
    setChrome({ id: 'org-1', name: 'Acme Corp' })
    const savedDraft = {
      ...DETAIL.draft!,
      description: 'Updated description in place',
      updatedAt: '2026-12-29T10:15:00.000Z',
    }
    apiCallOrThrowMock.mockResolvedValue({ ok: true, status: 200, result: { item: savedDraft } })

    const loadingStates: boolean[] = []
    const { result } = renderHook(() => {
      const state = useAgentDefinitionEditor('edit', 'custom.demo')
      loadingStates.push(state.loading)
      return state
    })
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(apiCallMock).toHaveBeenCalledTimes(2)

    loadingStates.length = 0
    act(() => {
      result.current.updateField('description', 'Updated description in place')
    })
    expect(result.current.hasUnsavedChanges).toBe(true)

    await act(async () => {
      await result.current.handleSave({ preventDefault: jest.fn() } as unknown as React.FormEvent)
    })

    expect(loadingStates).not.toContain(true)
    expect(apiCallMock).toHaveBeenCalledTimes(2)
    expect(result.current.hasUnsavedChanges).toBe(false)
    expect(result.current.detail?.draft?.updatedAt).toBe('2026-12-29T10:15:00.000Z')
  })

  it('promotes a created draft to edit mode in place without reloading and saves the next edit with PUT', async () => {
    setChrome({ id: 'org-1', name: 'Acme Corp' })
    const replaceState = jest.spyOn(window.history, 'replaceState').mockImplementation(() => undefined)
    apiCallOrThrowMock.mockResolvedValue({ ok: true, status: 201, result: { item: DETAIL.draft } })
    try {
      const { result } = renderHook(() => useAgentDefinitionEditor('create'))
      await waitFor(() => expect(result.current.loading).toBe(false))
      expect(apiCallMock).toHaveBeenCalledTimes(1)
      act(() => {
        result.current.updateField('slug', 'demo')
        result.current.updateField('label', 'Original Agent Label')
      })
      await act(async () => {
        await result.current.handleSave({ preventDefault: jest.fn() } as unknown as React.FormEvent)
      })

      expect(apiCallOrThrowMock.mock.calls[0][1].method).toBe('POST')
      expect(replaceState).toHaveBeenCalledWith(null, '', '/backend/agents/custom.demo/edit')
      expect(result.current.effectiveMode).toBe('edit')
      expect(result.current.effectiveAgentId).toBe('custom.demo')
      expect(result.current.loading).toBe(false)
      expect(result.current.hasUnsavedChanges).toBe(false)
      expect(result.current.detail?.draft).toEqual(DETAIL.draft)
      expect(apiCallMock).toHaveBeenCalledTimes(1)

      act(() => result.current.updateField('label', 'Second edit'))
      await act(async () => {
        await result.current.handleSave({ preventDefault: jest.fn() } as unknown as React.FormEvent)
      })
      expect(apiCallOrThrowMock.mock.calls[1][0]).toBe('/api/agent_orchestrator/agent-definitions/custom.demo')
      expect(apiCallOrThrowMock.mock.calls[1][1].method).toBe('PUT')
    } finally {
      replaceState.mockRestore()
    }
  })

  describe('draft test runs', () => {
    const RUN_URL = '/api/agent_orchestrator/agents/custom.demo/run'
    const runCalls = () => apiCallMock.mock.calls.filter(([url]) => url === RUN_URL)

    async function renderEditor(run: (init: RequestInit) => Promise<unknown>) {
      setChrome({ id: 'org-1', name: 'Acme Corp' })
      apiCallMock.mockImplementation(async (url: string, init: RequestInit) => {
        if (url === RUN_URL) return run(init)
        return respond(url.includes('/catalog') ? CATALOG : DETAIL)
      })
      const { result } = renderHook(() => useAgentDefinitionEditor('edit', 'custom.demo'))
      await waitFor(() => expect(result.current.loading).toBe(false))
      return result
    }

    it('runs a clean draft without saving it', async () => {
      const result = await renderEditor(async () => respond({ kind: 'research', data: { summary: 'ok' }, runId: 'run-1' }))
      await act(async () => { await result.current.handleSaveAndTest() })
      expect(apiCallOrThrowMock).not.toHaveBeenCalled()
      expect(JSON.parse(runCalls()[0][1].body as string)).toEqual({
        input: {},
        lifecycle: 'draft',
        clientRunId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      })
      expect(result.current.testState).toMatchObject({
        phase: 'done',
        result: { runId: 'run-1', kind: 'research', data: { summary: 'ok' }, savedFirst: false },
      })
    })

    it('submits draft runs through the mutation guard and honors a rejected guard', async () => {
      const result = await renderEditor(async () => respond({ kind: 'research', data: {}, runId: 'guarded-run' }))
      mockRunMutation.mockRejectedValueOnce(new Error('Draft execution blocked'))
      await act(async () => { await result.current.handleSaveAndTest() })
      expect(runCalls()).toHaveLength(0)
      expect(result.current.testState).toEqual({ phase: 'error', message: 'Draft execution blocked' })
      expect(mockRunMutation).toHaveBeenLastCalledWith(expect.objectContaining({
        context: { retryLastMutation: expect.any(Function) },
        mutationPayload: { input: {}, lifecycle: 'draft', clientRunId: expect.any(String) },
        isCurrent: expect.any(Function),
      }))

      await act(async () => { await result.current.handleSaveAndTest() })
      expect(runCalls()).toHaveLength(1)
      expect(result.current.testState).toMatchObject({ phase: 'done', result: { runId: 'guarded-run' } })
    })

    it('saves a dirty draft first and does not run when the save fails', async () => {
      const result = await renderEditor(async () => respond({ kind: 'research', data: {}, runId: 'run-2' }))
      apiCallOrThrowMock.mockRejectedValueOnce(new Error('Save exploded'))
      act(() => {
        result.current.updateField('label', 'Dirty')
        result.current.updateField('sampleInputText', '{"dealId":"d-1"}')
      })
      await act(async () => { await result.current.handleSaveAndTest() })
      expect(runCalls()).toHaveLength(0)
      expect(result.current.testState).toEqual({ phase: 'idle' })
      expect(result.current.errorMessage).toBe('Save exploded')

      apiCallOrThrowMock.mockResolvedValue({ ok: true, result: { item: { ...DETAIL.draft, label: 'Dirty' } } })
      await act(async () => { await result.current.handleSaveAndTest() })
      expect(JSON.parse(runCalls()[0][1].body as string).input).toEqual({ dealId: 'd-1' })
      expect(result.current.testState).toMatchObject({ phase: 'done', result: { savedFirst: true } })
    })

    it('rejects invalid sample JSON before saving or running', async () => {
      const result = await renderEditor(async () => respond({}))
      act(() => result.current.updateField('sampleInputText', '{broken'))
      await act(async () => { await result.current.handleSaveAndTest() })
      expect(result.current.fieldErrors.sampleInput).toEqual(['Invalid JSON'])
      expect(apiCallOrThrowMock).not.toHaveBeenCalled()
      expect(runCalls()).toHaveLength(0)
    })

    it.each([
      { body: { error: 'Model exploded', code: 'unclassified' }, message: /Model exploded/ },
      { body: { error: 'Internal reason', code: 'agent_run_failed' }, message: /Draft test failed/ },
      { body: { error: 'Blocked', code: 'guardrail_blocked', phase: 'input', kind: 'prompt_injection' }, message: /guardrail/ },
    ])('reports the run failure $body.code', async ({ body, message }) => {
      const result = await renderEditor(async () => ({ ok: false, status: 422, result: body }))
      await act(async () => { await result.current.handleSaveAndTest() })
      expect(result.current.testState).toEqual({ phase: 'error', message: expect.stringMatching(message) })
    })

    it('does not start the run when the test is cancelled while the draft is still saving', async () => {
      const result = await renderEditor(async () => respond({ kind: 'research', data: {}, runId: 'cancelled' }))
      let finishSave: (value: unknown) => void = () => undefined
      apiCallOrThrowMock.mockImplementationOnce(() => new Promise((resolve) => { finishSave = resolve }))
      act(() => result.current.updateField('label', 'Dirty'))
      let pending!: Promise<void>
      await act(async () => { pending = result.current.handleSaveAndTest() })
      expect(result.current.testState).toEqual({ phase: 'saving' })
      act(() => result.current.handleCancelTest())
      await act(async () => {
        finishSave({ ok: true, result: { item: { ...DETAIL.draft, label: 'Dirty' } } })
        await pending
      })
      expect(runCalls()).toHaveLength(0)
      expect(result.current.testState).toEqual({ phase: 'idle' })
    })

    it('aborts the request on cancel and ignores its late result', async () => {
      let finish: (value: unknown) => void = () => undefined
      let signal: AbortSignal | null | undefined
      const result = await renderEditor((init) => {
        signal = init.signal
        return new Promise((resolve) => { finish = resolve })
      })
      let pending!: Promise<void>
      await act(async () => { pending = result.current.handleSaveAndTest() })
      expect(result.current.testState).toEqual({ phase: 'running', clientRunId: expect.any(String) })
      act(() => result.current.handleCancelTest())
      expect(signal?.aborted).toBe(true)
      await act(async () => {
        finish(respond({ kind: 'research', data: {}, runId: 'late' }))
        await pending
      })
      expect(result.current.testState).toEqual({ phase: 'idle' })
    })
  })

  it('blocks saving a proposal with an empty selected scope until actions are unrestricted', async () => {
    setChrome({ id: 'org-1', name: 'Acme Corp' })
    const outcomeSchema = buildManagedProposalSchema(
      { type: 'object', properties: { amount: { type: 'number' } }, required: ['amount'], additionalProperties: false },
      ['SEND_EMAIL'],
    )
    const proposalDraft = {
      ...DETAIL.draft!,
      resultKind: 'proposal' as const,
      agentType: 'action' as const,
      allowedActions: ['SEND_EMAIL'],
      outcomeSchema,
    }
    apiCallMock.mockImplementation(async (url: string) =>
      respond(url.includes('/catalog') ? CATALOG : { ...DETAIL, draft: proposalDraft }))
    apiCallOrThrowMock.mockResolvedValue({ ok: true, result: { item: { ...proposalDraft, allowedActions: null } } })
    const { result } = renderHook(() => useAgentDefinitionEditor('edit', 'custom.demo'))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.form.actionScopeMode).toBe('selected')

    act(() => result.current.handleAllowedActionsChange([]))
    await act(async () => {
      await result.current.handleSave({ preventDefault: jest.fn() } as unknown as React.FormEvent)
    })
    expect(apiCallOrThrowMock).not.toHaveBeenCalled()
    expect(result.current.fieldErrors.allowedActions).toHaveLength(1)

    act(() => result.current.handleActionScopeModeChange('all'))
    await act(async () => {
      await result.current.handleSave({ preventDefault: jest.fn() } as unknown as React.FormEvent)
    })
    const payload = JSON.parse(apiCallOrThrowMock.mock.calls[0][1].body as string)
    expect(payload.allowedActions).toBeNull()
    expect(payload).not.toHaveProperty('actionScopeMode')
    expect(result.current.form.actionScopeMode).toBe('all')
  })

  it('clears pendingVisualFields when resultKind, action scope/selection, or valid schema replaces the outcome schema', async () => {
    setChrome({ id: 'org-1', name: 'Acme Corp' })
    const { result } = renderHook(() => useAgentDefinitionEditor('edit', 'custom.demo'))
    await waitFor(() => expect(result.current.loading).toBe(false))

    const invalidRow = [{ id: 'vf-1', name: '', type: 'string' as const, required: true, nullable: false }]

    // 1. handleResultKindChange clears pending visual fields
    act(() => result.current.setPendingVisualFields(invalidRow))
    expect(result.current.visualFieldsValid).toBe(false)
    act(() => result.current.handleResultKindChange('proposal'))
    expect(result.current.pendingVisualFields).toBeNull()
    expect(result.current.visualFieldsValid).toBe(true)

    // 2. handleAllowedActionsChange clears pending visual fields on proposal agents
    act(() => result.current.setPendingVisualFields(invalidRow))
    expect(result.current.visualFieldsValid).toBe(false)
    act(() => result.current.handleAllowedActionsChange(['SEND_EMAIL']))
    expect(result.current.pendingVisualFields).toBeNull()

    // 3. handleActionScopeModeChange('all') clears pending visual fields on proposal agents
    act(() => result.current.setPendingVisualFields(invalidRow))
    expect(result.current.visualFieldsValid).toBe(false)
    act(() => result.current.handleActionScopeModeChange('all'))
    expect(result.current.pendingVisualFields).toBeNull()

    // 4. updateOutcomeSchema (valid JSON edit) clears pending visual fields
    act(() => result.current.setPendingVisualFields(invalidRow))
    expect(result.current.visualFieldsValid).toBe(false)
    act(() => result.current.updateOutcomeSchema(DETAIL.draft!.outcomeSchema))
    expect(result.current.pendingVisualFields).toBeNull()
  })

  it('rejects non-object JSON sampleInput on Save draft and clears inline test state on organization switch', async () => {
    setChrome({ id: 'org-1', name: 'Acme Corp' })
    const { result, rerender } = renderHook(() => useAgentDefinitionEditor('edit', 'custom.demo'))
    await waitFor(() => expect(result.current.loading).toBe(false))

    // Non-object JSON sampleInput is rejected consistently with SampleInputInspector
    act(() => {
      result.current.updateField('sampleInputText', '[1, 2, 3]')
    })
    await act(async () => {
      await result.current.handleSave({ preventDefault: jest.fn() } as unknown as React.FormEvent)
    })
    expect(apiCallOrThrowMock).not.toHaveBeenCalled()
    expect(result.current.fieldErrors.sampleInput).toBeDefined()

    // Fix sampleInput and run an inline draft test that remains in flight during an org switch
    act(() => {
      result.current.updateField('sampleInputText', '{"dealId":"d-1"}')
    })
    let capturedSignal: AbortSignal | undefined
    let resolveRun!: (value: unknown) => void
    apiCallOrThrowMock.mockResolvedValueOnce({ ok: true, status: 200, result: { item: DETAIL.draft } })
    apiCallMock.mockImplementation((url: string, init?: { signal?: AbortSignal }) => {
      if (url.includes('/run')) {
        capturedSignal = init?.signal
        return new Promise((resolve) => {
          resolveRun = resolve
        })
      }
      if (url.includes('/catalog')) return Promise.resolve(respond(CATALOG))
      return Promise.resolve(respond(DETAIL))
    })

    let testPromise!: Promise<void>
    act(() => {
      testPromise = result.current.handleSaveAndTest()
    })
    await waitFor(() => expect(result.current.testState.phase).toBe('running'))
    expect(capturedSignal?.aborted).toBe(false)

    // Switch organization -> in-flight test is aborted and testState resets to idle
    useOrganizationScopeVersionMock.mockReturnValue(2)
    setChrome({ id: 'org-2', name: 'Beta Corp' })
    rerender()
    await waitFor(() => expect(result.current.testState.phase).toBe('idle'))
    expect(capturedSignal?.aborted).toBe(true)

    resolveRun(respond({ runId: 'stale-run-org-1', kind: 'research', output: { summary: 'Org 1 leak' } }))
    await act(async () => {
      await testPromise
    })
    expect(result.current.testState.phase).toBe('idle')
  })
})

describe('attachment form mapping', () => {
  const MIB = 1024 * 1024

  it('round-trips stored limits without changing their byte values', () => {
    const attachmentLimits = {
      maxCount: 2,
      maxImageBytes: 5_000_000,
      maxPdfBytes: 1000,
      maxTextBytes: 1500,
      maxTextChars: 900,
      maxTotalBytes: 20 * MIB,
    }
    const form = recordToForm({
      ...DETAIL.draft!,
      acceptedMediaTypes: ['image', 'pdf', 'file'],
      attachmentLimits,
    })
    expect(form.attachmentMaxTotalMb).toBe('20')
    expect(serializeEditorPayload('edit', form, null)).toMatchObject({
      acceptedMediaTypes: ['image', 'pdf', 'file'],
      attachmentLimits,
    })
  })

  it('serializes only the limits of enabled media types', () => {
    const form = {
      ...initialCreateForm(),
      attachmentMaxCount: '3',
      attachmentMaxImageMb: '999',
      attachmentMaxPdfMb: '2',
      attachmentMaxTextKb: '999999',
      attachmentMaxTextChars: '10',
    }
    expect(serializeEditorPayload('edit', { ...form, acceptedMediaTypes: ['pdf'] }, null).attachmentLimits).toEqual({
      maxCount: 3,
      maxPdfBytes: 2 * MIB,
    })
    expect(serializeEditorPayload('edit', form, null)).toMatchObject({ acceptedMediaTypes: null, attachmentLimits: null })
  })

  it.each([['0', 0], ['-1', -MIB]])('sends the invalid size %s to server validation instead of dropping it', (raw, bytes) => {
    const form = { ...initialCreateForm(), acceptedMediaTypes: ['image' as const], attachmentMaxImageMb: raw }
    expect(serializeEditorPayload('edit', form, null).attachmentLimits).toEqual({ maxImageBytes: bytes })
  })
})
