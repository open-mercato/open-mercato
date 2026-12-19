/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { PersonCompaniesSection } from '../PersonCompaniesSection'

const flashMock = jest.fn()
const apiCallOrThrowMock = jest.fn()
const readApiResultOrThrowMock = jest.fn()
const confirmMock = jest.fn(async () => true)

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: (...args: unknown[]) => confirmMock(...args),
    ConfirmDialogElement: null,
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => flashMock(...args),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: (...args: unknown[]) => apiCallOrThrowMock(...args),
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrowMock(...args),
}))

jest.mock('../CompanyCard', () => ({
  CompanyCard: ({
    data,
    onUnlink,
    unlinkLabel,
  }: {
    data: { displayName: string }
    onUnlink?: () => void
    unlinkLabel?: string
  }) => (
    <div>
      <span>{data.displayName}</span>
      {onUnlink ? (
        <button type="button" onClick={() => onUnlink()}>{unlinkLabel ?? 'Unlink'}</button>
      ) : null}
    </div>
  ),
}))

jest.mock('@open-mercato/ui/primitives/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) => (open ? <div>{children}</div> : null),
  DialogContent: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => <div data-testid="dialog-content" {...props}>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

describe('PersonCompaniesSection', () => {
  beforeEach(() => {
    flashMock.mockReset()
    apiCallOrThrowMock.mockReset()
    readApiResultOrThrowMock.mockReset()
    confirmMock.mockReset()
    confirmMock.mockResolvedValue(true)
  })

  it('shows linked companies without link-management actions for viewers', async () => {
    readApiResultOrThrowMock.mockResolvedValue({
      items: [{ companyId: 'company-1', displayName: 'Alpha Corp' }],
      totalPages: 1,
    })

    renderWithProviders(
      <PersonCompaniesSection
        personId="person-1"
        personName="Lena Ortiz"
        canManage={false}
        initialLinkedCompanies={[{ id: 'company-1', displayName: 'Alpha Corp', isPrimary: true }]}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    expect(await screen.findByText('Alpha Corp')).toBeInTheDocument()
    expect(screen.getByPlaceholderText('Search linked companies…')).toBeEnabled()
    expect(screen.queryByRole('button', { name: /^(manage links|unlink)$/i })).toBeNull()
    expect(apiCallOrThrowMock).not.toHaveBeenCalled()
  })

  it('selects visible companies and refreshes the linked summary immediately after apply', async () => {
    let linkedItems = [
      {
        linkId: 'link-1',
        companyId: 'company-1',
        displayName: 'Alpha Corp',
        isPrimary: true,
        subtitle: 'Industry, Warsaw',
        profile: null,
        billing: null,
        primaryAddress: null,
        tags: [],
        roles: [],
        activeDeal: null,
        lastContactAt: null,
        clv: null,
        status: null,
        lifecycleStage: null,
        temperature: null,
        renewalQuarter: null,
      },
    ]

    readApiResultOrThrowMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/customers/people/person-1/companies/enriched')) {
        return {
          items: linkedItems,
          totalPages: 1,
        }
      }
      if (url.startsWith('/api/customers/companies?')) {
        return {
          items: [
            {
              id: 'company-2',
              display_name: 'Beta Holdings',
              website_url: 'beta.example',
            },
          ],
          totalPages: 1,
        }
      }
      throw new Error(`Unexpected read: ${url}`)
    })

    apiCallOrThrowMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/customers/people/person-1/companies') {
        linkedItems = [
          ...linkedItems,
          {
            linkId: 'link-2',
            companyId: 'company-2',
            displayName: 'Beta Holdings',
            isPrimary: false,
            subtitle: 'beta.example',
            profile: null,
            billing: null,
            primaryAddress: null,
            tags: [],
            roles: [],
            activeDeal: null,
            lastContactAt: null,
            clv: null,
            status: null,
            lifecycleStage: null,
            temperature: null,
            renewalQuarter: null,
          },
        ]
        expect(init).toEqual(
          expect.objectContaining({
            method: 'POST',
            body: JSON.stringify({ companyId: 'company-2', isPrimary: false }),
          }),
        )
        return { ok: true }
      }
      throw new Error(`Unexpected write: ${url}`)
    })

    const onChanged = jest.fn()
    const runGuardedMutation = jest.fn(async <T,>(operation: () => Promise<T>) => operation())

    renderWithProviders(
      <PersonCompaniesSection
        personId="person-1"
        personName="Lena Ortiz"
        initialLinkedCompanies={[
          { id: 'company-1', displayName: 'Alpha Corp', isPrimary: true },
        ]}
        onChanged={onChanged}
        runGuardedMutation={runGuardedMutation}
      />,
    )

    expect(await screen.findByText('1 linked companies')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Manage links' }))
    const betaCheckbox = await screen.findByRole(
      'checkbox',
      { name: 'Select Beta Holdings' },
      { timeout: 10_000 },
    )
    fireEvent.click(betaCheckbox)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Link (person|company|deal)/ }))
    })

    await waitFor(() => {
      expect(screen.getByText('2 linked companies')).toBeInTheDocument()
    })
    expect(screen.getByText('Beta Holdings')).toBeInTheDocument()
    expect(onChanged).toHaveBeenCalled()
    expect(runGuardedMutation).toHaveBeenCalled()
  })

  it('navigates search results via numbered pagination', async () => {
    readApiResultOrThrowMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/customers/people/person-1/companies/enriched')) {
        return {
          items: [],
          totalPages: 1,
        }
      }
      const parsed = new URL(url, 'http://localhost')
      const page = Number(parsed.searchParams.get('page') ?? '1')
      if (page === 1) {
        return {
          items: [
            {
              id: 'company-2',
              display_name: 'Beta Holdings',
              website_url: 'beta.example',
            },
          ],
          totalPages: 2,
        }
      }
      return {
        items: [
          {
            id: 'company-3',
            display_name: 'Gamma Industries',
            website_url: 'gamma.example',
          },
        ],
        totalPages: 2,
      }
    })

    renderWithProviders(
      <PersonCompaniesSection
        personId="person-1"
        personName="Lena Ortiz"
        initialLinkedCompanies={[]}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Manage links' }))
    expect(await screen.findByText('Beta Holdings')).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Next$/ }))
    })

    expect(await screen.findByText('Gamma Industries')).toBeInTheDocument()
  })

  it('allows promoting another linked company to primary', async () => {
    const linkedItems = [
      {
        linkId: 'link-1',
        companyId: 'company-1',
        displayName: 'Alpha Corp',
        isPrimary: true,
        subtitle: 'alpha.example',
        profile: null,
        billing: null,
        primaryAddress: null,
        tags: [],
        roles: [],
        activeDeal: null,
        lastContactAt: null,
        clv: null,
        status: null,
        lifecycleStage: null,
        temperature: null,
        renewalQuarter: null,
      },
      {
        linkId: 'link-2',
        companyId: 'company-2',
        displayName: 'Beta Holdings',
        isPrimary: false,
        subtitle: 'beta.example',
        profile: null,
        billing: null,
        primaryAddress: null,
        tags: [],
        roles: [],
        activeDeal: null,
        lastContactAt: null,
        clv: null,
        status: null,
        lifecycleStage: null,
        temperature: null,
        renewalQuarter: null,
      },
    ]

    readApiResultOrThrowMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/customers/people/person-1/companies/enriched')) {
        return {
          items: linkedItems,
          totalPages: 1,
        }
      }
      if (url.includes('/api/customers/companies?ids=')) {
        return {
          items: [
            {
              id: 'company-1',
              display_name: 'Alpha Corp',
              website_url: 'alpha.example',
            },
            {
              id: 'company-2',
              display_name: 'Beta Holdings',
              website_url: 'beta.example',
            },
          ],
          totalPages: 1,
        }
      }
      if (url.startsWith('/api/customers/companies?')) {
        return {
          items: [
            {
              id: 'company-1',
              display_name: 'Alpha Corp',
              website_url: 'alpha.example',
            },
            {
              id: 'company-2',
              display_name: 'Beta Holdings',
              website_url: 'beta.example',
            },
          ],
          totalPages: 1,
        }
      }
      throw new Error(`Unexpected read: ${url}`)
    })

    apiCallOrThrowMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/customers/people/person-1/companies/company-2') {
        expect(init).toEqual(
          expect.objectContaining({
            method: 'PATCH',
            body: JSON.stringify({ isPrimary: true }),
          }),
        )
        return { ok: true }
      }
      throw new Error(`Unexpected write: ${url}`)
    })

    const onChanged = jest.fn()
    const runGuardedMutation = jest.fn(async <T,>(operation: () => Promise<T>) => operation())

    renderWithProviders(
      <PersonCompaniesSection
        personId="person-1"
        personName="Lena Ortiz"
        initialLinkedCompanies={[
          { id: 'company-1', displayName: 'Alpha Corp', isPrimary: true },
          { id: 'company-2', displayName: 'Beta Holdings', isPrimary: false },
        ]}
        onChanged={onChanged}
        runGuardedMutation={runGuardedMutation}
      />,
    )

    fireEvent.click(await screen.findByRole('button', { name: 'Manage links' }))
    await waitFor(() => expect(screen.getByText('Beta Holdings')).toBeInTheDocument())

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Set primary' }))
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Link (person|company|deal)/ }))
    })

    await waitFor(() => {
      expect(apiCallOrThrowMock).toHaveBeenCalledWith(
        '/api/customers/people/person-1/companies/company-2',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({ isPrimary: true }),
        }),
      )
    })
    expect(onChanged).toHaveBeenCalled()
  })

  it('unlinks a single company via the per-row action through the guarded mutation', async () => {
    let linked = [
      {
        linkId: 'link-1',
        companyId: 'company-1',
        displayName: 'Alpha Corp',
        isPrimary: true,
        subtitle: null,
        profile: null,
        billing: null,
        primaryAddress: null,
        tags: [],
        roles: [],
        activeDeal: null,
        lastContactAt: null,
        clv: null,
        status: null,
        lifecycleStage: null,
        temperature: null,
        renewalQuarter: null,
      },
    ]

    readApiResultOrThrowMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/customers/people/person-1/companies/enriched')) {
        return { items: linked, totalPages: 1 }
      }
      return { items: [], totalPages: 1 }
    })

    apiCallOrThrowMock.mockImplementation(async (url: string) => {
      if (url === '/api/customers/people/person-1/companies/company-1') {
        linked = []
        return { ok: true }
      }
      throw new Error(`Unexpected write: ${url}`)
    })

    const onChanged = jest.fn()
    const runGuardedMutation = jest.fn(async <T,>(operation: () => Promise<T>) => operation())

    renderWithProviders(
      <PersonCompaniesSection
        personId="person-1"
        personName="Lena Ortiz"
        initialLinkedCompanies={[
          { id: 'company-1', displayName: 'Alpha Corp', isPrimary: true },
        ]}
        onChanged={onChanged}
        runGuardedMutation={runGuardedMutation}
      />,
    )

    expect(await screen.findByText('Alpha Corp')).toBeInTheDocument()
    const unlinkButton = await screen.findByRole('button', { name: 'Unlink' })

    await act(async () => {
      fireEvent.click(unlinkButton)
    })

    expect(confirmMock).toHaveBeenCalledTimes(1)
    expect(runGuardedMutation).toHaveBeenCalled()
    expect(apiCallOrThrowMock).toHaveBeenCalledWith(
      '/api/customers/people/person-1/companies/company-1',
      expect.objectContaining({ method: 'DELETE' }),
      expect.any(Object),
    )

    await waitFor(() => {
      expect(screen.queryByText('Alpha Corp')).toBeNull()
    })
    expect(onChanged).toHaveBeenCalled()
    expect(flashMock).toHaveBeenCalledWith('Company unlinked.', 'success')
  })

  it('cancels unlink when the confirm dialog is dismissed', async () => {
    confirmMock.mockResolvedValue(false)
    const linked = [
      {
        linkId: 'link-1',
        companyId: 'company-1',
        displayName: 'Alpha Corp',
        isPrimary: true,
        subtitle: null,
        profile: null,
        billing: null,
        primaryAddress: null,
        tags: [],
        roles: [],
        activeDeal: null,
        lastContactAt: null,
        clv: null,
        status: null,
        lifecycleStage: null,
        temperature: null,
        renewalQuarter: null,
      },
    ]
    readApiResultOrThrowMock.mockImplementation(async () => ({ items: linked, totalPages: 1 }))

    renderWithProviders(
      <PersonCompaniesSection
        personId="person-1"
        personName="Lena Ortiz"
        initialLinkedCompanies={[
          { id: 'company-1', displayName: 'Alpha Corp', isPrimary: true },
        ]}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    expect(await screen.findByText('Alpha Corp')).toBeInTheDocument()
    const unlinkButton = await screen.findByRole('button', { name: 'Unlink' })

    await act(async () => {
      fireEvent.click(unlinkButton)
    })

    expect(confirmMock).toHaveBeenCalled()
    expect(apiCallOrThrowMock).not.toHaveBeenCalled()
    expect(screen.getByText('Alpha Corp')).toBeInTheDocument()
  })

  it('scopes dictionary lookups to the person\'s own organization under "All organizations"', async () => {
    readApiResultOrThrowMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/customers/people/person-1/companies/enriched')) {
        return { items: [], totalPages: 1 }
      }
      if (url.startsWith('/api/customers/dictionaries/')) {
        return { items: [] }
      }
      throw new Error(`Unexpected read: ${url}`)
    })

    renderWithProviders(
      <PersonCompaniesSection
        personId="person-1"
        personName="Lena Ortiz"
        personOrganizationId="org-person-1"
        initialLinkedCompanies={[]}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    await waitFor(() => {
      expect(readApiResultOrThrowMock).toHaveBeenCalledWith(
        '/api/customers/dictionaries/statuses?locale=en&organizationId=org-person-1',
        undefined,
        expect.any(Object),
      )
    })
    expect(readApiResultOrThrowMock).toHaveBeenCalledWith(
      '/api/customers/dictionaries/person-company-roles?locale=en&organizationId=org-person-1',
      undefined,
      expect.any(Object),
    )
  })

  // Mirror of the company-side live refresh. A legacy profile-only detach has no link row, so
  // it broadcasts `customers.person.company_assignment.detached` rather than the link event
  // this tab already listened to (#5114); both must reload the person's companies.
  describe.each([
    ['customers.person_company_link.deleted'],
    ['customers.person.company_assignment.detached'],
  ])('%s', (eventId) => {
    function renderSection() {
      readApiResultOrThrowMock.mockImplementation(async () => ({ items: [], totalPages: 1 }))
      renderWithProviders(
        <PersonCompaniesSection
          personId="person-1"
          personName="Lena Ortiz"
          initialLinkedCompanies={[]}
          runGuardedMutation={(operation) => operation()}
        />,
      )
    }

    async function dispatchDetach(personEntityId: string) {
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent('om:event', {
            detail: {
              id: eventId,
              payload: { linkId: null, personEntityId, companyEntityId: 'company-1' },
              timestamp: 1,
              organizationId: 'org-1',
            },
          }),
        )
      })
    }

    it('reloads the linked companies when the detach targets this person', async () => {
      renderSection()
      await waitFor(() => {
        expect(readApiResultOrThrowMock).toHaveBeenCalled()
      })
      const before = readApiResultOrThrowMock.mock.calls.length

      await dispatchDetach('person-1')

      await waitFor(() => {
        expect(readApiResultOrThrowMock.mock.calls.length).toBeGreaterThan(before)
      })
    })

    it('ignores a detach that targets a different person', async () => {
      renderSection()
      await waitFor(() => {
        expect(readApiResultOrThrowMock).toHaveBeenCalled()
      })
      const before = readApiResultOrThrowMock.mock.calls.length

      await dispatchDetach('person-999')

      expect(readApiResultOrThrowMock.mock.calls.length).toBe(before)
    })
  })
})
