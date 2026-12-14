/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import en from '../i18n/en.json'
import { AgentIntegrityRulesSection } from '../backend/agents/[id]/components/AgentIntegrityRulesSection'

const dict = en as Record<string, string>

describe('AgentIntegrityRulesSection', () => {
  it('renders nothing for an agent without integrity rules', () => {
    const { container } = renderWithProviders(
      <AgentIntegrityRulesSection agent={{ integrityRules: [], integritySetVersion: null }} />,
      { dict },
    )
    expect(container.innerHTML).toBe('')
  })

  it('lists each declared rule with its violation handling and the set version', () => {
    renderWithProviders(
      <AgentIntegrityRulesSection
        agent={{
          integrityRules: [
            { id: 'cited', label: null, description: null, kind: 'tool_consulted', checker: null, resolver: null, tools: ['catalog__get_product'], onViolation: 'flag', reviewRoute: null },
          ],
          integritySetVersion: 'sha256:abc',
        }}
      />,
      { dict },
    )
    expect(screen.getByRole('list', { name: dict['agent_orchestrator.agentDetail.integrity.title'] })).toBeTruthy()
    expect(screen.getByText('cited')).toBeTruthy()
    expect(screen.getByText('Cited')).toBeTruthy()
    expect(screen.getByText('catalog__get_product')).toBeTruthy()
    expect(screen.getByText(dict['agent_orchestrator.agentDetail.integrity.onViolation.flag'])).toBeTruthy()
    expect(screen.getByText('sha256:abc')).toBeTruthy()
  })

  it('shows the declared label, description and bound checker', () => {
    renderWithProviders(
      <AgentIntegrityRulesSection
        agent={{
          integrityRules: [
            {
              id: 'r1_lot_required',
              label: 'No acceptance without a lot number',
              description: 'An accepted claim must name the lot.',
              kind: 'custom',
              checker: 'claims.gate_r1',
              resolver: null,
              tools: [],
              onViolation: 'block',
              reviewRoute: null,
            },
          ],
          integritySetVersion: null,
        }}
      />,
      { dict },
    )
    expect(screen.getByText('No acceptance without a lot number')).toBeTruthy()
    expect(screen.getByText('An accepted claim must name the lot.')).toBeTruthy()
    expect(screen.getByText('claims.gate_r1')).toBeTruthy()
    expect(screen.getByText(dict['agent_orchestrator.agentDetail.integrity.onViolation.block'])).toBeTruthy()
  })
})
