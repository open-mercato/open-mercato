/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom'
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { emitOrganizationScopeChanged } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { apiCall, readApiResultOrThrow, type ApiCallResult } from '@open-mercato/ui/backend/utils/apiCall'
import type { CrudField } from '@open-mercato/ui/backend/CrudForm'
import type { OrganizationTreeNode } from '@open-mercato/core/modules/directory/lib/tree'
import CreateOrganizationPage from '../page'

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeCallResult<T>(result: T | null, ok = true, status = ok ? 200 : 500): ApiCallResult<T> {
  return {
    ok,
    status,
    result,
    response: new Response(result === null ? null : JSON.stringify(result), { status }),
    cacheStatus: null,
  }
}

const mockTranslate = (_key: string, fallback?: string) => fallback ?? _key

let latestFormValues: Record<string, unknown> = {}

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/i18n/context'),
  useT: () => mockTranslate,
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/core/modules/directory/components/TenantSelect', () => ({
  TenantSelect: ({
    id,
    value,
    onChange,
    emptyOptionLabel,
  }: {
    id?: string
    value?: string | null
    onChange?: (next: string | null) => void
    emptyOptionLabel?: string
  }) => (
    <select
      id={id}
      aria-label="Tenant"
      value={value ?? ''}
      onChange={(event) => onChange?.(event.target.value ? event.target.value : null)}
    >
      <option value="">{emptyOptionLabel ?? 'Select tenant'}</option>
      <option value="tenant-a">Tenant A</option>
      <option value="tenant-b">Tenant B</option>
      <option value="tenant-c">Tenant C</option>
    </select>
  ),
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: ({
    fields,
    initialValues,
  }: {
    fields: CrudField[]
    initialValues?: Record<string, unknown>
  }) => {
    const [values, setValues] = React.useState<Record<string, unknown>>(() => initialValues ?? {})
    latestFormValues = values
    return (
      <form data-testid="crud-form-mock">
        {fields.map((field) => {
          if (field.type !== 'custom' || !('component' in field) || !field.component) return null
          return (
            <div key={field.id} data-testid={`field-${field.id}`}>
              <label htmlFor={field.id}>{field.label}</label>
              {field.component({
                id: field.id,
                value: values[field.id],
                values,
                setValue: (next: unknown) => setValues((prev) => ({ ...prev, [field.id]: next })),
                setFormValue: (key: string, next: unknown) =>
                  setValues((prev) => ({ ...prev, [key]: next })),
              })}
            </div>
          )
        })}
      </form>
    )
  },
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  readApiResultOrThrow: jest.fn(),
}))

const mockedApiCall = apiCall as jest.MockedFunction<typeof apiCall>
const mockedReportTelemetryError = reportTelemetryError as jest.MockedFunction<typeof reportTelemetryError>

type TreeRequestRecord = {
  url: string
  signal?: AbortSignal
  deferred: Deferred<ApiCallResult<{ items: OrganizationTreeNode[] }>>
}

function setupApiMock(options: {
  isSuperAdmin: boolean
  rolesError?: Error
  rolesDeferred?: Deferred<ApiCallResult<{ isSuperAdmin?: boolean }>>
}) {
  const treeRequests: TreeRequestRecord[] = []
  let rolesSignal: AbortSignal | undefined
  let rolesInit: RequestInit | undefined

  mockedApiCall.mockImplementation((input, init) => {
    const url = String(input)
    if (url.startsWith('/api/auth/roles')) {
      rolesSignal = init?.signal ?? undefined
      rolesInit = init
      if (options.rolesDeferred) {
        return options.rolesDeferred.promise as Promise<ApiCallResult<Record<string, unknown>>>
      }
      if (options.rolesError) {
        return Promise.reject(options.rolesError)
      }
      return Promise.resolve(makeCallResult({ isSuperAdmin: options.isSuperAdmin })) as Promise<ApiCallResult<Record<string, unknown>>>
    }
    if (url.startsWith('/api/directory/organizations?')) {
      const deferred = createDeferred<ApiCallResult<{ items: OrganizationTreeNode[] }>>()
      treeRequests.push({ url, signal: init?.signal ?? undefined, deferred })
      return deferred.promise as Promise<ApiCallResult<Record<string, unknown>>>
    }
    throw new Error(`Unexpected apiCall URL: ${url}`)
  })

  return {
    treeRequests,
    getRolesSignal: () => rolesSignal,
    getRolesInit: () => rolesInit,
  }
}

let scopeCounter = 0

describe('CreateOrganizationPage tree loading', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    latestFormValues = {}
  })

  it('issues only one initial tree read for a superadmin and ignores a late initial response after switching tenants', async () => {
    const { treeRequests } = setupApiMock({ isSuperAdmin: true })
    renderWithProviders(<CreateOrganizationPage />)

    const tenantSelect = await screen.findByLabelText('Tenant')
    expect(treeRequests).toHaveLength(1)
    expect(readApiResultOrThrow).not.toHaveBeenCalled()
    expect(treeRequests[0].url).toBe('/api/directory/organizations?view=tree&includeInactive=true')
    expect(treeRequests[0].signal?.aborted).toBe(false)
    expect(screen.getByLabelText('Parent')).toBeDisabled()
    expect(screen.getByText('Loading organizations…')).toBeInTheDocument()

    fireEvent.change(tenantSelect, { target: { value: 'tenant-b' } })

    await waitFor(() => expect(treeRequests).toHaveLength(2))
    expect(treeRequests[0].signal?.aborted).toBe(true)
    expect(treeRequests[1].url).toBe('/api/directory/organizations?view=tree&includeInactive=true&tenantId=tenant-b')

    await act(async () => {
      treeRequests[1].deferred.resolve(
        makeCallResult({ items: [{ id: 'org-b1', name: 'Tenant B Child', isActive: true }] }),
      )
    })

    expect(await screen.findByLabelText('Tenant B Child')).toBeInTheDocument()
    expect(screen.getByLabelText('Parent')).toBeEnabled()
    expect(screen.getByRole('option', { name: 'Tenant B Child' })).toBeInTheDocument()

    await act(async () => {
      treeRequests[0].deferred.resolve(
        makeCallResult({ items: [{ id: 'org-stale', name: 'Stale Initial Child', isActive: true }] }),
      )
    })

    expect(screen.getByLabelText('Tenant B Child')).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Tenant B Child' })).toBeInTheDocument()
    expect(screen.queryByLabelText('Stale Initial Child')).not.toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'Stale Initial Child' })).not.toBeInTheDocument()
    expect(mockedReportTelemetryError).not.toHaveBeenCalled()
  })

  it('keeps the selected tenant tree intact when a superseded request rejects or returns a non-OK response', async () => {
    const { treeRequests } = setupApiMock({ isSuperAdmin: true })
    renderWithProviders(<CreateOrganizationPage />)

    const tenantSelect = await screen.findByLabelText('Tenant')
    expect(treeRequests).toHaveLength(1)

    fireEvent.change(tenantSelect, { target: { value: 'tenant-b' } })
    await waitFor(() => expect(treeRequests).toHaveLength(2))

    await act(async () => {
      treeRequests[1].deferred.resolve(
        makeCallResult({ items: [{ id: 'org-b1', name: 'Tenant B Org', isActive: true }] }),
      )
    })
    expect(await screen.findByLabelText('Tenant B Org')).toBeInTheDocument()

    await act(async () => {
      treeRequests[0].deferred.reject(new Error('Network timeout'))
    })
    expect(screen.getByLabelText('Tenant B Org')).toBeInTheDocument()
    expect(mockedReportTelemetryError).not.toHaveBeenCalled()

    fireEvent.change(tenantSelect, { target: { value: 'tenant-c' } })
    await waitFor(() => expect(treeRequests).toHaveLength(3))
    expect(screen.queryByLabelText('Tenant B Org')).not.toBeInTheDocument()

    fireEvent.change(tenantSelect, { target: { value: 'tenant-a' } })
    await waitFor(() => expect(treeRequests).toHaveLength(4))
    expect(treeRequests[2].signal?.aborted).toBe(true)

    await act(async () => {
      treeRequests[3].deferred.resolve(
        makeCallResult({ items: [{ id: 'org-a1', name: 'Tenant A Org', isActive: true }] }),
      )
    })
    expect(await screen.findByLabelText('Tenant A Org')).toBeInTheDocument()

    await act(async () => {
      treeRequests[2].deferred.resolve(makeCallResult(null, false, 500))
    })
    expect(screen.getByLabelText('Tenant A Org')).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Tenant A Org' })).toBeInTheDocument()
    expect(screen.getByLabelText('Parent')).toBeEnabled()
  })

  it('clears parentId and childIds in form state when switching to a different tenant', async () => {
    const { treeRequests } = setupApiMock({ isSuperAdmin: true })
    renderWithProviders(<CreateOrganizationPage />)

    const tenantSelect = await screen.findByLabelText('Tenant')
    fireEvent.change(tenantSelect, { target: { value: 'tenant-a' } })
    await waitFor(() => expect(treeRequests).toHaveLength(2))

    await act(async () => {
      treeRequests[1].deferred.resolve(
        makeCallResult({
          items: [
            { id: 'org-a1', name: 'Tenant A Parent', isActive: true },
            { id: 'org-a2', name: 'Tenant A Child', isActive: true },
          ],
        }),
      )
    })

    fireEvent.change(screen.getByLabelText('Parent'), { target: { value: 'org-a1' } })
    fireEvent.click(await screen.findByLabelText('Tenant A Child'))
    expect(latestFormValues.parentId).toBe('org-a1')
    expect(latestFormValues.childIds).toEqual(['org-a2'])

    // Re-selecting the same tenant must preserve existing parent/child selections
    fireEvent.change(tenantSelect, { target: { value: 'tenant-a' } })
    expect(latestFormValues.parentId).toBe('org-a1')
    expect(latestFormValues.childIds).toEqual(['org-a2'])
    expect(treeRequests).toHaveLength(2)

    fireEvent.change(tenantSelect, { target: { value: 'tenant-b' } })
    await waitFor(() => expect(treeRequests).toHaveLength(3))
    expect(latestFormValues.parentId).toBe('')
    expect(latestFormValues.childIds).toEqual([])

    await act(async () => {
      treeRequests[2].deferred.resolve(
        makeCallResult({
          items: [
            { id: 'org-b1', name: 'Tenant B Parent', isActive: true },
            { id: 'org-b2', name: 'Tenant B Child', isActive: true },
          ],
        }),
      )
    })

    fireEvent.change(screen.getByLabelText('Parent'), { target: { value: 'org-b1' } })
    fireEvent.click(await screen.findByLabelText('Tenant B Child'))
    expect(latestFormValues.parentId).toBe('org-b1')
    expect(latestFormValues.childIds).toEqual(['org-b2'])

    // Switching back to empty tenant selection also resets parentId and childIds
    fireEvent.change(tenantSelect, { target: { value: '' } })
    await waitFor(() => expect(treeRequests).toHaveLength(4))
    expect(latestFormValues.parentId).toBe('')
    expect(latestFormValues.childIds).toEqual([])
  })

  it('handles empty tenant selection, active network failures (with telemetry), and active non-OK responses', async () => {
    const { treeRequests } = setupApiMock({ isSuperAdmin: true })
    renderWithProviders(<CreateOrganizationPage />)

    const tenantSelect = await screen.findByLabelText('Tenant')
    fireEvent.change(tenantSelect, { target: { value: 'tenant-b' } })
    await waitFor(() => expect(treeRequests).toHaveLength(2))

    await act(async () => {
      treeRequests[1].deferred.resolve(
        makeCallResult({ items: [{ id: 'org-b1', name: 'Tenant B Org', isActive: true }] }),
      )
    })
    expect(await screen.findByLabelText('Tenant B Org')).toBeInTheDocument()

    fireEvent.change(tenantSelect, { target: { value: '' } })
    await waitFor(() => expect(treeRequests).toHaveLength(3))
    expect(treeRequests[2].url).toBe('/api/directory/organizations?view=tree&includeInactive=true')
    expect(screen.queryByLabelText('Tenant B Org')).not.toBeInTheDocument()

    await act(async () => {
      treeRequests[2].deferred.resolve(makeCallResult({ items: [] }))
    })
    expect(await screen.findByText('No organizations available to assign.')).toBeInTheDocument()

    fireEvent.change(tenantSelect, { target: { value: 'tenant-c' } })
    await waitFor(() => expect(treeRequests).toHaveLength(4))
    const networkError = new Error('Service unavailable')
    await act(async () => {
      treeRequests[3].deferred.reject(networkError)
    })
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Failed to load organizations')
    expect(alert).toHaveClass('text-status-error-text')
    expect(screen.getByLabelText('Parent')).toBeDisabled()
    expect(mockedReportTelemetryError).toHaveBeenCalledTimes(1)
    expect(mockedReportTelemetryError).toHaveBeenCalledWith(networkError, {
      module: 'directory',
      code: 'directory.organizations_tree_load_failed',
    })

    fireEvent.change(tenantSelect, { target: { value: 'tenant-a' } })
    await waitFor(() => expect(treeRequests).toHaveLength(5))
    await act(async () => {
      treeRequests[4].deferred.resolve(
        makeCallResult({ items: [{ id: 'org-ignored', name: 'Should Not Render', isActive: true }] }, false, 500),
      )
    })
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load organizations')
    expect(screen.getByLabelText('Parent')).toBeDisabled()
    expect(screen.queryByLabelText('Should Not Render')).not.toBeInTheDocument()
  })

  it('loads the tree once for a regular administrator and cancels stale loads across scope changes', async () => {
    const { treeRequests } = setupApiMock({ isSuperAdmin: false })
    renderWithProviders(<CreateOrganizationPage />)

    await waitFor(() => expect(treeRequests).toHaveLength(1))
    expect(screen.queryByLabelText('Tenant')).not.toBeInTheDocument()
    expect(treeRequests[0].url).toBe('/api/directory/organizations?view=tree&includeInactive=true')

    scopeCounter += 1
    act(() => {
      emitOrganizationScopeChanged({ organizationId: `org-next-${scopeCounter}`, tenantId: 'tenant-a' })
    })

    await waitFor(() => expect(treeRequests).toHaveLength(2))
    expect(treeRequests[0].signal?.aborted).toBe(true)

    await act(async () => {
      treeRequests[1].deferred.resolve(
        makeCallResult({ items: [{ id: 'org-scope-2', name: 'Updated Scope Org', isActive: true }] }),
      )
    })
    expect(await screen.findByLabelText('Updated Scope Org')).toBeInTheDocument()

    await act(async () => {
      treeRequests[0].deferred.resolve(
        makeCallResult({ items: [{ id: 'org-scope-1', name: 'Old Scope Org', isActive: true }] }),
      )
    })
    expect(screen.getByLabelText('Updated Scope Org')).toBeInTheDocument()
    expect(screen.queryByLabelText('Old Scope Org')).not.toBeInTheDocument()
  })

  it('aborts the first mount under React.StrictMode and renders only the active tree', async () => {
    const { treeRequests } = setupApiMock({ isSuperAdmin: true })
    renderWithProviders(<CreateOrganizationPage />, { reactStrictMode: true })

    await waitFor(() => expect(treeRequests).toHaveLength(2))
    expect(treeRequests[0].signal?.aborted).toBe(true)
    expect(treeRequests[1].signal?.aborted).toBe(false)

    await act(async () => {
      treeRequests[1].deferred.resolve(
        makeCallResult({ items: [{ id: 'org-live', name: 'Active StrictMode Org', isActive: true }] }),
      )
    })
    expect(await screen.findByLabelText('Active StrictMode Org')).toBeInTheDocument()

    await act(async () => {
      treeRequests[0].deferred.resolve(
        makeCallResult({ items: [{ id: 'org-strict-stale', name: 'Stale StrictMode Org', isActive: true }] }),
      )
    })
    expect(screen.getByLabelText('Active StrictMode Org')).toBeInTheDocument()
    expect(screen.queryByLabelText('Stale StrictMode Org')).not.toBeInTheDocument()
  })

  it('aborts pending requests cleanly on unmount', async () => {
    const { treeRequests, getRolesSignal } = setupApiMock({ isSuperAdmin: true })
    const { unmount } = renderWithProviders(<CreateOrganizationPage />)

    await waitFor(() => expect(treeRequests).toHaveLength(1))
    unmount()

    expect(treeRequests[0].signal?.aborted).toBe(true)
    expect(getRolesSignal()?.aborted).toBe(true)

    await act(async () => {
      treeRequests[0].deferred.resolve(
        makeCallResult({ items: [{ id: 'org-after-unmount', name: 'Late Unmount Org', isActive: true }] }),
      )
    })
  })

  it('suppresses forbidden redirects on the role probe and reports unexpected role check failures', async () => {
    const rolesDeferred = createDeferred<ApiCallResult<{ isSuperAdmin?: boolean }>>()
    const forbiddenMock = setupApiMock({ isSuperAdmin: false, rolesDeferred })
    const { unmount } = renderWithProviders(<CreateOrganizationPage />)
    await waitFor(() => expect(forbiddenMock.getRolesInit()).toBeDefined())
    expect(forbiddenMock.getRolesInit()?.headers).toEqual({ 'x-om-forbidden-redirect': '0' })

    await act(async () => {
      rolesDeferred.resolve(makeCallResult({ isSuperAdmin: true }, false, 403))
    })
    expect(screen.queryByLabelText('Tenant')).not.toBeInTheDocument()
    expect(mockedReportTelemetryError).not.toHaveBeenCalled()
    unmount()

    const roleError = new Error('Role probe failed')
    setupApiMock({ isSuperAdmin: false, rolesError: roleError })
    renderWithProviders(<CreateOrganizationPage />)
    await waitFor(() => {
      expect(mockedReportTelemetryError).toHaveBeenCalledWith(roleError, {
        module: 'directory',
        code: 'directory.actor_role_check_failed',
      })
    })
    expect(screen.queryByLabelText('Tenant')).not.toBeInTheDocument()
  })
})
