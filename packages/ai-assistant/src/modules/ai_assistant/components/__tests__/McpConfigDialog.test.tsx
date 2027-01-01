/** @jest-environment jsdom */
import * as React from 'react'
import { act, fireEvent, screen } from '@testing-library/react'
import { z } from 'zod'
import { registerComponentOverrides } from '@open-mercato/shared/modules/widgets/component-registry'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import en from '../../i18n/en.json'
import McpConfigDialog, { MCP_SUDO_CHALLENGE_COMPONENT_ID, type McpSudoChallengeProps } from '../McpConfigDialog'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))

const dict = en as Record<string, string>
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
const writeText = jest.fn<Promise<void>, [string]>()
const copyConfig = () => screen.getByRole('button', { name: dict['ai_assistant.mcp.copyConfig'] })
let activeSudoProps: McpSudoChallengeProps | null = null
let unmountDialog: () => void = () => undefined

function SudoChallengeFixture(props: McpSudoChallengeProps) {
  if (!props.open) return null
  activeSudoProps = props
  return (
    <div role="dialog" aria-label="Enterprise step-up fixture">
      <button onClick={() => props.onResolve({ sudoToken: 'sudo_verified', expiresAt: '2099-01-01T00:00:00.000Z' })}>
        Complete step-up fixture
      </button>
      <button onClick={() => props.onResolve(null)}>Cancel step-up fixture</button>
    </div>
  )
}


beforeEach(() => {
  jest.mocked(apiCall).mockReset()
  activeSudoProps = null
  registerComponentOverrides([{
    target: { componentId: MCP_SUDO_CHALLENGE_COMPONENT_ID },
    priority: 50,
    replacement: SudoChallengeFixture as React.ComponentType<unknown>,
    propsSchema: z.object({}).passthrough(),
  }])
  writeText.mockReset().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  unmountDialog = renderWithProviders(<McpConfigDialog open onOpenChange={jest.fn()} mcpUrl="https://example.test" />, { dict }).unmount
})

afterEach(() => {
  registerComponentOverrides([])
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

it.each(['totp', 'otp_email', 'passkey'])('delegates %s to the registered step-up UI and retries with the returned bound token', async (methodType) => {
  const apiCallMock = jest.mocked(apiCall)
  const methods = [{
    type: methodType,
    label: methodType,
    icon: 'Shield',
    components: { challenge: `section:security.mfa.${methodType}.challenge` },
  }]
  apiCallMock
    .mockResolvedValueOnce({ ok: false, status: 403, result: { error: 'sudo_required', targetIdentifier: 'api_keys.create' } } as never)
    .mockResolvedValueOnce({ ok: true, status: 200, result: {
      required: true,
      sessionId: '2712bb21-53bf-4d34-a397-f0e403645976',
      method: 'mfa',
      availableMfaMethods: methods,
    } } as never)
    .mockResolvedValueOnce({ ok: true, status: 200, result: { secret: 'omk_passwordless_sudo_key' } } as never)

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: dict['ai_assistant.mcp.generateApiKey'] })) })
  expect(activeSudoProps?.challenge).toEqual({
    sessionId: '2712bb21-53bf-4d34-a397-f0e403645976',
    targetIdentifier: 'api_keys.create',
    method: 'mfa',
    availableMfaMethods: methods,
  })
  expect(apiCallMock).toHaveBeenNthCalledWith(2, '/api/security/sudo', expect.objectContaining({
    body: JSON.stringify({ targetIdentifier: 'api_keys.create' }),
  }))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Complete step-up fixture' })) })
  expect(apiCallMock).toHaveBeenCalledTimes(3)
  expect(apiCallMock).toHaveBeenNthCalledWith(3, '/api/ai_assistant/mcp-key', expect.objectContaining({
    method: 'POST',
    headers: expect.objectContaining({ 'x-sudo-token': 'sudo_verified' }),
  }))
  expect(screen.getAllByText(/omk_passwordless/).length).toBeGreaterThanOrEqual(1)
})

it('cancels the step-up without issuing a key and ignores a late completion', async () => {
  const apiCallMock = jest.mocked(apiCall)
  apiCallMock
    .mockResolvedValueOnce({ ok: false, status: 403, result: { error: 'sudo_required', targetIdentifier: 'api_keys.create' } } as never)
    .mockResolvedValueOnce({ ok: true, status: 200, result: {
      required: true,
      sessionId: '2712bb21-53bf-4d34-a397-f0e403645976',
      method: 'mfa',
      availableMfaMethods: [{ type: 'totp', label: 'Authenticator', icon: 'Shield' }],
    } } as never)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: dict['ai_assistant.mcp.generateApiKey'] })) })
  const resolveLate = activeSudoProps?.onResolve
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel step-up fixture' })) })
  expect(screen.getByText(dict['ai_assistant.mcp.error.sudoCancelled'])).toBeTruthy()
  await act(async () => { resolveLate?.({ sudoToken: 'late_token', expiresAt: '2099-01-01T00:00:00.000Z' }) })
  expect(apiCallMock).toHaveBeenCalledTimes(2)
})

it('fails closed when the optional step-up UI is unavailable', async () => {
  unmountDialog()
  registerComponentOverrides([])
  unmountDialog = renderWithProviders(<McpConfigDialog open onOpenChange={jest.fn()} mcpUrl="https://example.test" />, { dict }).unmount
  const apiCallMock = jest.mocked(apiCall)
  apiCallMock
    .mockResolvedValueOnce({ ok: false, status: 403, result: { error: 'sudo_required', targetIdentifier: 'api_keys.create' } } as never)
    .mockResolvedValueOnce({ ok: true, status: 200, result: {
      required: true,
      sessionId: '2712bb21-53bf-4d34-a397-f0e403645976',
      method: 'mfa',
      availableMfaMethods: [],
    } } as never)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: dict['ai_assistant.mcp.generateApiKey'] })) })
  expect(screen.getByText(dict['ai_assistant.mcp.error.sudoFailed'])).toBeTruthy()
  expect(apiCallMock).toHaveBeenCalledTimes(2)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: dict['ai_assistant.mcp.sudoCancel'] })) })
  expect(apiCallMock).toHaveBeenCalledTimes(2)
})

it('does not retry key creation when the configured step-up target refuses a challenge', async () => {
  const apiCallMock = jest.mocked(apiCall)
  apiCallMock
    .mockResolvedValueOnce({ ok: false, status: 403, result: { error: 'sudo_required', targetIdentifier: 'api_keys.create' } } as never)
    .mockResolvedValueOnce({ ok: true, status: 200, result: { required: false } } as never)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: dict['ai_assistant.mcp.generateApiKey'] })) })
  expect(screen.getByText(dict['ai_assistant.mcp.error.failed'])).toBeTruthy()
  expect(apiCallMock).toHaveBeenCalledTimes(2)
})

it('aborts pending key creation on close after completing the step-up', async () => {
  const apiCallMock = jest.mocked(apiCall)
  let capturedSignal: AbortSignal | undefined
  let resolveKey: ((result: unknown) => void) | null = null
  apiCallMock
    .mockResolvedValueOnce({ ok: false, status: 403, result: { error: 'sudo_required', targetIdentifier: 'api_keys.create' } } as never)
    .mockResolvedValueOnce({ ok: true, status: 200, result: {
      required: true,
      sessionId: '2712bb21-53bf-4d34-a397-f0e403645976',
      method: 'mfa',
      availableMfaMethods: [],
    } } as never)
    .mockImplementationOnce((_url, init) => {
      capturedSignal = init?.signal ?? undefined
      return new Promise((resolve) => { resolveKey = resolve }) as never
    })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: dict['ai_assistant.mcp.generateApiKey'] })) })
  act(() => { fireEvent.click(screen.getByRole('button', { name: 'Complete step-up fixture' })) })
  expect(capturedSignal?.aborted).toBe(false)
  await act(async () => {
    const closeButtons = screen.getAllByRole('button', { name: dict['ai_assistant.mcp.close'] })
    fireEvent.click(closeButtons[closeButtons.length - 1]!)
    resolveKey?.({ ok: false, status: 0, result: null })
  })
  expect(capturedSignal?.aborted).toBe(true)
})

it('ignores a verification callback from an unmounted MCP dialog', async () => {
  const apiCallMock = jest.mocked(apiCall)
  apiCallMock
    .mockResolvedValueOnce({ ok: false, status: 403, result: { error: 'sudo_required', targetIdentifier: 'api_keys.create' } } as never)
    .mockResolvedValueOnce({ ok: true, status: 200, result: {
      required: true,
      sessionId: '2712bb21-53bf-4d34-a397-f0e403645976',
      method: 'mfa',
      availableMfaMethods: [],
    } } as never)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: dict['ai_assistant.mcp.generateApiKey'] })) })
  const resolveLate = activeSudoProps?.onResolve
  unmountDialog()
  await act(async () => { resolveLate?.({ sudoToken: 'late_token', expiresAt: '2099-01-01T00:00:00.000Z' }) })
  expect(apiCallMock).toHaveBeenCalledTimes(2)
})
