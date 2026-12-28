/** @jest-environment jsdom */
import { act, fireEvent, renderHook } from '@testing-library/react'
import { apiFetch } from '@open-mercato/ui/backend/utils/api'
import { useCommandPalette } from '../useCommandPalette'

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({ useOrganizationScopeVersion: () => 1 }))
jest.mock('@open-mercato/ui/backend/utils/api', () => ({ apiFetch: jest.fn() }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))
jest.mock('../useAiAssistantVisibility', () => ({ useAiAssistantVisibility: () => ({ isEnabled: true }) }))
jest.mock('../useMcpTools', () => {
  const tools = { tools: [], isLoading: false, executeTool: jest.fn() }
  return { useMcpTools: () => tools }
})
jest.mock('../useRecentActions', () => ({ useRecentActions: () => ({ recentActions: [] }) }))
jest.mock('../useRecentTools', () => ({ useRecentTools: () => ({ recentTools: [] }) }))

it.each([
  { name: 'Ctrl+J', key: 'j', ctrlKey: true, remainsOpen: false },
  { name: 'Escape', key: 'Escape', ctrlKey: false, remainsOpen: true },
])('$name ends a pending chat and releases the input', async ({ key, ctrlKey, remainsOpen }) => {
  let finish!: () => void
  let signal: AbortSignal | null | undefined
  jest.mocked(apiFetch).mockImplementationOnce((_url, options) => {
    signal = options?.signal
    return new Promise<Response>((_resolve, reject) => {
      finish = () => reject(new DOMException('Stopped', 'AbortError'))
    })
  })

  const { result } = renderHook(() => useCommandPalette({ pageContext: null }))
  const toggle = () => fireEvent.keyDown(document.body, { key: 'j', ctrlKey: true })
  toggle()
  let sending!: Promise<void>
  act(() => { sending = result.current.sendMessage('test prompt') })
  expect(result.current.state.isStreaming).toBe(true)
  fireEvent.keyDown(document.body, { key, ctrlKey })
  expect(signal?.aborted).toBe(true)
  await act(async () => {
    finish()
    await sending
  })
  expect(result.current.state).toMatchObject({ isOpen: remainsOpen, phase: 'idle', isStreaming: false })
  expect(result.current.messages).toEqual([])
  if (!remainsOpen) toggle()
  expect(result.current.state).toMatchObject({ isOpen: true, isStreaming: false })
})
