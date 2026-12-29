/** @jest-environment jsdom */

import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { apiCallOrThrow, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import TodoWidgetClient from '../todos/widget.client'
import polish from '../../../i18n/pl.json'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: jest.fn(),
  readApiResultOrThrow: jest.fn(),
}))

function renderWidget() {
  return render(
    <I18nProvider locale="pl" dict={polish}>
      <TodoWidgetClient mode="view" settings={{ pageSize: 5, showCompleted: true }}
        layout={{ id: 'todo-widget', widgetId: 'example.todo', order: 0, priority: 0, size: 'sm' }}
        context={{ userId: 'test-user' }} onSettingsChange={jest.fn()} refreshToken={0} />
    </I18nProvider>,
  )
}

describe('dashboard todo creation', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(readApiResultOrThrow).mockResolvedValue({ items: [] })
  })

  it.each(['Enter', 'click'] as const)('preserves %s submission and pending state', async (submission) => {
    let complete: () => void = () => { throw new Error('[internal] creation not started') }
    jest.mocked(apiCallOrThrow).mockImplementation(() => new Promise<void>((resolve) => { complete = resolve }))
    renderWidget()
    const input = screen.getByRole('textbox')
    const button = screen.getByRole('button', { name: polish['example.widgets.todo.actions.add'] })
    await waitFor(() => expect(readApiResultOrThrow).toHaveBeenCalledTimes(1))
    expect(button).toBeDisabled()
    fireEvent.change(input, { target: { value: '  Narrow card task  ' } })
    expect(button).toBeEnabled()
    if (submission === 'Enter') fireEvent.keyDown(input, { key: 'Enter' })
    else fireEvent.click(button)
    expect(apiCallOrThrow).toHaveBeenCalledWith('/api/example/todos', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ title: 'Narrow card task' }),
    }), expect.any(Object))
    expect(input).toBeDisabled()
    expect(button).toBeDisabled()
    expect(button).toHaveTextContent(polish['example.widgets.todo.actions.adding'])
    await act(async () => { complete() })
    await waitFor(() => expect(readApiResultOrThrow).toHaveBeenCalledTimes(2))
    expect(input).toHaveValue('')
    expect(input).toBeEnabled()
    expect(button).toBeDisabled()
    expect(button).toHaveTextContent(polish['example.widgets.todo.actions.add'])
  })
})
