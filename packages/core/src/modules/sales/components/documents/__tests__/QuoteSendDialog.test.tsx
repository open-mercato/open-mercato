/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QuoteSendDialog } from '../QuoteSendDialog'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, unknown>) =>
    fallback.replace(/\{(\w+)\}/g, (_match, key: string) => String(params?.[key] ?? '')),
}))

function Parent({ initialCc = [], onRender = () => {} }: { initialCc?: string[]; onRender?: () => void }) {
  onRender()
  const [open, setOpen] = React.useState(true)
  const [days, setDays] = React.useState(14)
  const [sent, setSent] = React.useState<string[]>([])
  return <>
    <QuoteSendDialog open={open} onOpenChange={setOpen} initialCc={initialCc} contactEmail="customer@example.test" sending={false}
      validForDays={days} defaultQuoteValidityDays={14} setValidForDays={setDays} onSend={async (cc) => { setSent(cc) }} />
    <output data-testid="sent">{sent.join(';')}</output>
    <button type="button" onClick={() => setOpen(true)}>reopen</button>
  </>
}

it('keeps rapid controlled CC updates local and submits both chips and the intact pending address', async () => {
  const consoleError = jest.spyOn(console, 'error')
  try {
    const user = userEvent.setup({ delay: null })
    const onRender = jest.fn()
    render(<Parent onRender={onRender} />)
    const initialRenders = onRender.mock.calls.length
    const input = screen.getByLabelText('Send a copy to')
    await user.type(input, 'a-10845@example.test;b-10845@example.test;typed-10845@example.test')
    expect(screen.getAllByRole('button', { name: /^Remove / })).toHaveLength(2)
    expect(input).toHaveValue('typed-10845@example.test')
    expect(input).toHaveFocus()
    expect(onRender).toHaveBeenCalledTimes(initialRenders)
    await user.keyboard('{Control>}{Enter}{/Control}')
    expect(screen.getByTestId('sent')).toHaveTextContent('a-10845@example.test;b-10845@example.test;typed-10845@example.test')
    expect(consoleError).not.toHaveBeenCalled()
  } finally {
    consoleError.mockRestore()
  }
})

it('retains invalid pending text and blocks sending until corrected', async () => {
  const user = userEvent.setup({ delay: null })
  render(<Parent />)
  const input = screen.getByLabelText('Send a copy to')
  await user.type(input, 'not-an-email{Enter}')
  await user.click(screen.getByRole('button', { name: 'Send quote', exact: true }))
  expect(input).toHaveValue('not-an-email')
  expect(screen.getAllByRole('alert').at(-1)).toHaveTextContent('Enter a valid e-mail address')
  expect(input.closest('[data-slot="tag-input"]')).toHaveClass('[&>[data-slot=tag-input-error]]:hidden')
  expect(screen.getByTestId('sent')).toBeEmptyDOMElement()
  await user.clear(input)
  await user.type(input, 'valid@example.test')
  await user.click(screen.getByRole('button', { name: 'Send quote', exact: true }))
  expect(screen.getByTestId('sent')).toHaveTextContent('valid@example.test')
})

it('restores stored recipients with an empty draft when reopened', async () => {
  const user = userEvent.setup({ delay: null })
  render(<Parent initialCc={['stored@example.test']} />)
  await user.type(screen.getByLabelText('Send a copy to'), 'temporary@example.test;draft')
  await user.click(screen.getByRole('button', { name: 'Cancel', exact: true }))
  await user.click(screen.getByRole('button', { name: 'reopen' }))
  expect(screen.getByLabelText('Send a copy to')).toHaveValue('')
  expect(screen.getAllByRole('button', { name: /^Remove / })).toHaveLength(1)
  expect(screen.getByRole('button', { name: 'Remove stored@example.test' })).toBeVisible()
})

it('keeps the CC limit and removal focus behavior', () => {
  const initialCc = Array.from({ length: 9 }, (_, index) => `copy-${index}@example.test`)
  render(<Parent initialCc={initialCc} />)
  const input = screen.getByLabelText('Send a copy to')
  input.focus()
  fireEvent.change(input, { target: { value: 'last@example.test' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(input).toBeDisabled()
  const remove = screen.getByRole('button', { name: 'Remove last@example.test' })
  expect(remove).toHaveFocus()
  fireEvent.click(remove)
  expect(input).toBeEnabled()
  expect(input).toHaveFocus()
})

it('submits via Ctrl+Enter even when focus rests on the dialog container itself', async () => {
  render(<Parent initialCc={['copy@example.test']} />)
  const dialog = screen.getByRole('dialog')
  dialog.focus()
  fireEvent.keyDown(dialog, { key: 'Enter', ctrlKey: true })
  expect(await screen.findByTestId('sent')).toHaveTextContent('copy@example.test')
})

it('does not submit via Ctrl+Enter when the quote has no primary contact email', () => {
  const onSend = jest.fn().mockResolvedValue(undefined)
  render(
    <QuoteSendDialog
      open
      onOpenChange={() => {}}
      initialCc={['copy@example.test']}
      contactEmail={null}
      sending={false}
      validForDays={14}
      defaultQuoteValidityDays={14}
      setValidForDays={() => {}}
      onSend={onSend}
    />,
  )
  const dialog = screen.getByRole('dialog')
  dialog.focus()
  fireEvent.keyDown(dialog, { key: 'Enter', ctrlKey: true })
  expect(onSend).not.toHaveBeenCalled()
})
