/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { screen } from '@testing-library/react'
import { QueryClient } from '@tanstack/react-query'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import en from '../../i18n/en.json'
import { McpExposureSection, McpExposureSectionContent, type McpExposureView } from '../McpExposureSection'

const apiCallMock = jest.fn()

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 1,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  LoadingMessage: ({ label }: { label: string }) => <div>{label}</div>,
  ErrorMessage: ({ label }: { label: string }) => <div role="alert">{label}</div>,
}))

const dict = en as Record<string, string>

const VIEW: McpExposureView = {
  mutationMode: 'approval',
  envCeiling: null,
  allowlist: ['customers.*'],
  denylist: [],
  agentToolsEnabled: true,
  tools: [
    {
      name: 'customers.account_assistant.run',
      module: 'customers',
      exposed: true,
      hiddenReason: null,
      isMutation: false,
      agentRef: { agentId: 'customers.account_assistant', engine: 'ai-assistant' },
      effectiveMutationMode: null,
    },
    {
      name: 'catalog.list_products',
      module: 'catalog',
      exposed: false,
      hiddenReason: 'not_allowlisted',
      isMutation: false,
      agentRef: null,
      effectiveMutationMode: null,
    },
    {
      name: 'customers.update_person',
      module: 'customers',
      exposed: true,
      hiddenReason: null,
      isMutation: true,
      agentRef: null,
      effectiveMutationMode: 'direct',
      isDestructive: false,
    },
    {
      name: 'customers.delete_person',
      module: 'customers',
      exposed: true,
      hiddenReason: null,
      isMutation: true,
      agentRef: null,
      effectiveMutationMode: 'approval',
      isDestructive: true,
    },
  ],
}

describe('McpExposureSectionContent', () => {
  it('renders the 4 posture counts and ENV mutation mode summary', () => {
    renderWithProviders(<McpExposureSectionContent view={VIEW} />, { dict })

    expect(screen.getByText(dict['ai_assistant.mcp.exposure.mutationMode.approval'])).toBeTruthy()
    expect(screen.getByText('Direct')).toBeTruthy()
    expect(screen.getByText('Approval')).toBeTruthy()
    expect(screen.getByText('Deny')).toBeTruthy()
    expect(screen.getByText('Read-only')).toBeTruthy()
  })
})

describe('McpExposureSection', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
  })

  it('loads the mcp view and renders the link to /backend/config/ai-assistant/mcp-tools', async () => {
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: VIEW })
    renderWithProviders(<McpExposureSection />, { dict })

    expect(await screen.findByText(dict['ai_assistant.mcp.exposure.mutationMode.approval'])).toBeTruthy()
    expect(apiCallMock).toHaveBeenCalledWith('/api/ai_assistant/tools?view=mcp')
    const link = screen.getByRole('link', { name: /Manage MCP tools/i })
    expect(link.getAttribute('href')).toBe('/backend/config/ai-assistant/mcp-tools')
  })

  it('shows an error message when the request fails', async () => {
    apiCallMock.mockResolvedValue({ ok: false, status: 500, result: null })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    renderWithProviders(<McpExposureSection />, { dict, queryClient })
    expect(await screen.findByText(dict['ai_assistant.mcp.exposure.error'])).toBeTruthy()
  })
})
