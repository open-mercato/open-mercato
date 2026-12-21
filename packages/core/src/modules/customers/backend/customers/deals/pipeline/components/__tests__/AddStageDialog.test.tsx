/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'

const mockCreateCrud = jest.fn()
const mockFlash = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  createCrud: (...args: unknown[]) => mockCreateCrud(...args),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => mockFlash(...args),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: async () => true,
  }),
}))

jest.mock('@open-mercato/ui/primitives/dialog', () => {
  const ReactModule = require('react') as typeof React
  return {
    Dialog: ({ open, onOpenChange, children }: { open: boolean; onOpenChange?: (next: boolean) => void; children: React.ReactNode }) =>
      open
        ? ReactModule.createElement(
            'div',
            {
              'data-testid': 'mock-dialog',
              onKeyDown: (event: React.KeyboardEvent) => {
                if (event.key === 'Escape') onOpenChange?.(false)
              },
            },
            children,
          )
        : null,
    DialogContent: ({ children, onKeyDown, ...rest }: React.HTMLAttributes<HTMLDivElement>) =>
      ReactModule.createElement('div', { role: 'dialog', onKeyDown, ...rest }, children),
    DialogHeader: ({ children }: { children: React.ReactNode }) => ReactModule.createElement('div', null, children),
    DialogTitle: ({ children }: { children: React.ReactNode }) => ReactModule.createElement('h2', null, children),
    DialogDescription: ({ children }: { children: React.ReactNode }) => ReactModule.createElement('p', null, children),
  }
})

jest.mock('@open-mercato/ui/backend/CrudForm', () => {
  const ReactModule = require('react') as typeof React
  return {
    CrudForm: ({
      fields,
      initialValues,
      submitLabel,
      onSubmit,
    }: {
      fields: Array<{
        id: string
        label: string
        type: string
        placeholder?: string
        component?: (props: { value: unknown; setValue: (v: unknown) => void }) => React.ReactNode
      }>
      initialValues?: Record<string, unknown>
      submitLabel?: string
      onSubmit: (values: Record<string, unknown>) => Promise<void>
    }) => {
      const [values, setValues] = ReactModule.useState<Record<string, unknown>>(initialValues ?? {})
      const [error, setError] = ReactModule.useState<string | null>(null)
      const formRef = ReactModule.useRef<HTMLFormElement | null>(null)

      const setValue = (id: string, next: unknown) => {
        setValues((prev) => ({ ...prev, [id]: next }))
      }

      const handleSubmit = async (event: React.FormEvent) => {
        event.preventDefault()
        setError(null)
        try {
          await onSubmit(values)
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Submit failed')
        }
      }

      return ReactModule.createElement(
        'form',
        { ref: formRef, onSubmit: handleSubmit },
        fields.map((field) => {
          if (field.type === 'custom' && field.component) {
            return ReactModule.createElement(
              'div',
              { key: field.id },
              ReactModule.createElement('span', null, field.label),
              field.component({
                value: values[field.id],
                setValue: (next: unknown) => setValue(field.id, next),
              }),
            )
          }
          return ReactModule.createElement(
            'label',
            { key: field.id },
            field.label,
            ReactModule.createElement('input', {
              type: 'text',
              'aria-label': field.label,
              placeholder: field.placeholder,
              value: String(values[field.id] ?? ''),
              onChange: (event: React.ChangeEvent<HTMLInputElement>) => setValue(field.id, event.target.value),
              onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault()
                  formRef.current?.requestSubmit()
                }
              },
            }),
          )
        }),
        error ? ReactModule.createElement('p', { role: 'alert' }, error) : null,
        ReactModule.createElement('button', { type: 'submit' }, submitLabel ?? 'Submit'),
      )
    },
  }
})

import { AddStageDialog, type AddStageContext } from '../AddStageDialog'

const CONTEXT: AddStageContext = {
  pipelineId: 'pipe-1',
  pipelineName: 'Sales Pipeline',
  existingStages: [
    { id: 'stage-1', label: 'Qualification', order: 0 },
    { id: 'stage-2', label: 'Proposal', order: 1 },
  ],
}

describe('AddStageDialog keyboard submit from focused swatch (#11089)', () => {
  beforeEach(() => {
    mockCreateCrud.mockReset()
    mockFlash.mockReset()
    mockCreateCrud.mockResolvedValue({ ok: true, result: { id: 'stage-3' } })
  })

  function renderDialog(overrides?: Partial<{ onClose: jest.Mock; onCreated: jest.Mock }>) {
    const onClose = overrides?.onClose ?? jest.fn()
    const onCreated = overrides?.onCreated ?? jest.fn()
    render(
      <I18nProvider locale="en" dict={{}}>
        <AddStageDialog open context={CONTEXT} onClose={onClose} onCreated={onCreated} />
      </I18nProvider>,
    )
    return { onClose, onCreated }
  }

  it('submits once with Ctrl+Enter while focus stays on the selected Pink color swatch', async () => {
    const { onClose, onCreated } = renderDialog()
    const nameInput = screen.getByLabelText('Stage name')
    fireEvent.change(nameInput, { target: { value: 'Discovery' } })

    const pinkSwatch = screen.getByRole('button', { name: 'Pink' })
    pinkSwatch.focus()
    fireEvent.click(pinkSwatch)
    expect(pinkSwatch).toHaveAttribute('aria-pressed', 'true')
    expect(document.activeElement).toBe(pinkSwatch)

    fireEvent.keyDown(pinkSwatch, { key: 'Enter', ctrlKey: true })

    await waitFor(() => {
      expect(mockCreateCrud).toHaveBeenCalledTimes(1)
    })
    expect(mockCreateCrud).toHaveBeenCalledWith(
      'customers/pipeline-stages',
      { pipelineId: 'pipe-1', label: 'Discovery', color: 'pink' },
      expect.any(Object),
    )
    expect(onCreated).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('submits once with Cmd+Enter (metaKey) while focus stays on a color swatch', async () => {
    renderDialog()
    fireEvent.change(screen.getByLabelText('Stage name'), { target: { value: 'Negotiation' } })

    const pinkSwatch = screen.getByRole('button', { name: 'Pink' })
    pinkSwatch.focus()
    fireEvent.click(pinkSwatch)

    fireEvent.keyDown(pinkSwatch, { key: 'Enter', metaKey: true })

    await waitFor(() => {
      expect(mockCreateCrud).toHaveBeenCalledTimes(1)
    })
    expect(mockCreateCrud).toHaveBeenCalledWith(
      'customers/pipeline-stages',
      { pipelineId: 'pipe-1', label: 'Negotiation', color: 'pink' },
      expect.any(Object),
    )
  })

  it('does not double-submit when Ctrl+Enter is pressed inside the stage name input', async () => {
    renderDialog()
    const nameInput = screen.getByLabelText('Stage name')
    fireEvent.change(nameInput, { target: { value: 'Closing' } })
    nameInput.focus()

    fireEvent.keyDown(nameInput, { key: 'Enter', ctrlKey: true })

    await waitFor(() => {
      expect(mockCreateCrud).toHaveBeenCalledTimes(1)
    })
  })

  it('keeps plain Enter and Space on a swatch selecting color without submitting, and Escape cancels', () => {
    const { onClose } = renderDialog()
    fireEvent.change(screen.getByLabelText('Stage name'), { target: { value: 'Follow-up' } })

    const pinkSwatch = screen.getByRole('button', { name: 'Pink' })
    pinkSwatch.focus()
    fireEvent.keyDown(pinkSwatch, { key: 'Enter' })
    fireEvent.keyDown(pinkSwatch, { key: ' ' })
    expect(mockCreateCrud).not.toHaveBeenCalled()

    fireEvent.keyDown(pinkSwatch, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(mockCreateCrud).not.toHaveBeenCalled()
  })

  it('validates instead of submitting when the stage name is empty and Ctrl+Enter is pressed on a swatch', async () => {
    renderDialog()
    const pinkSwatch = screen.getByRole('button', { name: 'Pink' })
    pinkSwatch.focus()
    fireEvent.click(pinkSwatch)

    fireEvent.keyDown(pinkSwatch, { key: 'Enter', ctrlKey: true })

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Stage name is required.')
    })
    expect(mockCreateCrud).not.toHaveBeenCalled()
  })

  it('ignores repeated keydown events while holding Ctrl+Enter on a swatch', () => {
    renderDialog()
    fireEvent.change(screen.getByLabelText('Stage name'), { target: { value: 'Holding' } })
    const pinkSwatch = screen.getByRole('button', { name: 'Pink' })
    pinkSwatch.focus()
    fireEvent.click(pinkSwatch)

    fireEvent.keyDown(pinkSwatch, { key: 'Enter', ctrlKey: true, repeat: true })
    expect(mockCreateCrud).not.toHaveBeenCalled()
  })
})
