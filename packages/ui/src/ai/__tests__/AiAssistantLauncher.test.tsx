/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '../../backend/utils/apiCall'
import { AiAssistantLauncher, AI_ASSISTANT_LAUNCHER_OPEN_EVENT } from '../AiAssistantLauncher'
import { useAiAssistantAvailable } from '../useAiAssistantAvailable'

let mockSearch = ''
const mockRouterReplace = jest.fn()

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockRouterReplace }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(mockSearch),
}))

jest.mock('../AiChat', () => ({
  AiChat: ({ agent, conversationId }: { agent?: string; conversationId?: string }) => (
    <div
      data-testid="mock-ai-chat"
      data-agent-id={agent ?? ''}
      data-conversation-id={conversationId ?? ''}
    />
  ),
}))

jest.mock('../../backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

jest.mock('../useAiAssistantAvailable', () => ({
  useAiAssistantAvailable: jest.fn(() => true),
}))

const apiCallMock = apiCall as unknown as jest.Mock
const aiAvailableMock = useAiAssistantAvailable as jest.MockedFunction<typeof useAiAssistantAvailable>

describe('<AiAssistantLauncher>', () => {
  beforeEach(() => {
    mockSearch = ''
    mockRouterReplace.mockReset()
    apiCallMock.mockReset()
    aiAvailableMock.mockReset()
    aiAvailableMock.mockReturnValue(true)
    apiCallMock.mockImplementation(async (url: string) => {
      if (url === '/api/ai_assistant/health') {
        return { ok: true, result: { healthy: true } }
      }
      if (url === '/api/ai_assistant/ai/agents') {
        return {
          ok: true,
          result: {
            aiConfigured: true,
            agents: [
              {
                id: 'catalog.catalog_assistant',
                label: 'Catalog Assistant',
                description: 'Explore catalog data',
                mutationPolicy: 'read-only',
              },
            ],
          },
        }
      }
      throw new Error(`Unexpected apiCall: ${url}`)
    })
  })

  it('opens the assistants picker when the global launcher event is dispatched', async () => {
    renderWithProviders(<AiAssistantLauncher />)

    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: 'Open AI assistant' }).length).toBeGreaterThan(0)
    })

    act(() => {
      window.dispatchEvent(new CustomEvent(AI_ASSISTANT_LAUNCHER_OPEN_EVENT))
    })

    expect(await screen.findByRole('dialog', { name: 'AI assistants' })).toBeInTheDocument()
    expect(screen.getByText('Catalog Assistant')).toBeInTheDocument()
  }, 60_000)

  it('leaves out only the agents the chat transport cannot run', async () => {
    apiCallMock.mockImplementation(async (url: string) => {
      if (url === '/api/ai_assistant/health') {
        return { ok: true, result: { healthy: true } }
      }
      if (url === '/api/ai_assistant/ai/agents') {
        return {
          ok: true,
          result: {
            aiConfigured: true,
            agents: [
              { id: 'catalog.catalog_assistant', label: 'Catalog Assistant', executionMode: 'chat', hasOutputSchema: false },
              { id: 'customers.account_assistant', label: 'Account Assistant' },
              { id: 'partner.object_chat', label: 'Object agent without output', executionMode: 'object', hasOutputSchema: false },
              {
                id: 'customers.email_thread_summarizer',
                label: 'Email thread summarizer',
                executionMode: 'object',
                hasOutputSchema: true,
              },
            ],
          },
        }
      }
      throw new Error(`Unexpected apiCall: ${url}`)
    })

    renderWithProviders(<AiAssistantLauncher />)

    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: 'Open AI assistant' }).length).toBeGreaterThan(0)
    })

    act(() => {
      window.dispatchEvent(new CustomEvent(AI_ASSISTANT_LAUNCHER_OPEN_EVENT))
    })

    expect(await screen.findByRole('dialog', { name: 'AI assistants' })).toBeInTheDocument()
    expect(screen.getByText('Catalog Assistant')).toBeInTheDocument()
    expect(screen.getByText('Account Assistant')).toBeInTheDocument()
    expect(screen.getByText('Object agent without output')).toBeInTheDocument()
    expect(screen.queryByText('Email thread summarizer')).toBeNull()
  }, 60_000)

  it('renders nothing when the caller can only reach agents the chat transport cannot run', async () => {
    apiCallMock.mockImplementation(async (url: string) => {
      if (url === '/api/ai_assistant/health') {
        return { ok: true, result: { healthy: true } }
      }
      if (url === '/api/ai_assistant/ai/agents') {
        return {
          ok: true,
          result: {
            aiConfigured: true,
            agents: [
              {
                id: 'customers.email_thread_summarizer',
                label: 'Email thread summarizer',
                executionMode: 'object',
                hasOutputSchema: true,
              },
            ],
          },
        }
      }
      throw new Error(`Unexpected apiCall: ${url}`)
    })

    renderWithProviders(<AiAssistantLauncher />)

    await waitFor(() => {
      expect(apiCallMock.mock.calls.some(([url]) => url === '/api/ai_assistant/ai/agents')).toBe(true)
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(screen.queryByRole('button', { name: 'Open AI assistant' })).toBeNull()
  }, 60_000)

  it('renders nothing and probes no endpoint when the AI assistant is unavailable', async () => {
    aiAvailableMock.mockReturnValue(false)

    const { container } = renderWithProviders(<AiAssistantLauncher />)

    expect(container.firstChild).toBeNull()

    // Give the effects a chance to run before asserting they never did.
    await act(async () => {
      await Promise.resolve()
    })

    expect(apiCallMock).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Open AI assistant' })).toBeNull()
  })

  it('ignores the global launcher shortcut event when the AI assistant is unavailable', async () => {
    aiAvailableMock.mockReturnValue(false)

    renderWithProviders(<AiAssistantLauncher />)

    act(() => {
      window.dispatchEvent(new CustomEvent(AI_ASSISTANT_LAUNCHER_OPEN_EVENT))
    })

    await act(async () => {
      await Promise.resolve()
    })

    expect(screen.queryByRole('dialog', { name: 'AI assistants' })).toBeNull()
    expect(apiCallMock).not.toHaveBeenCalled()
  })

  // The gate is fail-closed until the backend chrome payload arrives, so on an
  // enabled install the launcher always mounts unavailable first and only then
  // flips. The probes must fire on that transition, and only once.
  it('probes exactly once when the gate opens after mount', async () => {
    aiAvailableMock.mockReturnValue(false)

    const { rerender } = renderWithProviders(<AiAssistantLauncher />)

    await act(async () => {
      await Promise.resolve()
    })
    expect(apiCallMock).not.toHaveBeenCalled()

    aiAvailableMock.mockReturnValue(true)
    rerender(<AiAssistantLauncher />)

    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: 'Open AI assistant' }).length).toBeGreaterThan(0)
    })

    const agentsCalls = apiCallMock.mock.calls.filter(
      ([url]) => url === '/api/ai_assistant/ai/agents',
    )
    expect(agentsCalls).toHaveLength(1)
  }, 60_000)

  it.each([
    ['.', '.'],
    ['..', '..'],
    ['%2e', '%2e'],
    ['%2E', '%2E'],
    ['%2e%2e', '%2e%2e'],
    ['%2E%2E', '%2E%2E'],
    ['%252e%252e', '%252e%252e'],
    ['../../auth/users', encodeURIComponent('../../auth/users')],
    ['foo/bar', encodeURIComponent('foo/bar')],
    ['foo\\bar', encodeURIComponent('foo\\bar')],
    ['empty', ''],
    ['whitespace', encodeURIComponent('   ')],
  ])('rejects unsafe openAiConversation deep-link id (%s) without fetching', async (_label, rawValue) => {
    mockSearch = `openAiConversation=${rawValue}`

    renderWithProviders(<AiAssistantLauncher />)

    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: 'Open AI assistant' }).length).toBeGreaterThan(0)
    })

    await act(async () => {
      await Promise.resolve()
    })

    const conversationCalls = apiCallMock.mock.calls.filter(([url]) => {
      const value = String(url)
      return value.startsWith('/api/ai_assistant/ai/conversations') || value === '/api/ai_assistant/ai/'
    })
    expect(conversationCalls).toHaveLength(0)
  }, 60_000)

  it('fetches a valid openAiConversation deep-link id', async () => {
    const validId = '550e8400-e29b-41d4-a716-446655440000'
    mockSearch = `openAiConversation=${validId}`

    renderWithProviders(<AiAssistantLauncher />)

    await waitFor(() => {
      const conversationCalls = apiCallMock.mock.calls.filter(([url]) =>
        String(url).startsWith('/api/ai_assistant/ai/conversations/'),
      )
      expect(conversationCalls).toHaveLength(1)
    })

    const [conversationUrl] = apiCallMock.mock.calls.find(([url]) =>
      String(url).startsWith('/api/ai_assistant/ai/conversations/'),
    )!
    expect(conversationUrl).toBe(`/api/ai_assistant/ai/conversations/${validId}`)
  }, 60_000)

  it('clears a previous valid deep-link id when navigating to a dot-segment', async () => {
    const validId = 'conv-valid-1'
    mockSearch = `openAiConversation=${validId}`

    const { rerender } = renderWithProviders(<AiAssistantLauncher />)

    await waitFor(() => {
      expect(
        apiCallMock.mock.calls.some(
          ([url]) => url === `/api/ai_assistant/ai/conversations/${validId}`,
        ),
      ).toBe(true)
    })

    apiCallMock.mockClear()
    mockSearch = 'openAiConversation=..'
    rerender(<AiAssistantLauncher />)

    await act(async () => {
      await Promise.resolve()
    })

    expect(apiCallMock).not.toHaveBeenCalled()
  }, 60_000)

  it('re-fetches and reopens chat on valid -> invalid -> same-valid mounted navigation', async () => {
    const validId = 'conv-valid-reopen'
    let conversationCalls = 0
    apiCallMock.mockImplementation(async (url: string) => {
      if (url === '/api/ai_assistant/health') {
        return { ok: true, result: { healthy: true } }
      }
      if (url === '/api/ai_assistant/ai/agents') {
        return {
          ok: true,
          result: {
            aiConfigured: true,
            agents: [
              {
                id: 'catalog.catalog_assistant',
                label: 'Catalog Assistant',
                description: 'Explore catalog data',
                mutationPolicy: 'read-only',
              },
            ],
          },
        }
      }
      if (url === `/api/ai_assistant/ai/conversations/${validId}`) {
        conversationCalls += 1
        // First lookup fails (e.g. transient 403/404) so chat stays closed while
        // deepLinkHandledRef still holds validId; second lookup succeeds and opens chat.
        if (conversationCalls === 1) {
          return { ok: false, status: 403, result: null }
        }
        return {
          ok: true,
          result: { conversation: { agentId: 'catalog.catalog_assistant' } },
        }
      }
      throw new Error(`Unexpected apiCall: ${url}`)
    })

    mockSearch = `openAiConversation=${validId}`
    const { rerender } = renderWithProviders(<AiAssistantLauncher />)

    await waitFor(() => {
      expect(conversationCalls).toBe(1)
    })
    expect(screen.queryByTestId('mock-ai-chat')).toBeNull()

    // Navigate to an invalid dot-segment while staying mounted: must NOT fetch,
    // and must clear deepLinkHandledRef so returning to validId works.
    apiCallMock.mockClear()
    mockSearch = 'openAiConversation=..'
    rerender(<AiAssistantLauncher />)

    await act(async () => {
      await Promise.resolve()
    })
    expect(apiCallMock).not.toHaveBeenCalled()

    // Navigate back to the same valid ID on the same mounted launcher.
    mockSearch = `openAiConversation=${validId}`
    rerender(<AiAssistantLauncher />)

    await waitFor(() => {
      expect(conversationCalls).toBe(2)
    })
    expect(await screen.findByTestId('mock-ai-chat')).toBeInTheDocument()
    expect(mockRouterReplace).toHaveBeenCalledWith('/', { scroll: false })
  }, 60_000)

  it('clears handled state on empty ?openAiConversation= so returning to the same valid id re-fetches', async () => {
    const validId = 'conv-valid-empty-nav'
    let conversationCalls = 0
    apiCallMock.mockImplementation(async (url: string) => {
      if (url === '/api/ai_assistant/health') {
        return { ok: true, result: { healthy: true } }
      }
      if (url === '/api/ai_assistant/ai/agents') {
        return {
          ok: true,
          result: {
            aiConfigured: true,
            agents: [
              {
                id: 'catalog.catalog_assistant',
                label: 'Catalog Assistant',
                description: 'Explore catalog data',
                mutationPolicy: 'read-only',
              },
            ],
          },
        }
      }
      if (url === `/api/ai_assistant/ai/conversations/${validId}`) {
        conversationCalls += 1
        return {
          ok: true,
          result: { conversation: { agentId: 'catalog.catalog_assistant' } },
        }
      }
      throw new Error(`Unexpected apiCall: ${url}`)
    })

    mockSearch = `openAiConversation=${validId}`
    const { rerender } = renderWithProviders(<AiAssistantLauncher />)

    await waitFor(() => {
      expect(conversationCalls).toBe(1)
    })

    apiCallMock.mockClear()
    mockSearch = 'openAiConversation='
    rerender(<AiAssistantLauncher />)

    await act(async () => {
      await Promise.resolve()
    })
    expect(apiCallMock).not.toHaveBeenCalled()

    mockSearch = `openAiConversation=${validId}`
    rerender(<AiAssistantLauncher />)

    await waitFor(() => {
      expect(conversationCalls).toBe(2)
    })
  }, 60_000)

  it('hides showInLauncher: false agents from the picker while keeping visible agents', async () => {
    apiCallMock.mockImplementation(async (url: string) => {
      if (url === '/api/ai_assistant/health') {
        return { ok: true, result: { healthy: true } }
      }
      if (url === '/api/ai_assistant/ai/agents') {
        return {
          ok: true,
          result: {
            aiConfigured: true,
            agents: [
              { id: 'catalog.catalog_assistant', label: 'Catalog Assistant', showInLauncher: true },
              { id: 'agent_orchestrator.author', label: 'Agent authoring assistant', showInLauncher: false },
            ],
          },
        }
      }
      throw new Error(`Unexpected apiCall: ${url}`)
    })

    renderWithProviders(<AiAssistantLauncher />)

    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: 'Open AI assistant' }).length).toBeGreaterThan(0)
    })

    act(() => {
      window.dispatchEvent(new CustomEvent(AI_ASSISTANT_LAUNCHER_OPEN_EVENT))
    })

    expect(await screen.findByRole('dialog', { name: 'AI assistants' })).toBeInTheDocument()
    expect(screen.getByText('Catalog Assistant')).toBeInTheDocument()
    expect(screen.queryByText('Agent authoring assistant')).toBeNull()
  }, 60_000)

  it('ignores AI_ASSISTANT_LAUNCHER_OPEN_EVENT and hides trigger when only showInLauncher: false agents exist', async () => {
    apiCallMock.mockImplementation(async (url: string) => {
      if (url === '/api/ai_assistant/health') {
        return { ok: true, result: { healthy: true } }
      }
      if (url === '/api/ai_assistant/ai/agents') {
        return {
          ok: true,
          result: {
            aiConfigured: true,
            agents: [
              { id: 'agent_orchestrator.author', label: 'Agent authoring assistant', showInLauncher: false },
            ],
          },
        }
      }
      throw new Error(`Unexpected apiCall: ${url}`)
    })

    renderWithProviders(<AiAssistantLauncher />)

    await waitFor(() => {
      expect(apiCallMock.mock.calls.some(([url]) => url === '/api/ai_assistant/ai/agents')).toBe(true)
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(screen.queryByRole('button', { name: 'Open AI assistant' })).toBeNull()

    act(() => {
      window.dispatchEvent(new CustomEvent(AI_ASSISTANT_LAUNCHER_OPEN_EVENT))
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(screen.queryByRole('dialog', { name: 'AI assistants' })).toBeNull()
  }, 60_000)

  it('opens an exact openAiConversation deep link for a showInLauncher: false agent even when pickerAgents is empty', async () => {
    const deepLinkId = 'conv-hidden-agent-1'
    apiCallMock.mockImplementation(async (url: string) => {
      if (url === '/api/ai_assistant/health') {
        return { ok: true, result: { healthy: true } }
      }
      if (url === '/api/ai_assistant/ai/agents') {
        return {
          ok: true,
          result: {
            aiConfigured: true,
            agents: [
              { id: 'agent_orchestrator.author', label: 'Agent authoring assistant', showInLauncher: false },
            ],
          },
        }
      }
      if (url === `/api/ai_assistant/ai/conversations/${deepLinkId}`) {
        return {
          ok: true,
          result: { conversation: { agentId: 'agent_orchestrator.author' } },
        }
      }
      throw new Error(`Unexpected apiCall: ${url}`)
    })

    mockSearch = `openAiConversation=${deepLinkId}`
    renderWithProviders(<AiAssistantLauncher />)

    const chat = await screen.findByTestId('mock-ai-chat')
    expect(chat).toHaveAttribute('data-agent-id', 'agent_orchestrator.author')
    expect(chat).toHaveAttribute('data-conversation-id', deepLinkId)
    expect(screen.queryByRole('button', { name: 'Open AI assistant' })).toBeNull()
  }, 60_000)

  it('falls back to pickerAgents[0] on a deep-link miss and never opens a hidden agent when pickerAgents is empty', async () => {
    const missId = 'conv-miss-1'
    apiCallMock.mockImplementation(async (url: string) => {
      if (url === '/api/ai_assistant/health') {
        return { ok: true, result: { healthy: true } }
      }
      if (url === '/api/ai_assistant/ai/agents') {
        return {
          ok: true,
          result: {
            aiConfigured: true,
            agents: [
              { id: 'agent_orchestrator.author', label: 'Agent authoring assistant', showInLauncher: false },
              { id: 'catalog.catalog_assistant', label: 'Catalog Assistant', showInLauncher: true },
            ],
          },
        }
      }
      if (url === `/api/ai_assistant/ai/conversations/${missId}`) {
        return {
          ok: true,
          result: { conversation: { agentId: 'deleted.agent' } },
        }
      }
      throw new Error(`Unexpected apiCall: ${url}`)
    })

    mockSearch = `openAiConversation=${missId}`
    const { unmount } = renderWithProviders(<AiAssistantLauncher />)

    const chat = await screen.findByTestId('mock-ai-chat')
    expect(chat).toHaveAttribute('data-agent-id', 'catalog.catalog_assistant')
    unmount()

    // Now with ONLY a hidden agent: a deep-link miss must be a no-op (never open hidden agent).
    const missEmptyId = 'conv-miss-empty'
    apiCallMock.mockImplementation(async (url: string) => {
      if (url === '/api/ai_assistant/health') {
        return { ok: true, result: { healthy: true } }
      }
      if (url === '/api/ai_assistant/ai/agents') {
        return {
          ok: true,
          result: {
            aiConfigured: true,
            agents: [
              { id: 'agent_orchestrator.author', label: 'Agent authoring assistant', showInLauncher: false },
            ],
          },
        }
      }
      if (url === `/api/ai_assistant/ai/conversations/${missEmptyId}`) {
        return {
          ok: true,
          result: { conversation: { agentId: 'deleted.agent' } },
        }
      }
      throw new Error(`Unexpected apiCall: ${url}`)
    })

    mockSearch = `openAiConversation=${missEmptyId}`
    renderWithProviders(<AiAssistantLauncher />)

    await waitFor(() => {
      expect(
        apiCallMock.mock.calls.some(
          ([url]) => url === `/api/ai_assistant/ai/conversations/${missEmptyId}`,
        ),
      ).toBe(true)
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(screen.queryByTestId('mock-ai-chat')).toBeNull()
  }, 60_000)
})
