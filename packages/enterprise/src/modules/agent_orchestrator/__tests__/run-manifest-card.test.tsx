/**
 * @jest-environment jsdom
 */

import { screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { RunManifestCard, findRunManifest, shortenHash } from '../components/RunManifestCard'
import type { SpanView } from '../components/types'

const DEFINITION_HASH = 'sha256:abcdef0123456789fedcba'
const TOOLS_HASH = 'sha256:0011223344556677889900'

function span(overrides: Partial<SpanView>): SpanView {
  return {
    id: 'span-1',
    externalSpanId: 'run-1:manifest',
    parentSpanId: null,
    sequence: 0,
    name: 'run.manifest',
    kind: 'system',
    startedAt: '2026-10-26T10:00:00.000Z',
    endedAt: '2026-10-26T10:00:00.000Z',
    durationMs: 0,
    status: 'ok',
    attributes: null,
    ...overrides,
  }
}

const MANIFEST_ATTRIBUTES = {
  'om.manifest.version': 1,
  'om.runtime': 'native',
  'om.agent.id': 'claims.triage',
  'om.agent.definition_hash': DEFINITION_HASH,
  'om.agent.source': 'code',
  'om.prompt.override': { id: 'override-7', version: 3 },
  'om.skills': [],
  'om.tools.sha256': TOOLS_HASH,
  'om.tools.names': ['search_claims', 'read_policy'],
  'om.model.declared': 'provider-model-large',
  'om.model.resolved': 'provider-model-large-2026',
  'om.provider': 'example-provider',
  'om.knowledge': { 'policies.handbook': 'v12' },
  'om.invoker': { kind: 'api_key', userId: null, apiKeyId: 'key-42', ownerUserId: 'user-9' },
  'om.entry_point': 'run_api',
  'om.correlation_id': 'corr-123',
  'om.capture': { level: 'metadata', source: 'deployment', retentionDays: 30, redactPii: false },
  'om.manifest.truncated': true,
}

describe('RunManifestCard', () => {
  it('renders the identity fields from the run.manifest span', () => {
    renderWithProviders(
      <RunManifestCard
        spans={[span({ id: 'span-0', name: 'llm.call', kind: 'llm' }), span({ attributes: MANIFEST_ATTRIBUTES })]}
        agentVersion="4"
      />,
    )
    expect(screen.getByText('agent_orchestrator.traces.detail.manifest.title')).not.toBeNull()
    expect(screen.getByText('4')).not.toBeNull()
    expect(screen.getByText(shortenHash(DEFINITION_HASH))).not.toBeNull()
    expect(screen.getByText('native')).not.toBeNull()
    expect(screen.getByText('code')).not.toBeNull()
    expect(screen.getByText('provider-model-large')).not.toBeNull()
    expect(screen.getByText('provider-model-large-2026')).not.toBeNull()
    expect(screen.getByText('example-provider')).not.toBeNull()
    expect(screen.getByText('policies.handbook → v12')).not.toBeNull()
    expect(screen.getByText('api_key')).not.toBeNull()
    expect(screen.getByText(/key-42/)).not.toBeNull()
    expect(screen.getByText('run_api')).not.toBeNull()
    expect(screen.getByText('corr-123')).not.toBeNull()
    expect(screen.getByText('metadata')).not.toBeNull()
    expect(screen.getByText('agent_orchestrator.traces.detail.manifest.truncatedValue')).not.toBeNull()
    expect(screen.getByText('agent_orchestrator.traces.detail.manifest.promptOverrideValue')).not.toBeNull()
    expect(screen.queryByText('agent_orchestrator.traces.detail.manifest.channel')).toBeNull()
    expect(screen.queryByText('agent_orchestrator.traces.detail.manifest.principal')).toBeNull()
    expect(screen.queryByText('agent_orchestrator.traces.detail.manifest.toolAcl')).toBeNull()
    expect(screen.queryByText('agent_orchestrator.traces.detail.manifest.notRecorded')).toBeNull()
    expect(screen.getAllByRole('button', { name: 'agent_orchestrator.traces.detail.manifest.copy' })).toHaveLength(2)
  })

  it('shows server-resolved user names for the invoker and principal, keeping raw ids in the tooltip', () => {
    renderWithProviders(
      <RunManifestCard
        spans={[
          span({
            attributes: {
              ...MANIFEST_ATTRIBUTES,
              'om.invoker': { kind: 'user', userId: 'user-1', apiKeyId: null, ownerUserId: null },
              'om.principal': { agentPrincipalId: 'principal-1', agentUserId: 'user-2', onBehalfOfUserId: 'user-1' },
            },
          }),
        ]}
        agentVersion={null}
        userNames={{ 'user-1': 'Ada Operator' }}
      />,
    )
    const invoker = screen.getByText('agent_orchestrator.traces.detail.manifest.invokerUser: Ada Operator')
    expect(invoker.getAttribute('title')).toBe('agent_orchestrator.traces.detail.manifest.invokerUser: user-1')
    const principal = screen.getByText(/principalOnBehalfOf: Ada Operator/)
    expect(principal.textContent).toContain('agent_orchestrator.traces.detail.manifest.principalAgentUser: user-2')
    expect(principal.getAttribute('title')).toContain('principalOnBehalfOf: user-1')
  })

  it('lists the tools the agent principal denied in intersect mode', () => {
    renderWithProviders(
      <RunManifestCard
        spans={[
          span({
            attributes: {
              ...MANIFEST_ATTRIBUTES,
              'om.tool_acl': {
                mode: 'intersect',
                denied_by_principal: ['customers.update_deal', 'sales.update_order'],
                denied_count: 5,
              },
            },
          }),
        ]}
        agentVersion="4"
      />,
    )
    expect(screen.getByText('agent_orchestrator.traces.detail.manifest.toolAcl')).not.toBeNull()
    expect(screen.getByText('intersect')).not.toBeNull()
    expect(screen.getByText('agent_orchestrator.traces.detail.manifest.toolAclDenied')).not.toBeNull()
    expect(screen.getByText('customers.update_deal')).not.toBeNull()
    expect(screen.getByText('sales.update_order')).not.toBeNull()
    expect(screen.getByText('agent_orchestrator.traces.detail.manifest.toolAclMore')).not.toBeNull()
    expect(screen.queryByText('agent_orchestrator.traces.detail.manifest.toolAclNoneDenied')).toBeNull()
  })

  it('states that the principal denied nothing when the intersect list is empty', () => {
    renderWithProviders(
      <RunManifestCard
        spans={[
          span({
            attributes: {
              ...MANIFEST_ATTRIBUTES,
              'om.tool_acl': { mode: 'intersect', effective_mode: 'intersect', denied_by_principal: [], denied_count: 0 },
            },
          }),
        ]}
        agentVersion="4"
      />,
    )
    expect(screen.getByText('agent_orchestrator.traces.detail.manifest.toolAclNoneDenied')).not.toBeNull()
    expect(screen.queryByText('agent_orchestrator.traces.detail.manifest.toolAclDenied')).toBeNull()
  })

  it('shows a fallback badge when intersect fell back to caller because no principal was bound', () => {
    renderWithProviders(
      <RunManifestCard
        spans={[
          span({
            attributes: {
              ...MANIFEST_ATTRIBUTES,
              'om.tool_acl': {
                mode: 'intersect',
                effective_mode: 'caller',
                fallback_reason: 'no_principal',
                denied_by_principal: [],
                denied_count: 0,
              },
            },
          }),
        ]}
        agentVersion="4"
      />,
    )
    expect(screen.getByText('intersect → caller')).not.toBeNull()
    expect(screen.getByText('agent_orchestrator.traces.detail.manifest.toolAclFallbackNoPrincipal')).not.toBeNull()
    expect(screen.queryByText('agent_orchestrator.traces.detail.manifest.toolAclNoneDenied')).toBeNull()
  })

  it('hides the capture row when the manifest carries no capture policy', () => {
    const withoutCapture = Object.fromEntries(
      Object.entries(MANIFEST_ATTRIBUTES).filter(([key]) => key !== 'om.capture'),
    )
    renderWithProviders(<RunManifestCard spans={[span({ attributes: withoutCapture })]} agentVersion="4" />)
    expect(screen.getByText(shortenHash(DEFINITION_HASH))).not.toBeNull()
    expect(screen.queryByText('agent_orchestrator.traces.detail.manifest.capture')).toBeNull()
    expect(screen.queryByText('metadata')).toBeNull()
  })

  it('states that nothing was recorded when the run has no manifest span', () => {
    renderWithProviders(
      <RunManifestCard spans={[span({ id: 'span-0', name: 'llm.call', kind: 'llm' })]} agentVersion={null} />,
    )
    expect(screen.getByText('agent_orchestrator.traces.detail.manifest.notRecorded')).not.toBeNull()
    expect(screen.queryByText('agent_orchestrator.traces.detail.manifest.definitionHash')).toBeNull()
  })

  it('ignores malformed fields without dropping the rest of the manifest', () => {
    const manifest = findRunManifest([
      span({ attributes: { ...MANIFEST_ATTRIBUTES, 'om.knowledge': 'broken', 'om.invoker': 7 } }),
    ])
    expect(manifest?.['om.knowledge']).toBeUndefined()
    expect(manifest?.['om.invoker']).toBeUndefined()
    expect(manifest?.['om.agent.definition_hash']).toBe(DEFINITION_HASH)
  })

  it('shortens long hashes and leaves short ones intact', () => {
    expect(shortenHash(DEFINITION_HASH)).toBe('abcdef012345…')
    expect(shortenHash('sha256:short')).toBe('sha256:short')
  })
})
