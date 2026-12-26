/**
 * @jest-environment jsdom
 */

/**
 * Portal task pages.
 *
 * Three properties, and the first is the one that is easy to lose in a refactor:
 * a portal page without a sibling `page.meta.ts` is not "unguarded by default",
 * it is SILENTLY PUBLIC — the `(frontend)` catch-all reads that file and nothing
 * else enforces the route. So the guards are asserted as data, not exercised
 * through a render.
 *
 * The other two: the list renders what the API returned (and nothing it decides
 * for itself), and an unknown `formKey` degrades to the built-in form with a
 * visible notice rather than a blank screen.
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { metadata as listMeta } from '../[orgSlug]/portal/tasks/page.meta'
import { metadata as detailMeta } from '../[orgSlug]/portal/tasks/[id]/page.meta'
import PortalTasksPage from '../[orgSlug]/portal/tasks/page'
import PortalTaskDetailPage from '../[orgSlug]/portal/tasks/[id]/page'
import { clearTaskFormRenderers, registerTaskFormRenderer } from '../../lib/task-form-registry'

const mockApiCall = jest.fn()
const mockPush = jest.fn()
const mockTranslations: Record<string, string> = {}
const portalEventHandlers: Array<{ pattern: string; handler: () => void }> = []

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href, ...rest }: { children: ReactNode; href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn() }),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useLocale: () => 'en',
  useT: () => (key: string, fallback?: string, params?: Record<string, unknown>) => {
    const template = mockTranslations[key] ?? fallback ?? key
    if (!params) return template
    return Object.entries(params).reduce(
      (text, [name, value]) => text.replace(`{${name}}`, String(value)),
      template,
    )
  },
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}))

jest.mock('@open-mercato/ui/portal/hooks/usePortalAppEvent', () => ({
  usePortalAppEvent: (pattern: string, handler: () => void) => {
    portalEventHandlers.push({ pattern, handler })
  },
}))

function taskRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'task-1',
    taskName: 'Confirm delivery address',
    description: null,
    status: 'PENDING',
    dueDate: null,
    createdAt: '2026-07-28T09:00:00.000Z',
    ...overrides,
  }
}

beforeEach(() => {
  mockApiCall.mockReset()
  mockPush.mockReset()
  for (const key of Object.keys(mockTranslations)) delete mockTranslations[key]
  portalEventHandlers.length = 0
  clearTaskFormRenderers()
})

describe('the page guards are declared', () => {
  test('the list page requires customer auth AND the portal view feature', () => {
    expect(listMeta.requireCustomerAuth).toBe(true)
    expect(listMeta.requireCustomerFeatures).toEqual(['portal.tasks.view'])
  })

  test('the list page declares a nav block so the grant alone lists it', () => {
    expect(listMeta.nav).toMatchObject({ labelKey: 'workflows.portal.tasks.nav', group: 'main' })
  })

  test('the DETAIL page is guarded too — a deep link is not a back door', () => {
    expect(detailMeta.requireCustomerAuth).toBe(true)
    expect(detailMeta.requireCustomerFeatures).toEqual(['portal.tasks.view'])
  })

  test('the detail page has no nav entry — it is reached from the list', () => {
    expect(detailMeta.nav).toBeUndefined()
  })

  test('reading is gated on `.view`, never on `.complete`', () => {
    // Completion is a separate grant the API enforces on its own. Requiring it
    // to READ would hide their own finished work from a view-only principal.
    for (const meta of [listMeta, detailMeta]) {
      expect(meta.requireCustomerFeatures).not.toContain('portal.tasks.complete')
    }
  })
})

describe('the list page', () => {
  test('renders the customer\'s tasks from the portal API', async () => {
    mockApiCall.mockResolvedValue({
      ok: true,
      status: 200,
      result: { ok: true, tasks: [taskRow(), taskRow({ id: 'task-2', taskName: 'Upload your VAT ID' })] },
    })

    render(<PortalTasksPage params={{ orgSlug: 'acme' }} />)

    await waitFor(() => expect(screen.getByText('Confirm delivery address')).toBeTruthy())
    expect(screen.getByText('Upload your VAT ID')).toBeTruthy()
    expect(mockApiCall).toHaveBeenCalledWith('/api/workflows/portal/tasks')
  })

  test('splits open work from finished work', async () => {
    mockApiCall.mockResolvedValue({
      ok: true,
      status: 200,
      result: {
        ok: true,
        tasks: [taskRow(), taskRow({ id: 'task-2', taskName: 'Old one', status: 'COMPLETED' })],
      },
    })

    render(<PortalTasksPage params={{ orgSlug: 'acme' }} />)

    await waitFor(() => expect(screen.getByText('Waiting on you')).toBeTruthy())
    expect(screen.getByText('Completed')).toBeTruthy()
  })

  test('an empty list says so rather than rendering an empty card', async () => {
    mockApiCall.mockResolvedValue({ ok: true, status: 200, result: { ok: true, tasks: [] } })

    render(<PortalTasksPage params={{ orgSlug: 'acme' }} />)

    await waitFor(() => expect(screen.getByText('Nothing needs you right now')).toBeTruthy())
  })

  test('subscribes to the portal-scoped assignment event so a new task appears without a reload', async () => {
    mockApiCall.mockResolvedValue({ ok: true, status: 200, result: { ok: true, tasks: [] } })

    render(<PortalTasksPage params={{ orgSlug: 'acme' }} />)
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(1))

    expect(portalEventHandlers[0].pattern).toBe('workflows.task.portal_assigned')

    await act(async () => {
      portalEventHandlers[0].handler()
    })
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(2))
  })
})

describe('the detail page', () => {
  function detailResponse(overrides: Record<string, unknown> = {}) {
    return {
      ok: true,
      status: 200,
      result: {
        ok: true,
        task: {
          id: 'task-1',
          taskName: 'Confirm delivery address',
          description: null,
          status: 'PENDING',
          dueDate: null,
          formSchema: { fields: [{ name: 'street', type: 'text', label: 'Street' }] },
          formData: null,
          entityBindings: null,
        },
        decisions: [],
        formKey: null,
        canComplete: true,
        ...overrides,
      },
    }
  }

  test('renders the completion form for the assignee', async () => {
    mockApiCall.mockResolvedValue(detailResponse())

    render(<PortalTaskDetailPage params={{ orgSlug: 'acme', id: 'task-1' }} />)

    await waitFor(() => expect(screen.getByText('Street')).toBeTruthy())
    expect(screen.getByText('Complete task')).toBeTruthy()
  })

  test('focuses and describes a missing Studio field, then clears the error after correction', async () => {
    mockTranslations['workflows.tasks.detail.validation.requiredField'] = 'Uzupełnij pole {field}.'
    mockApiCall.mockResolvedValueOnce(detailResponse({
      task: taskRow({ formSchema: { fields: [{ name: 'street', label: 'Street', required: true }] } }),
    })).mockResolvedValueOnce({ ok: true, status: 200, result: { ok: true } })

    render(<PortalTaskDetailPage params={{ orgSlug: 'acme', id: 'task-1' }} />)
    const street = await screen.findByRole('textbox', { name: /Street/ })
    const submit = screen.getByRole('button', { name: 'Complete task' })
    fireEvent.click(submit)
    expect(mockApiCall).toHaveBeenCalledTimes(1)
    expect(street).toHaveFocus()
    expect(street).toHaveAttribute('aria-required', 'true')
    expect(street).toHaveAttribute('aria-invalid', 'true')
    expect(street).toHaveAccessibleDescription('Uzupełnij pole Street.')
    expect(screen.getByRole('alert')).toHaveTextContent('Uzupełnij pole Street.')
    fireEvent.change(street, { target: { value: 'Garden Road' } })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(street).not.toHaveAttribute('aria-invalid')
    expect(street).not.toHaveAttribute('aria-describedby')
    fireEvent.click(submit)
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/acme/portal/tasks'))
    expect(mockApiCall).toHaveBeenLastCalledWith('/api/workflows/portal/tasks/task-1/complete',
      expect.objectContaining({ body: JSON.stringify({ formData: { street: 'Garden Road' } }) }))
  })

  test.each(['', '   '])('preserves canonical presence-only validation for a supplied value %j', async (value) => {
    mockApiCall.mockResolvedValueOnce(detailResponse({
      task: taskRow({ formSchema: { fields: [{ name: 'street', type: 'text', label: 'Street', required: true }] } }),
    })).mockResolvedValueOnce({ ok: true, status: 200, result: { ok: true } })

    render(<PortalTaskDetailPage params={{ orgSlug: 'acme', id: 'task-1' }} />)
    const street = await screen.findByRole('textbox', { name: /Street/ })
    fireEvent.change(street, { target: { value: 'Example road' } })
    fireEvent.change(street, { target: { value } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Complete task' })) })
    expect(mockApiCall).toHaveBeenCalledTimes(2)
    expect(JSON.parse(mockApiCall.mock.calls[1][1].body).formData).toEqual({ street: value })
  })

  test('links field feedback to select and long-text controls', async () => {
    mockApiCall.mockResolvedValue(detailResponse({
      task: taskRow({ formSchema: {
        properties: {
          delivery: { title: 'Delivery', type: 'string', enum: ['Courier', 'Pickup'] },
          notes: { title: 'Delivery note', type: 'string', description: 'Instructions for delivery' },
        },
        required: ['delivery', 'notes'],
      } }),
    }))
    render(<PortalTaskDetailPage params={{ orgSlug: 'acme', id: 'task-1' }} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Complete task' }))
    const delivery = screen.getByRole('combobox')
    const notes = screen.getByRole('textbox', { name: /Delivery note/ })
    expect(delivery).toHaveFocus()
    expect(delivery).toHaveAccessibleDescription('Delivery is required.')
    expect(notes).toHaveAccessibleDescription('Delivery note is required.')
    fireEvent.change(notes, { target: { value: 'Ring bell' } })
    expect(notes).not.toHaveAttribute('aria-invalid')
    expect(screen.getByRole('alert')).toHaveTextContent('Delivery is required.')
  })

  test('validates named decisions, preserves zero and false, and prevents duplicate submission', async () => {
    let finish!: () => void
    mockApiCall.mockResolvedValueOnce(detailResponse({
      task: taskRow({ formSchema: {
        properties: { count: { type: 'number', title: 'Count' }, gift: { type: 'boolean', title: 'Gift' } },
        required: ['count', 'gift'],
      } }),
      decisions: [{ id: 'confirm', label: 'Confirm' }],
    })).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ ok: true, status: 200, result: { ok: true } })
    }))

    render(<PortalTaskDetailPage params={{ orgSlug: 'acme', id: 'task-1' }} />)
    const confirm = await screen.findByRole('button', { name: 'Confirm' })
    const count = screen.getByRole('spinbutton')
    const gift = screen.getByRole('checkbox')
    fireEvent.click(confirm)
    expect(mockApiCall).toHaveBeenCalledTimes(1)
    expect(count).toHaveFocus()
    expect(gift).toHaveAttribute('aria-invalid', 'true')
    fireEvent.change(count, { target: { value: '0' } })
    expect(count).toHaveFocus()
    fireEvent.click(gift)
    fireEvent.click(gift)
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(confirm)
    expect(confirm).toBeDisabled()
    fireEvent.click(confirm)
    expect(mockApiCall).toHaveBeenCalledTimes(2)
    expect(JSON.parse(mockApiCall.mock.calls[1][1].body)).toEqual({ formData: { count: 0, gift: false }, decisionId: 'confirm' })
    await act(async () => { finish() })
    expect(mockPush).toHaveBeenCalledTimes(1)
  })

  test('only describes rejected fields present in the form and keeps server details private', async () => {
    mockApiCall.mockResolvedValueOnce(detailResponse()).mockResolvedValueOnce({
      ok: false, status: 400,
      result: { ok: false, code: 'FORM_VALIDATION_FAILED', error: 'internal actor', invalidFields: ['staffId', 'street'] },
    })
    render(<PortalTaskDetailPage params={{ orgSlug: 'acme', id: 'task-1' }} />)
    const street = await screen.findByRole('textbox', { name: 'Street' })
    fireEvent.change(street, { target: { value: 'Garden' } })
    fireEvent.click(screen.getByRole('button', { name: 'Complete task' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Check the value for Street.')
    expect(street).toHaveFocus()
    expect(street).toHaveAccessibleDescription('Check the value for Street.')
    expect(document.body).not.toHaveTextContent(/internal actor|staffId/)
    fireEvent.change(street, { target: { value: 'Garden Road' } })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  test('provides a focusable validation summary for a registered renderer', async () => {
    registerTaskFormRenderer({
      formKey: 'examples:delivery',
      Renderer: ({ onChange }) => <button type="button" onClick={() => onChange({ street: 'Garden Road' })}>Use home</button>,
    })
    mockApiCall.mockResolvedValueOnce(detailResponse({
      formKey: 'examples:delivery',
      task: taskRow({ formSchema: { fields: [{ name: 'street', label: 'Street', required: true }] } }),
    }))
    render(<PortalTaskDetailPage params={{ orgSlug: 'acme', id: 'task-1' }} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Complete task' }))
    expect(screen.getByRole('alert')).toHaveFocus()
    expect(screen.getByRole('alert')).toHaveTextContent('Street is required.')
    expect(mockApiCall).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Use home' }))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  test.each([
    [400, { invalidFields: ['staffId'] }, 'Check your answers and try again.'],
    [400, { code: 'UNKNOWN_DECISION' }, 'This choice is no longer available. Reload the task and choose again.'],
    [409, { guardId: 'staffId' }, 'This task cannot be completed yet because a precondition is not met.'],
    [404, {}, 'Task not available'],
    [500, {}, 'Could not submit this task.'],
  ] as const)('maps a %s response to safe local text', async (status, details, message) => {
    mockApiCall.mockResolvedValueOnce(detailResponse()).mockResolvedValueOnce({
      ok: false, status, result: { ok: false, error: 'internal actor', ...details },
    })
    render(<PortalTaskDetailPage params={{ orgSlug: 'acme', id: 'task-1' }} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Complete task' }))
    expect(await screen.findByText(message)).toBeTruthy()
    expect(document.body).not.toHaveTextContent(/internal actor|staffId/)
    expect(mockPush).not.toHaveBeenCalled()
  })

  test('an unknown formKey degrades to the built-in form WITH a visible notice', async () => {
    // The registry is a lookup, never a gate: a blank screen is the one outcome
    // this must never produce, and a silent fallback is the other.
    mockApiCall.mockResolvedValue(detailResponse({ formKey: 'enterprise:credit-check' }))

    render(<PortalTaskDetailPage params={{ orgSlug: 'acme', id: 'task-1' }} />)

    await waitFor(() =>
      expect(
        screen.getByText(
          'This task asks for the "enterprise:credit-check" form, which is not available here. The standard form is shown instead.',
        ),
      ).toBeTruthy(),
    )
    // The built-in form is still there — the notice replaces nothing.
    expect(screen.getByText('Street')).toBeTruthy()
    expect(screen.getByText('Complete task')).toBeTruthy()
  })

  test('authored decisions REPLACE the generic complete button', async () => {
    mockApiCall.mockResolvedValue(
      detailResponse({
        decisions: [
          { id: 'approve', label: 'Approve' },
          { id: 'reject', label: { en: 'Reject' } },
        ],
      }),
    )

    render(<PortalTaskDetailPage params={{ orgSlug: 'acme', id: 'task-1' }} />)

    await waitFor(() => expect(screen.getByText('Approve')).toBeTruthy())
    expect(screen.getByText('Reject')).toBeTruthy()
    expect(screen.queryByText('Complete task')).toBeNull()
  })

  test('a reader who may not act gets the work read-only, with the reason', async () => {
    mockApiCall.mockResolvedValue(detailResponse({ canComplete: false }))

    render(<PortalTaskDetailPage params={{ orgSlug: 'acme', id: 'task-1' }} />)

    await waitFor(() =>
      expect(
        screen.getByText(
          'You can see this task because it belongs to your company. Only the person it is assigned to can complete it.',
        ),
      ).toBeTruthy(),
    )
    expect(screen.queryByText('Complete task')).toBeNull()
  })

  function hostTask(href: string | null) {
    return {
      id: 'task-1',
      taskName: 'Confirm delivery address',
      description: null,
      status: 'PENDING',
      dueDate: null,
      formSchema: { fields: [{ name: 'street', type: 'text', label: 'Street' }] },
      formData: null,
      entityBindings: null,
      completion: { surface: 'host', href },
    }
  }

  test('a host-owned task (issue #7179) offers no generic form and links to a portal host page', async () => {
    mockApiCall.mockResolvedValue(detailResponse({ task: hostTask('/acme/portal/returns/r-1') }))

    render(<PortalTaskDetailPage params={{ orgSlug: 'acme', id: 'task-1' }} />)

    await waitFor(() => expect(screen.getByTestId('portal-task-host-completion')).toBeTruthy())
    expect(screen.getByTestId('portal-task-host-completion-link').getAttribute('href')).toBe('/acme/portal/returns/r-1')
    expect(screen.queryByText('Complete task')).toBeNull()
    expect(screen.queryByText('Street')).toBeNull()
  })

  test.each([
    ['a backend href', '/backend/refunds/r-1/approve'],
    ['another organization\'s portal', '/globex/portal/returns/r-1'],
    ['no href', null],
  ])('a host-owned task with %s explains where the work happens instead of linking', async (_label, href) => {
    mockApiCall.mockResolvedValue(detailResponse({ task: hostTask(href) }))

    render(<PortalTaskDetailPage params={{ orgSlug: 'acme', id: 'task-1' }} />)

    await waitFor(() =>
      expect(
        screen.getByText(
          'This task is completed outside this portal, so there is nothing to submit here. Contact us if you are unsure how to proceed.',
        ),
      ).toBeTruthy(),
    )
    expect(screen.queryByTestId('portal-task-host-completion-link')).toBeNull()
    expect(screen.queryByText('Complete task')).toBeNull()
  })

  test('a host-owned task the reader may not act on stays read-only', async () => {
    mockApiCall.mockResolvedValue(
      detailResponse({ canComplete: false, task: hostTask('/acme/portal/returns/r-1') }),
    )

    render(<PortalTaskDetailPage params={{ orgSlug: 'acme', id: 'task-1' }} />)

    await waitFor(() =>
      expect(
        screen.getByText(
          'You can see this task because it belongs to your company. Only the person it is assigned to can complete it.',
        ),
      ).toBeTruthy(),
    )
    expect(screen.queryByTestId('portal-task-host-completion')).toBeNull()
  })

  test('a host veto closes the form and renders the host message', async () => {
    mockTranslations['host.tasks.contractNotSigned'] = 'Sign the contract first.'
    mockApiCall.mockResolvedValue(
      detailResponse({
        canComplete: false,
        completionGuard: {
          guardId: 'host.signed-contract',
          code: 'CONTRACT_NOT_SIGNED',
          messageKey: 'host.tasks.contractNotSigned',
        },
      }),
    )

    render(<PortalTaskDetailPage params={{ orgSlug: 'acme', id: 'task-1' }} />)

    const notice = await screen.findByTestId('portal-task-completion-guard')
    expect(notice.textContent).toBe('Sign the contract first.')
    expect(notice.getAttribute('data-guard-code')).toBe('CONTRACT_NOT_SIGNED')
    expect(screen.queryByText('Complete task')).toBeNull()
    expect(screen.queryByText('Street')).toBeNull()
  })

  test('a guard without a known message key falls back to the generic guard notice', async () => {
    mockApiCall.mockResolvedValue(
      detailResponse({
        canComplete: false,
        completionGuard: { guardId: 'host.broken', code: 'COMPLETION_GUARD_FAILED', messageKey: null },
      }),
    )

    render(<PortalTaskDetailPage params={{ orgSlug: 'acme', id: 'task-1' }} />)

    const notice = await screen.findByTestId('portal-task-completion-guard')
    expect(notice.textContent).toBe('This task cannot be completed yet because a precondition is not met.')
    expect(notice.getAttribute('data-guard-code')).toBe('COMPLETION_GUARD_FAILED')
    expect(screen.queryByText('Complete task')).toBeNull()
  })

  test('a guard that allows leaves the completion form in place', async () => {
    mockApiCall.mockResolvedValue(detailResponse({ canComplete: true, completionGuard: null }))

    render(<PortalTaskDetailPage params={{ orgSlug: 'acme', id: 'task-1' }} />)

    await waitFor(() => expect(screen.getByText('Complete task')).toBeTruthy())
    expect(screen.queryByTestId('portal-task-completion-guard')).toBeNull()
  })

  test('a 404 renders the neutral not-available message, never an error dump', async () => {
    mockApiCall.mockResolvedValue({ ok: false, status: 404, result: { ok: false, error: 'Task not found' } })

    render(<PortalTaskDetailPage params={{ orgSlug: 'acme', id: 'task-1' }} />)

    await waitFor(() => expect(screen.getByText('Task not available')).toBeTruthy())
  })
})
