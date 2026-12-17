/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { TagInput } from '../tag-input'

function Harness({
  initial,
  ...rest
}: {
  initial?: string[]
} & Omit<React.ComponentProps<typeof TagInput>, 'value' | 'onChange'>) {
  const [value, setValue] = React.useState<string[]>(initial ?? [])
  return <TagInput value={value} onChange={setValue} {...rest} />
}

function getInput(): HTMLInputElement {
  return screen.getByRole('textbox') as HTMLInputElement
}

describe('TagInput primitive', () => {
  it('adds a tag on Enter', () => {
    render(<Harness aria-label="tags" />)
    const input = getInput()
    fireEvent.change(input, { target: { value: 'alpha' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.getByText('alpha')).toBeInTheDocument()
    expect(input.value).toBe('')
  })

  it('adds a tag when separator (",") is typed', () => {
    render(<Harness aria-label="tags" />)
    const input = getInput()
    fireEvent.change(input, { target: { value: 'beta,' } })
    expect(screen.getByText('beta')).toBeInTheDocument()
    expect(input.value).toBe('')
  })

  it('splits multiple tags on bulk paste with separator', () => {
    render(<Harness aria-label="tags" />)
    const input = getInput()
    fireEvent.change(input, { target: { value: 'a,b,c,' } })
    expect(screen.getByText('a')).toBeInTheDocument()
    expect(screen.getByText('b')).toBeInTheDocument()
    expect(screen.getByText('c')).toBeInTheDocument()
    expect(input.value).toBe('')
  })

  it('removes the last tag on Backspace when input is empty', () => {
    render(<Harness initial={['x', 'y']} aria-label="tags" />)
    const input = getInput()
    expect(screen.getByText('y')).toBeInTheDocument()
    fireEvent.keyDown(input, { key: 'Backspace' })
    expect(screen.queryByText('y')).not.toBeInTheDocument()
    expect(screen.getByText('x')).toBeInTheDocument()
  })

  it('does not remove a tag on Backspace when input has content', () => {
    render(<Harness initial={['keep']} aria-label="tags" />)
    const input = getInput()
    fireEvent.change(input, { target: { value: 'typing' } })
    fireEvent.keyDown(input, { key: 'Backspace' })
    expect(screen.getByText('keep')).toBeInTheDocument()
  })

  it('removes a tag when its × button is clicked', () => {
    render(<Harness initial={['removeMe', 'stay']} aria-label="tags" />)
    fireEvent.click(screen.getByRole('button', { name: 'Remove removeMe' }))
    expect(screen.queryByText('removeMe')).not.toBeInTheDocument()
    expect(screen.getByText('stay')).toBeInTheDocument()
  })

  it('localizes the remove button accessible name via removeTagLabel', () => {
    render(<Harness initial={['Call']} removeTagLabel={(tag) => `Usuń ${tag}`} aria-label="tags" />)
    expect(screen.queryByRole('button', { name: 'Remove Call' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Usuń Call' }))
    expect(screen.queryByText('Call')).not.toBeInTheDocument()
  })

  it('blocks further additions when maxTags is reached', () => {
    render(<Harness initial={['a', 'b']} maxTags={2} aria-label="tags" />)
    const input = getInput()
    expect(input).toBeDisabled()
    fireEvent.change(input, { target: { value: 'c' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.queryByText('c')).not.toBeInTheDocument()
  })

  it('moves focus to the last remove button at the limit and back to the input after removal', () => {
    render(<Harness maxTags={1} aria-label="tags" />)
    const input = getInput()
    input.focus()
    fireEvent.change(input, { target: { value: 'last' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    const removeButton = screen.getByRole('button', { name: 'Remove last' })
    expect(input).toBeDisabled()
    expect(removeButton).toHaveFocus()

    fireEvent.click(removeButton)
    expect(input).toBeEnabled()
    expect(input).toHaveFocus()
  })

  it('returns focus to the input when a focused chip is removed below the limit', () => {
    render(<Harness initial={['one', 'two']} aria-label="tags" />)
    const removeButton = screen.getByRole('button', { name: 'Remove one' })
    removeButton.focus()
    fireEvent.click(removeButton)
    expect(getInput()).toHaveFocus()
  })

  it('rejects silently when validate returns false', () => {
    const validate = (tag: string) => tag !== 'bad'
    render(<Harness validate={validate} aria-label="tags" />)
    const input = getInput()
    fireEvent.change(input, { target: { value: 'bad' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.queryByText('bad')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(input).toHaveValue('bad')
  })

  it('shows error message when validate returns a string', () => {
    const validate = (tag: string) =>
      tag.length < 3 ? 'Tag must be at least 3 characters' : true
    render(<Harness validate={validate} aria-label="tags" />)
    const input = getInput()
    fireEvent.change(input, { target: { value: 'ab' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.queryByText('ab')).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Tag must be at least 3 characters')
    expect(input).toHaveValue('ab')
  })

  it('clears error after typing again', () => {
    const validate = (tag: string) =>
      tag.length < 3 ? 'Too short' : true
    render(<Harness validate={validate} aria-label="tags" />)
    const input = getInput()
    fireEvent.change(input, { target: { value: 'ab' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.getByRole('alert')).toBeInTheDocument()
    fireEvent.change(input, { target: { value: 'abc' } })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('skips duplicate tags silently when allowDuplicates is false', () => {
    render(<Harness initial={['dup']} aria-label="tags" />)
    const input = getInput()
    fireEvent.change(input, { target: { value: 'dup' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    const matches = screen.getAllByText('dup')
    expect(matches.length).toBe(1)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(input).toHaveValue('')
  })

  it('allows duplicates when allowDuplicates is true', () => {
    render(<Harness initial={['dup']} allowDuplicates aria-label="tags" />)
    const input = getInput()
    fireEvent.change(input, { target: { value: 'dup' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.getAllByText('dup').length).toBe(2)
  })

  it('supports a custom RegExp separator', () => {
    render(<Harness separator={/[,\s]/} aria-label="tags" />)
    const input = getInput()
    fireEvent.change(input, { target: { value: 'a b,' } })
    expect(screen.getByText('a')).toBeInTheDocument()
    expect(screen.getByText('b')).toBeInTheDocument()
    expect(input.value).toBe('')
  })

  it('renders placeholder when empty', () => {
    render(<Harness placeholder="Add tag..." aria-label="tags" />)
    expect(getInput()).toHaveAttribute('placeholder', 'Add tag...')
  })

  it('keeps placeholder visible even with existing tags (Figma two-row layout)', () => {
    render(<Harness initial={['one']} placeholder="Add tag..." aria-label="tags" />)
    expect(getInput()).toHaveAttribute('placeholder', 'Add tag...')
  })

  it('renders chips below the input row (two-row layout)', () => {
    const { container } = render(<Harness initial={['a', 'b']} aria-label="tags" />)
    const root = container.querySelector('[data-slot="tag-input"]')
    expect(root).not.toBeNull()
    const inputField = root!.querySelector('[data-slot="tag-input-field"]')
    const chips = root!.querySelector('[data-slot="tag-input-chips"]')
    expect(inputField).not.toBeNull()
    expect(chips).not.toBeNull()
    const inputIndex = Array.from(root!.children).indexOf(inputField!.closest('[data-slot="input-wrapper"]')!)
    const chipsIndex = Array.from(root!.children).indexOf(chips!)
    expect(inputIndex).toBeLessThan(chipsIndex)
  })

  it('renders chips with shape="square" (Figma rectangular tag)', () => {
    const { container } = render(<Harness initial={['x']} aria-label="tags" />)
    const chip = container.querySelector('[data-slot="tag"][data-shape="square"]')
    expect(chip).not.toBeNull()
  })

  it('supports lg size matching Figma Medium (40)', () => {
    render(<Harness size="lg" aria-label="tags" />)
    expect(getInput().closest('[data-slot="input-wrapper"]')!.className).toContain('h-10')
  })

  it('forwards id and name to underlying input', () => {
    render(<Harness id="tags-field" name="tags[]" aria-label="tags" />)
    const input = getInput()
    expect(input).toHaveAttribute('id', 'tags-field')
    expect(input).toHaveAttribute('name', 'tags[]')
  })

  it('disables input and remove buttons when disabled prop is true', () => {
    render(<Harness initial={['locked']} disabled aria-label="tags" />)
    expect(getInput()).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Remove locked' })).toBeDisabled()
  })

  it('works in uncontrolled mode (no value/onChange props)', () => {
    render(<TagInput aria-label="tags" />)
    const input = getInput()
    fireEvent.change(input, { target: { value: 'standalone' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.getByText('standalone')).toBeInTheDocument()
  })

  describe('controlled inputValue', () => {
    function ControlledHarness() {
      const [value, setValue] = React.useState<string[]>([])
      const [text, setText] = React.useState('')
      return (
        <>
          <TagInput aria-label="tags" value={value} onChange={setValue} inputValue={text} onInputValueChange={setText} separator={/[,;]/} maxTags={10} />
          <output data-testid="pending">{text}</output>
          <button type="button" onClick={() => setText('')}>clear</button>
        </>
      )
    }

    it('preserves the third address after two separators with no delay between keys (#11002)', async () => {
      const consoleError = jest.spyOn(console, 'error')
      try {
        const user = userEvent.setup({ delay: null })
        render(<React.StrictMode><ControlledHarness /></React.StrictMode>)
        const input = getInput()
        await user.type(input, 'a-10845@example.test;b-10845@example.test;typed-10845@example.test')

        expect(screen.getByRole('button', { name: 'Remove a-10845@example.test' })).toBeVisible()
        expect(screen.getByRole('button', { name: 'Remove b-10845@example.test' })).toBeVisible()
        expect(screen.getAllByRole('button', { name: /^Remove / })).toHaveLength(2)
        expect(input).toHaveValue('typed-10845@example.test')
        expect(screen.getByTestId('pending').textContent).toBe('typed-10845@example.test')
        expect(input).toHaveFocus()
        expect(input.selectionStart).toBe('typed-10845@example.test'.length)
        expect(consoleError).not.toHaveBeenCalled()
      } finally {
        consoleError.mockRestore()
      }
    })

    it('keeps controlled typing, paste and external clearing in sync', async () => {
      const user = userEvent.setup({ delay: null })
      render(<ControlledHarness />)
      const input = getInput()
      await user.type(input, 'ordinary@example.test')
      expect(input).toHaveValue('ordinary@example.test')
      await user.click(screen.getByRole('button', { name: 'clear' }))
      expect(input).toHaveValue('')
      await user.click(input)
      await user.paste('first@example.test;second@example.test,remaining@example.test')
      expect(screen.getAllByRole('button', { name: /^Remove / })).toHaveLength(2)
      expect(input).toHaveValue('remaining@example.test')
      expect(screen.getByTestId('pending').textContent).toBe('remaining@example.test')
    })

    it('reports typed text and renders the value the caller holds', () => {
      render(<ControlledHarness />)
      const input = getInput()
      fireEvent.change(input, { target: { value: 'gamma' } })
      expect(screen.getByTestId('pending')).toHaveTextContent('gamma')
      expect(input.value).toBe('gamma')
      fireEvent.click(screen.getByRole('button', { name: 'clear' }))
      expect(input.value).toBe('')
    })

    it('reports the cleared text when Enter commits a tag', () => {
      render(<ControlledHarness />)
      const input = getInput()
      fireEvent.change(input, { target: { value: 'delta' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(screen.getByText('delta')).toBeInTheDocument()
      expect(screen.getByTestId('pending')).toHaveTextContent('')
      expect(input.value).toBe('')
    })

    it('reports the trailing remainder after a separator split', () => {
      render(<ControlledHarness />)
      fireEvent.change(getInput(), { target: { value: 'one,two' } })
      expect(screen.getByText('one')).toBeInTheDocument()
      expect(screen.getByTestId('pending')).toHaveTextContent('two')
    })

    it('preserves newer DOM keystrokes when a controlled inputValue echo commits late', () => {
      const reported: string[] = []
      const { rerender } = render(
        <TagInput aria-label="tags" value={[]} onChange={() => {}} inputValue="" onInputValueChange={(t) => reported.push(t)} />,
      )
      const input = getInput()
      fireEvent.change(input, { target: { value: 'a' } })
      fireEvent.change(input, { target: { value: 'a-' } })
      expect(reported).toEqual(['a', 'a-'])
      expect(input.value).toBe('a-')

      // Late echo of the first keystroke must not rewind the DOM input back to 'a'
      rerender(
        <TagInput aria-label="tags" value={[]} onChange={() => {}} inputValue="a" onInputValueChange={(t) => reported.push(t)} />,
      )
      expect(input.value).toBe('a-')

      // External programmatic clear still clears the DOM input
      rerender(
        <TagInput aria-label="tags" value={[]} onChange={() => {}} inputValue="" onInputValueChange={(t) => reported.push(t)} />,
      )
      expect(input.value).toBe('')
    })

    it('removes two tags clicked back-to-back before the parent commits the first removal', () => {
      const updates: string[][] = []
      render(
        <TagInput
          aria-label="tags"
          value={['first@example.test', 'second@example.test']}
          onChange={(next) => updates.push(next)}
        />,
      )
      fireEvent.click(screen.getByRole('button', { name: 'Remove first@example.test' }))
      fireEvent.click(screen.getByRole('button', { name: 'Remove second@example.test' }))
      expect(updates).toEqual([['second@example.test'], []])
    })
  })
})
