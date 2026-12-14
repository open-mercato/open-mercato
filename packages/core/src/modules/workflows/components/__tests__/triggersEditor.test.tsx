/**
 * @jest-environment jsdom
 *
 * TriggersEditor (fidelity gap #5, Direction A) — the lighter inline trigger
 * editor in the Triggers modal: a Switch toggle per row, click-to-expand inline
 * editing, a built-in Manual/API row, and Add trigger. Replaces the old
 * nested-drawer editor's presentation while keeping the same data shape.
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { TriggersEditor } from '../TriggersEditor'
import { buildDefinitionPayload } from '../../lib/definition-payload'
import { evaluateFilterConditions } from '../../lib/event-trigger-service'
import { workflowDefinitionDataSchema } from '../../data/validators'
import type { WorkflowDefinitionData, WorkflowDefinitionTrigger } from '../../data/entities'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

jest.mock('../../lib/workflow-executor', () => ({
  startWorkflow: jest.fn(),
  executeWorkflow: jest.fn(),
}))

jest.mock('../../lib/background-execution', () => ({
  scheduleBackgroundWorkflow: jest.fn(),
}))

const apiCallMock = apiCall as jest.Mock

function mockDeclaredEvents(events: Array<{ id: string; label: string }>) {
  apiCallMock.mockResolvedValue({
    ok: true,
    status: 200,
    result: { data: events, total: events.length },
    response: {},
    cacheStatus: null,
  })
}

beforeEach(() => {
  apiCallMock.mockReset()
  mockDeclaredEvents([])
})

function Harness({ initial }: { initial: WorkflowDefinitionTrigger[] }) {
  const [triggers, setTriggers] = React.useState(initial)
  return (
    <>
      <TriggersEditor value={triggers} onChange={setTriggers} />
      <pre data-testid="json">{JSON.stringify(triggers)}</pre>
    </>
  )
}

const base: WorkflowDefinitionTrigger[] = [
  { triggerId: 't1', name: 'Order placed', eventPattern: 'sales.orders.created', enabled: true, priority: 100, config: {} } as WorkflowDefinitionTrigger,
]

const parsed = () => JSON.parse(screen.getByTestId('json').textContent || '[]')

describe('TriggersEditor', () => {
  it('lists triggers and the built-in Manual/API row', () => {
    renderWithProviders(<Harness initial={base} />)
    expect(screen.getByText('Order placed')).toBeInTheDocument()
    expect(screen.getByText('sales.orders.created')).toBeInTheDocument()
    expect(screen.getByText('built-in')).toBeInTheDocument()
    expect(screen.getByTestId('add-trigger')).toBeInTheDocument()
  })

  it('toggles a trigger enabled via the Switch', () => {
    renderWithProviders(<Harness initial={base} />)
    fireEvent.click(screen.getByLabelText('Enabled'))
    expect(parsed()[0].enabled).toBe(false)
  })

  it('appends a blank trigger on Add trigger', () => {
    renderWithProviders(<Harness initial={base} />)
    fireEvent.click(screen.getByTestId('add-trigger'))
    expect(parsed()).toHaveLength(2)
    expect(parsed()[1].name).toBe('')
  })

  it('expands a row and edits its name inline', () => {
    renderWithProviders(<Harness initial={base} />)
    fireEvent.click(screen.getByText('Order placed'))
    const nameInput = screen.getByDisplayValue('Order placed')
    fireEvent.change(nameInput, { target: { value: 'Order created' } })
    expect(parsed()[0].name).toBe('Order created')
  })

  it('offers the declared events on the expanded row and commits the picked one', async () => {
    mockDeclaredEvents([
      { id: 'customers.person.created', label: 'Person Created' },
      { id: 'sales.orders.updated', label: 'Order Updated' },
    ])
    renderWithProviders(<Harness initial={base} />)
    fireEvent.click(screen.getByText('Order placed'))

    // The event field is the picker, never a free-text box: this modal is the
    // Studio's only trigger-authoring surface, so losing it would leave no way
    // to discover which events a module declares (#544).
    const pickerInput = screen.getByRole('combobox') as HTMLInputElement
    act(() => pickerInput.focus())
    fireEvent.change(pickerInput, { target: { value: 'customers' } })
    await waitFor(() => {
      expect(screen.getByText('Person Created')).toBeInTheDocument()
    })
    expect(screen.queryByText('Order Updated')).not.toBeInTheDocument()

    fireEvent.click(screen.getByText('Person Created'))
    expect(parsed()[0].eventPattern).toBe('customers.person.created')
  })

  it('keeps a custom wildcard pattern the registry does not declare', () => {
    renderWithProviders(<Harness initial={base} />)
    fireEvent.click(screen.getByText('Order placed'))

    const pickerInput = screen.getByRole('combobox')
    fireEvent.change(pickerInput, { target: { value: 'sales.orders.*' } })
    fireEvent.keyDown(pickerInput, { key: 'Enter' })

    expect(parsed()[0].eventPattern).toBe('sales.orders.*')
  })

  it('removes a trigger (the built-in row is not a trigger)', () => {
    renderWithProviders(<Harness initial={base} />)
    fireEvent.click(screen.getAllByLabelText('Delete')[0])
    expect(parsed()).toHaveLength(0)
  })
})

describe('TriggersEditor filter operands', () => {
  type Condition = { field: string; operator: string; value: unknown }

  const withConditions = (filterConditions: Condition[]): WorkflowDefinitionTrigger[] => [
    { ...base[0], config: { filterConditions } } as WorkflowDefinitionTrigger,
  ]

  const storedConditions = (): Condition[] => parsed()[0].config.filterConditions

  const graphDefinition: WorkflowDefinitionData = {
    steps: [
      { stepId: 'start', stepName: 'Start', stepType: 'START' },
      { stepId: 'end', stepName: 'End', stepType: 'END' },
    ],
    transitions: [{ transitionId: 't1', fromStepId: 'start', toStepId: 'end', trigger: 'auto' }],
  }

  const renderExpanded = (conditions: Condition[]) => {
    renderWithProviders(<Harness initial={withConditions(conditions)} />)
    fireEvent.click(screen.getByText('Order placed'))
  }

  it('saves an edited numeric threshold as a number that matches at dispatch', () => {
    renderExpanded([{ field: 'lineCount', operator: 'gt', value: 3 }])
    fireEvent.change(screen.getByDisplayValue('3'), { target: { value: '5' } })

    const saved = JSON.parse(JSON.stringify(buildDefinitionPayload({ graphDefinition, triggers: parsed() })))
    const definition = workflowDefinitionDataSchema.parse(saved)
    const conditions = definition.triggers?.[0]?.config?.filterConditions

    expect(conditions).toEqual([{ field: 'lineCount', operator: 'gt', value: 5 }])
    expect(evaluateFilterConditions(conditions, { lineCount: 7 })).toBe(true)
    expect(evaluateFilterConditions(conditions, { lineCount: 4 })).toBe(false)
  })

  it('round-trips boolean equality, typed membership lists and quoted text', () => {
    renderExpanded([
      { field: 'active', operator: 'eq', value: true },
      { field: 'qty', operator: 'in', value: [1, 2] },
      { field: 'code', operator: 'eq', value: '005' },
      { field: 'ref', operator: 'eq', value: '5' },
    ])

    fireEvent.change(screen.getByDisplayValue('true'), { target: { value: 'false' } })
    fireEvent.change(screen.getByDisplayValue('[1,2]'), { target: { value: '1, 2, 3' } })
    fireEvent.change(screen.getByDisplayValue('005'), { target: { value: '007' } })
    fireEvent.change(screen.getByDisplayValue('"5"'), { target: { value: '"6"' } })

    expect(storedConditions().map((condition) => condition.value)).toEqual([false, [1, 2, 3], '007', '6'])
  })

  it('keeps operands the user did not edit exactly as stored', () => {
    const conditions = [
      { field: 'ref', operator: 'eq', value: '5' },
      { field: 'name', operator: 'startsWith', value: '2024' },
    ]
    renderExpanded(conditions)
    fireEvent.change(screen.getByDisplayValue('Order placed'), { target: { value: 'Order created' } })

    expect(storedConditions()).toEqual(conditions)
  })

  it('shows each remaining row its own operand after a row is deleted', () => {
    renderExpanded([
      { field: 'lineCount', operator: 'gt', value: 3 },
      { field: 'status', operator: 'in', value: ['paid', 'shipped'] },
    ])
    fireEvent.click(screen.getAllByLabelText('Delete')[1])

    expect(storedConditions()).toEqual([{ field: 'status', operator: 'in', value: ['paid', 'shipped'] }])
    expect(screen.getByDisplayValue('["paid","shipped"]')).toBeInTheDocument()
    expect(screen.queryByDisplayValue('3')).not.toBeInTheDocument()
  })

  it('flags a stored numeric comparison whose operand is text', () => {
    renderExpanded([{ field: 'lineCount', operator: 'gt', value: '5' }])
    expect(screen.getByText('Enter a number for this comparison.')).toBeInTheDocument()

    fireEvent.change(screen.getByDisplayValue('5'), { target: { value: '6' } })
    expect(storedConditions()[0].value).toBe(6)
    expect(screen.queryByText('Enter a number for this comparison.')).not.toBeInTheDocument()
  })
})
