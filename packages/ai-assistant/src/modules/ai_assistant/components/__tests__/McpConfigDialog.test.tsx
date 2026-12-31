/** @jest-environment jsdom */
import * as React from 'react'
import { act, fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import en from '../../i18n/en.json'
import McpConfigDialog from '../McpConfigDialog'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))

const dict = en as Record<string, string>
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
const writeText = jest.fn<Promise<void>, [string]>()
const copyConfig = () => screen.getByRole('button', { name: dict['ai_assistant.mcp.copyConfig'] })

beforeEach(() => {
  jest.mocked(apiCall).mockReset()
  writeText.mockReset().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  renderWithProviders(<McpConfigDialog open onOpenChange={jest.fn()} mcpUrl="https://example.test" />, { dict })
})

afterEach(() => {
  if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard)
  else Reflect.deleteProperty(navigator, 'clipboard')
})

it('copies the displayed template without generating a key first', async () => {
  const template = screen.getByRole('dialog').querySelector('pre')?.textContent
  expect(template).toContain('https://example.test/mcp')
  await act(async () => { fireEvent.click(copyConfig()) })
  expect(writeText).toHaveBeenCalledTimes(1)
  expect(writeText).toHaveBeenCalledWith(template)
  expect(apiCall).not.toHaveBeenCalled()
  expect(screen.getByText(dict['ai_assistant.mcp.copied'])).toBeTruthy()
})

it('reports a clipboard refusal and clears the error after a successful retry', async () => {
  writeText.mockRejectedValueOnce(new Error('Clipboard unavailable'))
  await act(async () => { fireEvent.click(copyConfig()) })
  expect(screen.getByText(dict['ai_assistant.credentials.copyFailed'])).toBeTruthy()
  await act(async () => { fireEvent.click(copyConfig()) })
  expect(writeText).toHaveBeenCalledTimes(2)
  expect(screen.queryByText(dict['ai_assistant.credentials.copyFailed'])).toBeNull()
  expect(screen.getByText(dict['ai_assistant.mcp.copied'])).toBeTruthy()
})

it.each([{ ctrlKey: true }, { metaKey: true }])('generates one password-confirmed key with the dialog shortcut %j', async (modifiers) => {
  const apiCallMock = jest.mocked(apiCall)
  apiCallMock.mockResolvedValue({ ok: true, result: { secret: 'omk_synthetic_shortcut_key' } } as never)
  fireEvent.change(screen.getByLabelText(dict['ai_assistant.mcp.passwordLabel']), { target: { value: 'SyntheticConfirmPassword!' } })

  await act(async () => {
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter', ...modifiers })
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter', repeat: true, ...modifiers })
  })

  expect(apiCallMock).toHaveBeenCalledTimes(1)
  expect(apiCallMock).toHaveBeenCalledWith('/api/ai_assistant/mcp-key', expect.objectContaining({
    method: 'POST',
    body: expect.stringContaining('"password":"SyntheticConfirmPassword!"'),
  }))
  expect((screen.getByLabelText(dict['ai_assistant.mcp.passwordLabel']) as HTMLInputElement).value).toBe('')
})
