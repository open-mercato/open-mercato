/**
 * @jest-environment jsdom
 */

import { screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { RunManifestCard, findRunManifest, shortenHash } from '../components/RunManifestCard'
import type { RunFactsView, SpanView } from '../components/types'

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
  'om.agent.source': 'code',
  'om.prompt.override': { id: 'override-7', version: 3 },
  'om.skills': [],
  'om.tools.sha256': TOOLS_HASH,
  'om.tools.names': ['search_claims', 'read_policy'],
  'om.model.declared': 'provider-model-large',
  'om.model.resolved': 'provider-model-large-2026',
  'om.provider': 'example-provider',
  'om.knowledge': { 'policies.handbook': 'v12' },
  'om.capture': { source: 'deployment', retentionDays: 30, redactPii: false },
  'om.manifest.truncated': true,
}

const RUN_FACTS: RunFactsView = {
  definitionHash: DEFINITION_HASH,
  invokerKind: 'api_key',
  invokerUserId: null,
  invokerApiKeyId: 'key-42',
  invokerOwnerUserId: 'user-9',
  entryPoint: 'run_api',
  correlationId: 'corr-123',
  captureLevel: 'metadata',
}

describe('RunManifestCard', () => {
  it('renders the run identity facts beside the run.manifest diagnostics', () => {
    renderWithProviders(
      <RunManifestCard
        spans={[span({ id: 'span-0', name: 'llm.call', kind: 'llm' }), span({ attributes: MANIFEST_ATTRIBUTES })]}
        agentVersion="4"
        run={RUN_FACTS}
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
        spans={[span({ attributes: MANIFEST_ATTRIBUTES })]}
        agentVersion={null}
        run={{
          ...RUN_FACTS,
          invokerKind: 'user',
          invokerUserId: 'user-1',
          invokerApiKeyId: null,
          invokerOwnerUserId: null,
          principalId: 'principal-1',
          principalUserId: 'user-2',
          onBehalfOfUserId: 'user-1',
        }}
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

  it('hides the capture row when the run carries no capture level', () => {
    renderWithProviders(
      <RunManifestCard
        spans={[span({ attributes: MANIFEST_ATTRIBUTES })]}
        agentVersion="4"
        run={{ ...RUN_FACTS, captureLevel: null }}
      />,
    )
    expect(screen.getByText(shortenHash(DEFINITION_HASH))).not.toBeNull()
    expect(screen.queryByText('agent_orchestrator.traces.detail.manifest.capture')).toBeNull()
    expect(screen.queryByText('metadata')).toBeNull()
  })

  it('renders the invoker, entry point and capture level from the run when no manifest span exists', () => {
    renderWithProviders(
      <RunManifestCard
        spans={[span({ id: 'span-0', name: 'llm.call', kind: 'llm' })]}
        agentVersion={null}
        run={{ invokerKind: 'workflow', invokerUserId: 'user-3', entryPoint: 'workflow', channel: 'internal', captureLevel: 'full' }}
      />,
    )
    expect(screen.getByText('agent_orchestrator.traces.detail.manifest.invoker')).not.toBeNull()
    expect(screen.getByText('agent_orchestrator.traces.detail.manifest.invokerUser: user-3')).not.toBeNull()
    expect(screen.getByText('agent_orchestrator.traces.detail.manifest.entryPoint')).not.toBeNull()
    expect(screen.getAllByText('workflow')).toHaveLength(2)
    expect(screen.getByText('internal')).not.toBeNull()
    expect(screen.getByText('agent_orchestrator.traces.detail.manifest.capture')).not.toBeNull()
    expect(screen.getByText('full')).not.toBeNull()
    expect(screen.queryByText('agent_orchestrator.traces.detail.manifest.runtime')).toBeNull()
    expect(screen.queryByText('agent_orchestrator.traces.detail.manifest.definitionHash')).toBeNull()
    expect(screen.queryByText('agent_orchestrator.traces.detail.manifest.notRecorded')).toBeNull()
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
      span({ attributes: { ...MANIFEST_ATTRIBUTES, 'om.knowledge': 'broken', 'om.capture': { retentionDays: 'soon', redactPii: true } } }),
    ])
    expect(manifest?.['om.knowledge']).toBeUndefined()
    expect(manifest?.['om.capture']).toEqual({ redactPii: true })
    expect(manifest?.['om.runtime']).toBe('native')
    expect(manifest?.['om.tools.names']).toEqual(['search_claims', 'read_policy'])
  })

  it('shortens long hashes and leaves short ones intact', () => {
    expect(shortenHash(DEFINITION_HASH)).toBe('abcdef012345…')
    expect(shortenHash('sha256:short')).toBe('sha256:short')
  })
})
