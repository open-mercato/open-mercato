/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { emitOrganizationScopeChanged } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { act, waitFor } from '@testing-library/react'

const crudFormMock = jest.fn((_props: Record<string, unknown>) => null)
const apiCallMock = jest.fn()
const readApiResultOrThrowMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrowMock(...args),
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: Record<string, unknown>) => crudFormMock(props),
}))

import { DealForm } from '../DealForm'

describe('DealForm pipeline metadata loading', () => {
  beforeEach(() => {
    crudFormMock.mockClear()
    apiCallMock.mockReset()
    readApiResultOrThrowMock.mockReset()
    readApiResultOrThrowMock.mockResolvedValue({ id: 'currency', entries: [] })
    apiCallMock.mockResolvedValue({
      ok: true,
      result: {
        items: [
          { id: 'pipeline-1', name: 'Enterprise pipeline', isDefault: true },
        ],
      },
    })
  })

  function selectField(id: string) {
    type Field = {
      id: string
      component: (props: { setValue: () => void }) => React.ReactElement<{
        onValueChange: (value: string) => void
        disabled: boolean
        children: [React.ReactElement, React.ReactElement<{ children: React.ReactElement<{ value: string }>[] }>]
      }>
    }
    const fields = crudFormMock.mock.calls.at(-1)?.[0].fields as Field[]
    return fields.find((field) => field.id === id)!.component({ setValue: jest.fn() }).props
  }

  const choose = (pipelineId: string) => act(() => selectField('pipelineId').onValueChange(pipelineId))
  const stageIds = () => selectField('pipelineStageId').children[1].props.children.map((item) => item.props.value)
  const response = (id: string) => ({ ok: true, result: { items: [{ id, label: id, order: 0 }] } })

  it.each(['resolve', 'reject'])('ignores a late %s after changing pipelines', async (outcome) => {
    let finish!: () => void
    const slow = new Promise((resolve, reject) => {
      finish = () => outcome === 'resolve' ? resolve(response('A')) : reject(new Error('offline'))
    })
    apiCallMock.mockImplementation((url: string) => url.endsWith('=A') ? slow : response('B'))
    renderWithProviders(<DealForm mode="edit" onSubmit={async () => {}} onCancel={() => {}} />)
    choose('A')
    choose('B')
    await waitFor(() => expect(stageIds()).toEqual(['B']))
    await act(async () => { finish() })
    expect(stageIds()).toEqual(['B'])
  })

  it('clears options immediately and isolates pending reads across organizations', async () => {
    let finish!: (value: ReturnType<typeof response>) => void
    const slow = new Promise((resolve) => { finish = resolve })
    apiCallMock.mockImplementation((url: string) => url.endsWith('=A') ? slow : response('B'))
    renderWithProviders(<DealForm mode="edit" onSubmit={async () => {}} onCancel={() => {}} />)
    choose('B')
    await waitFor(() => expect(stageIds()).toEqual(['B']))
    choose('A')
    expect(stageIds()).toEqual([])
    choose('')
    await act(async () => { finish(response('A')) })
    expect(stageIds()).toEqual([])
    choose('A')
    await waitFor(() => expect(stageIds()).toEqual(['A']))
    apiCallMock.mockResolvedValue(response('new-org'))
    act(() => { emitOrganizationScopeChanged({ tenantId: 'tenant', organizationId: 'org-two' }) })
    await waitFor(() => expect(stageIds()).toEqual(['new-org']))
  })

  it('dedupes concurrent pipeline loads and skips stage fetch when stages are seeded', async () => {
    const renderForm = (key: string) => (
      <DealForm
        key={key}
        mode="edit"
        initialValues={{
          title: 'Expansion renewal',
          pipelineId: 'pipeline-1',
          pipelineStageId: 'stage-1',
        }}
        initialPipelineOptions={[
          { id: 'pipeline-1', name: 'Enterprise pipeline', isDefault: false },
        ]}
        initialPipelineStageOptions={[
          { id: 'stage-1', label: 'Discovery', order: 1 },
        ]}
        onSubmit={async () => {}}
        onCancel={() => {}}
      />
    )

    renderWithProviders(
      <React.StrictMode>
        {renderForm('one')}
        {renderForm('two')}
      </React.StrictMode>,
    )

    await waitFor(() => {
      expect(apiCallMock).toHaveBeenCalledTimes(1)
    })
    expect(apiCallMock).toHaveBeenCalledWith('/api/customers/pipelines')
    expect(apiCallMock).not.toHaveBeenCalledWith(expect.stringContaining('/api/customers/pipeline-stages'))
  })
})


it('hydrates deal namespaces with explicit form identity while native submits remain whitelisted', async () => {
  apiCallMock.mockResolvedValue({ ok: true, result: { items: [] } })
  readApiResultOrThrowMock.mockResolvedValue({ id: 'currency', entries: [] })
  crudFormMock.mockClear()
  const onSubmit = jest.fn(async () => {})
  const namespace = { priority: 'high', priorityId: 'priority-1' }
  renderWithProviders(<DealForm mode="edit" showVersionHistory={false} initialValues={{ id: 'deal-1', title: 'Deal', _example: namespace }} onSubmit={onSubmit} onCancel={() => {}} />)
  await waitFor(() => expect(crudFormMock).toHaveBeenCalled())
  const props = crudFormMock.mock.calls[0][0]
  expect(props).toMatchObject({ entityId: 'customers.deal', resourceKind: 'customers.deal', resourceId: 'deal-1', initialValues: { _example: namespace } })
  const submit = props.onSubmit as (values: Record<string, unknown>) => Promise<void>
  await submit({ ...(props.initialValues as Record<string, unknown>), '_example.priority': 'critical', cf_tier: 'a' })
  expect(onSubmit).toHaveBeenCalledWith({ base: expect.objectContaining({ title: 'Deal' }), custom: { tier: 'a' } })
  expect(onSubmit.mock.calls[0][0]).not.toHaveProperty('_example')
  expect(onSubmit.mock.calls[0][0]).not.toHaveProperty('base._example')
})
