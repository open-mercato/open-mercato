/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import '@testing-library/jest-dom'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import TeamsSetupWidget from '../widget.client'

const mockApiCall = jest.fn()
const mockFlash = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}))
jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({
  readJsonSafe: async (response: { body: unknown }) => response.body,
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: (...args: unknown[]) => mockFlash(...args) }))

const ENDPOINT = 'https://om.example/api/channel_teams/bot/tenant/org'

function setup(configured = true, enabled = true) {
  return {
    ok: true,
    status: 200,
    result: {
      configured,
      enabled,
      messagingEndpoint: ENDPOINT,
      appPackageFileName: 'open-mercato-teams-app.zip',
      links: { active: 3, pending: 2, blocked: 1 },
    },
  }
}

describe('Microsoft Teams setup widget', () => {
  const writeText = jest.fn()

  beforeEach(() => {
    jest.resetAllMocks()
    writeText.mockResolvedValue(undefined)
    Object.assign(navigator, { clipboard: { writeText } })
  })

  it('shows the endpoint, steps and link counters, and copies the endpoint', async () => {
    mockApiCall.mockResolvedValue(setup())
    renderWithProviders(<TeamsSetupWidget data={{}} context={{}} />)

    expect(await screen.findByRole('textbox', { name: 'Messaging endpoint' })).toHaveValue(ENDPOINT)
    expect(screen.getAllByRole('listitem')).toHaveLength(7)
    expect(screen.queryByTestId('teams-setup-disabled')).not.toBeInTheDocument()
    expect(screen.getByTestId('teams-setup-links-active')).toHaveTextContent('3')
    expect(screen.getByTestId('teams-setup-links-pending')).toHaveTextContent('2')
    expect(screen.getByTestId('teams-setup-links-blocked')).toHaveTextContent('1')
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(ENDPOINT))
  })

  it('warns that the integration is off while keeping the package download available', async () => {
    mockApiCall.mockResolvedValue(setup(true, false))
    renderWithProviders(<TeamsSetupWidget data={{}} context={{}} />)

    expect(await screen.findByTestId('teams-setup-disabled')).toHaveTextContent(/integration is turned off/)
    expect(screen.getByRole('button', { name: 'Download app package' })).toBeEnabled()
  })

  it('disables the download until credentials are saved', async () => {
    mockApiCall.mockResolvedValue(setup(false))
    renderWithProviders(<TeamsSetupWidget data={{}} context={{}} />)

    expect(await screen.findByRole('button', { name: 'Download app package' })).toBeDisabled()
    expect(screen.getByText(/Save the bot credentials first/)).toBeInTheDocument()
  })

  it('downloads the app package as a file', async () => {
    const createObjectURL = jest.fn(() => 'blob:package')
    Object.assign(URL, { createObjectURL, revokeObjectURL: jest.fn() })
    const click = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    mockApiCall.mockImplementation(async (url: string) =>
      url === '/api/channel_teams/app-package' ? { ok: true, status: 200, result: new Blob(['zip']) } : setup(),
    )
    renderWithProviders(<TeamsSetupWidget data={{}} context={{}} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Download app package' }))
    await waitFor(() => expect(click).toHaveBeenCalled())
    expect(createObjectURL).toHaveBeenCalled()
    click.mockRestore()
  })

  it('shows the server error when the package cannot be built', async () => {
    mockApiCall.mockImplementation(async (url: string) =>
      url === '/api/channel_teams/app-package'
        ? { ok: false, status: 400, result: null, response: { body: { error: 'The public base URL must be a valid https URL.' } } }
        : setup(),
    )
    renderWithProviders(<TeamsSetupWidget data={{}} context={{}} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Download app package' }))
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith('The public base URL must be a valid https URL.', 'error'))
  })

  it('shows the load error with a retry', async () => {
    mockApiCall.mockResolvedValueOnce({ ok: false, status: 400, result: { error: 'Select an organization first.' } })
      .mockResolvedValue(setup())
    renderWithProviders(<TeamsSetupWidget data={{}} context={{}} />)

    expect(await screen.findByRole('alert')).toHaveTextContent('Select an organization first')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByTestId('teams-setup')).toBeInTheDocument()
  })
})
