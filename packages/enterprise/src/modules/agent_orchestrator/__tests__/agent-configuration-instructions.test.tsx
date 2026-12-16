/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import en from '../i18n/en.json'
import { ConfigurationTab } from '../backend/agents/[id]/components/ConfigurationTab'
import type { AgentDetailView } from '../components/types'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn().mockResolvedValue({ ok: false, status: 404, result: null }),
  apiCallOrThrow: jest.fn(),
  withScopedApiRequestHeaders: jest.fn((_headers: unknown, run: () => unknown) => run()),
}))
jest.mock('@open-mercato/ui/backend/markdown/MarkdownContent', () => ({
  MarkdownContent: ({ body }: { body: string }) => <div data-testid="markdown-body">{body}</div>,
}))

const dict = en as Record<string, string>

const agent = {
  id: 'catalog.product_researcher',
  label: 'Product researcher',
  instructions: '## Role\n\n- Read the product\n- Never invent facts',
  tools: ['catalog__get_product', 'catalog__list_variants'],
  skillDetails: [],
  subAgents: [],
  allowedActions: null,
  integrityRules: [],
  principal: null,
  defaultProvider: null,
  defaultModel: null,
  loopMaxSteps: null,
  runtime: 'native',
  resultKind: 'research',
  agentType: 'researcher',
  source: 'code',
  tokenUsage: null,
} as unknown as AgentDetailView

describe('ConfigurationTab instructions', () => {
  it('renders the instructions as Markdown by default and shows the source on demand', () => {
    renderWithProviders(<ConfigurationTab agent={agent} runtimeTokens={null} onSkillClick={() => {}} />, { dict })

    expect(screen.getByTestId('markdown-body').textContent).toContain('Never invent facts')

    fireEvent.click(screen.getByTestId('agent-instructions-source'))
    expect(screen.queryByTestId('markdown-body')).toBeNull()
    expect(screen.getByText(/## Role/)).toBeTruthy()
  })

  it('shows how many tools the agent can call', () => {
    renderWithProviders(<ConfigurationTab agent={agent} runtimeTokens={null} onSkillClick={() => {}} />, { dict })
    expect(screen.getByText('2')).toBeTruthy()
    expect(screen.getByText('get_product')).toBeTruthy()
    expect(screen.getByText('list_variants')).toBeTruthy()
  })
})
