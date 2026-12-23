/** @jest-environment jsdom */

import type { ReactNode } from 'react'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { emitOrganizationScopeChanged } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { useBackendChromePolicy } from '@open-mercato/ui/backend/BackendChromeProvider'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import ProcessDefinitionsPage from '../backend/processes/definitions/page'
import ProcessDefinitionDetailPage from '../backend/processes/definitions/[id]/page'

jest.mock('next/navigation', () => {
  const router = { push: jest.fn() }
  return { useRouter: () => router }
})
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({ useBackendChromePolicy: jest.fn() }))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ data, columns, rowActions }: {
    data: Array<{ id: string; name: string }>
    columns: Array<{ accessorKey?: string; cell?: (context: { row: { original: unknown } }) => ReactNode }>
    rowActions?: (row: unknown) => ReactNode
  }) => (
    <table>
      <tbody>
        {data.map((row) => (
          <tr key={row.id}>
            <td>{row.name}</td>
            <td>{columns.find((column) => column.accessorKey === 'enabled')?.cell?.({ row: { original: row } })}</td>
            <td>{rowActions?.(row)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  ),
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))
jest.mock('@open-mercato/ui/backend/CrudForm', () => ({ CrudForm: ({ fields }: { fields: Array<{ id: string; seedOptions?: Array<{ value: string; label?: string }> }> }) => (
  <>
    <output>{fields.find((field) => field.id === 'workflowId')?.seedOptions?.map((option) => option.label ?? option.value).join('|')}</output>
    <div data-testid="agent-options">{fields.find((field) => field.id === 'agentId')?.seedOptions?.map((option) => option.label ?? option.value).join('|')}</div>
  </>
) }))
jest.mock('@open-mercato/ui/backend/injection/useAppEvent', () => ({ useAppEvent: jest.fn() }))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: jest.fn(), retryLastMutation: jest.fn() }),
}))

const view = 'agent_orchestrator.processes.view'
const manage = 'agent_orchestrator.processes.manage'
const run = 'agent_orchestrator.processes.run'
const agentsView = 'agent_orchestrator.agents.view'
const workflowsView = 'workflows.definitions.view'
const AGENTS_CATALOG_URL = '/api/agent_orchestrator/agents'
const WORKFLOWS_CATALOG_URL = '/api/workflows/definitions?limit=100&kind=workflow&enabled=true&lifecycle=published'
const FEATURES_CATALOG_URL = '/api/agent_orchestrator/features'
const definition = {
  id: 'test-process',
  name: 'Test process',
  enabled: true,
  triggers: [
    { kind: 'manual', requireFeatures: [] },
    { kind: 'schedule', cron: '0 7 * * *', timezone: 'UTC', enabled: true },
    { kind: 'event', eventPattern: 'example.record.created', priority: 0, enabled: true },
  ],
  milestones: [{ key: 'processed', label: 'Processed', order: 0 }],
}

const translations = 'agent_orchestrator.processDefinitions'
const definitionActions = [
  'triggers.save',
  'triggers.addSchedule',
  'triggers.addEvent',
  'triggers.remove',
  'milestones.save',
  'milestones.add',
  'milestones.moveUp',
  'milestones.moveDown',
  'milestones.remove',
]

beforeEach(() => {
  jest.mocked(apiCall).mockReset()
  jest.mocked(apiCall).mockImplementation(async (path) => {
    const result = path === '/api/agent_orchestrator/processes?pageSize=100'
      ? { items: [definition] }
      : path === `/api/agent_orchestrator/processes/${definition.id}`
        ? { definition }
        : { items: [] }
    return { ok: true, status: 200, result } as Awaited<ReturnType<typeof apiCall>>
  })
})

it.each([
  { state: 'pending' },
  { state: 'ready', features: [view] },
] as const)('shows only read controls on the list with %j permissions', async (policy) => {
  jest.mocked(useBackendChromePolicy).mockReturnValue(policy)
  renderWithProviders(<ProcessDefinitionsPage />)

  const row = (await screen.findByText(definition.name)).closest('tr')!
  expect(within(row).getByText(`${translations}.list.col.enabled`)).toBeTruthy()
  expect(within(row).queryByRole('switch')).toBeNull()
  expect(screen.queryByRole('button', { name: `${translations}.actions.new` })).toBeNull()

  fireEvent.click(within(row).getByRole('button', { name: 'Open actions' }))
  const menu = await screen.findByRole('menu')
  expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
    `${translations}.list.actions.open`,
  ])
})

it('loads workflow choices from the definitions data shape, deduplicates versions, and refreshes across org switches', async () => {
  jest.mocked(useBackendChromePolicy).mockReturnValue({ state: 'ready', features: [view, manage, workflowsView] })
  const original = jest.mocked(apiCall).getMockImplementation()!
  let switched = false
  let resolveOrgB: ((value: Awaited<ReturnType<typeof apiCall>>) => void) | null = null
  jest.mocked(apiCall).mockImplementation(async (path) => {
    if (path !== '/api/workflows/definitions?limit=100&kind=workflow&enabled=true&lifecycle=published') return original(path)
    if (switched) {
      return new Promise<Awaited<ReturnType<typeof apiCall>>>((resolve) => {
        resolveOrgB = resolve
      })
    }
    const result = {
      data: [
        { workflowId: 'workflow-a', workflowName: 'Org A Workflow' },
        { workflowId: 'workflow-a', workflowName: 'Org A Workflow' },
      ],
    }
    return { ok: true, status: 200, result } as Awaited<ReturnType<typeof apiCall>>
  })
  renderWithProviders(<ProcessDefinitionsPage />)
  const openForm = async () => {
    await screen.findByText(definition.name)
    fireEvent.click(screen.getByRole('button', { name: `${translations}.actions.new` }))
  }
  await openForm()
  expect(await screen.findByText('Org A Workflow (workflow-a)')).toBeTruthy()

  switched = true
  act(() => emitOrganizationScopeChanged({ organizationId: 'org-b', tenantId: 'tenant-1' }))
  await openForm()
  expect(screen.getByRole('status').textContent).toBe('')

  await act(async () => {
    resolveOrgB?.({
      ok: true,
      status: 200,
      result: { data: [{ workflowId: 'workflow-b', workflowName: 'Org B Workflow' }] },
    } as Awaited<ReturnType<typeof apiCall>>)
  })
  expect(await screen.findByText('Org B Workflow (workflow-b)')).toBeTruthy()
})

it.each([manage, 'agent_orchestrator.processes.*'])(
  'skips unauthorized agent and workflow catalog requests for %s without view grants',
  async (manageFeature) => {
    jest.mocked(useBackendChromePolicy).mockReturnValue({ state: 'ready', features: [view, manageFeature] })
    renderWithProviders(<ProcessDefinitionsPage />)

    await screen.findByText(definition.name)
    const calledPaths = jest.mocked(apiCall).mock.calls.map(([path]) => path)
    expect(calledPaths).toContain(FEATURES_CATALOG_URL)
    expect(calledPaths).not.toContain(AGENTS_CATALOG_URL)
    expect(calledPaths).not.toContain(WORKFLOWS_CATALOG_URL)
  },
)

it('fetches only the permitted optional catalog when only agents.view is granted', async () => {
  jest.mocked(useBackendChromePolicy).mockReturnValue({ state: 'ready', features: [view, manage, agentsView] })
  const original = jest.mocked(apiCall).getMockImplementation()!
  jest.mocked(apiCall).mockImplementation(async (path, init, options) => {
    if (path === AGENTS_CATALOG_URL) {
      return {
        ok: true,
        status: 200,
        result: { items: [{ id: 'agent-alpha', label: 'Agent Alpha' }] },
      } as Awaited<ReturnType<typeof apiCall>>
    }
    return original(path, init, options)
  })
  renderWithProviders(<ProcessDefinitionsPage />)

  await screen.findByText(definition.name)
  const calledPaths = jest.mocked(apiCall).mock.calls.map(([path]) => path)
  expect(calledPaths).toContain(AGENTS_CATALOG_URL)
  expect(calledPaths).not.toContain(WORKFLOWS_CATALOG_URL)

  fireEvent.click(screen.getByRole('button', { name: `${translations}.actions.new` }))
  expect((await screen.findByTestId('agent-options')).textContent).toBe('Agent Alpha')
})

it('contains rejected optional catalog fetches without unhandled rejections', async () => {
  jest.mocked(useBackendChromePolicy).mockReturnValue({ state: 'ready', features: ['*'] })
  const original = jest.mocked(apiCall).getMockImplementation()!
  jest.mocked(apiCall).mockImplementation(async (path, init, options) => {
    if (path === AGENTS_CATALOG_URL || path === WORKFLOWS_CATALOG_URL || path === FEATURES_CATALOG_URL) {
      throw new Error('Access denied')
    }
    return original(path, init, options)
  })
  const unhandled = jest.fn()
  window.addEventListener('unhandledrejection', unhandled)
  try {
    renderWithProviders(<ProcessDefinitionsPage />)
    await screen.findByText(definition.name)
    await act(async () => {})
    expect(unhandled).not.toHaveBeenCalled()
    expect(jest.mocked(apiCall)).toHaveBeenCalledWith(
      AGENTS_CATALOG_URL,
      { headers: { 'x-om-forbidden-redirect': '0' } },
      { fallback: { items: [] } },
    )
    expect(jest.mocked(apiCall)).toHaveBeenCalledWith(
      WORKFLOWS_CATALOG_URL,
      { headers: { 'x-om-forbidden-redirect': '0' } },
      { fallback: { data: [] } },
    )
  } finally {
    window.removeEventListener('unhandledrejection', unhandled)
  }
})

it.each([manage, 'agent_orchestrator.processes.*', '*'])(
  'offers definition authoring with %s',
  async (feature) => {
    jest.mocked(useBackendChromePolicy).mockReturnValue({ state: 'ready', features: [view, feature] })
    const list = renderWithProviders(<ProcessDefinitionsPage />)

    const row = (await screen.findByText(definition.name)).closest('tr')!
    expect(screen.getByRole('button', { name: `${translations}.actions.new` })).toBeTruthy()
    expect((within(row).getByRole('switch') as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(within(row).getByRole('button', { name: 'Open actions' }))
    const menu = await screen.findByRole('menu')
    for (const action of ['open', 'edit', 'delete']) {
      expect(within(menu).getByRole('menuitem', { name: `${translations}.list.actions.${action}` })).toBeTruthy()
    }
    list.unmount()

    renderWithProviders(<ProcessDefinitionDetailPage params={{ id: definition.id }} />)
    await screen.findByRole('heading', { name: definition.name })
    for (const action of definitionActions) {
      expect(screen.getAllByRole('button', { name: `${translations}.${action}` }).length).toBeGreaterThan(0)
    }
    expect((screen.getByDisplayValue('Processed') as HTMLInputElement).readOnly).toBe(false)
  },
)

it('keeps saved definitions readable and Run now available with the separate run grant', async () => {
  jest.mocked(useBackendChromePolicy).mockReturnValue({ state: 'ready', features: [view, run] })
  renderWithProviders(<ProcessDefinitionDetailPage params={{ id: definition.id }} />)

  await screen.findByRole('heading', { name: definition.name })
  expect((screen.getByRole('button', { name: `${translations}.detail.runNow` }) as HTMLButtonElement).disabled).toBe(false)
  for (const action of definitionActions) {
    expect(screen.queryByRole('button', { name: `${translations}.${action}` })).toBeNull()
  }
  for (const value of ['0 7 * * *', 'example.record.created', 'Processed']) {
    expect((screen.getByDisplayValue(value) as HTMLInputElement).readOnly).toBe(true)
  }
  expect(screen.getAllByRole('switch').every((control) => (control as HTMLButtonElement).disabled)).toBe(true)
})

it.each([
  ['view-only', [view]],
  ['view + run', [view, run]],
  ['processes wildcard without workflow view', ['agent_orchestrator.processes.*']],
  ['view + workflow view (read-only detail)', [view, 'workflows.definitions.view']],
])('does not query /api/workflows/definitions on the detail page for %s', async (_label, features) => {
  const workflowBound = { ...definition, workflowId: 'claims.intake' }
  jest.mocked(useBackendChromePolicy).mockReturnValue({ state: 'ready', features })
  jest.mocked(apiCall).mockImplementation(async (path) => {
    const result = path === `/api/agent_orchestrator/processes/${workflowBound.id}`
      ? { definition: workflowBound }
      : { items: [] }
    return { ok: true, status: 200, result } as Awaited<ReturnType<typeof apiCall>>
  })

  renderWithProviders(<ProcessDefinitionDetailPage params={{ id: workflowBound.id }} />)
  await screen.findByRole('heading', { name: workflowBound.name })

  const calledUrls = jest.mocked(apiCall).mock.calls.map(([url]) => String(url))
  expect(calledUrls.some((url) => url.startsWith('/api/workflows/definitions'))).toBe(false)
})

it('queries /api/workflows/definitions on the detail page when the user can manage processes and view workflows', async () => {
  const workflowBound = { ...definition, workflowId: 'claims.intake' }
  jest.mocked(useBackendChromePolicy).mockReturnValue({
    state: 'ready',
    features: [view, manage, 'workflows.definitions.view'],
  })
  jest.mocked(apiCall).mockImplementation(async (path) => {
    const result = path === `/api/agent_orchestrator/processes/${workflowBound.id}`
      ? { definition: workflowBound }
      : String(path).startsWith('/api/workflows/definitions')
        ? { data: [{ workflowId: 'claims.intake', definition: { steps: [{ stepId: 's1', milestone: 'processed' }] } }] }
        : { items: [] }
    return { ok: true, status: 200, result } as Awaited<ReturnType<typeof apiCall>>
  })

  renderWithProviders(<ProcessDefinitionDetailPage params={{ id: workflowBound.id }} />)
  await screen.findByRole('heading', { name: workflowBound.name })

  await waitFor(() => {
    const workflowCall = jest.mocked(apiCall).mock.calls.find(([url]) =>
      String(url).startsWith('/api/workflows/definitions'),
    )
    expect(workflowCall?.[0]).toBe('/api/workflows/definitions?workflowId=claims.intake&limit=1')
    expect(new Headers((workflowCall?.[1] as RequestInit | undefined)?.headers).get('x-om-forbidden-redirect')).toBe('0')
  })
})
