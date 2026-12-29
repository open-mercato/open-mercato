import {
  defineModuleExtensionPoints,
  injectionExtensionHost,
} from '@open-mercato/shared/modules/widgets/extension-points'

/**
 * UI extension points of the agent orchestrator. Provider packages (e.g. an
 * external voice runtime) add a configuration or test-call tab to an agent, a
 * section to a run, or a panel to the playground without AO importing them.
 *
 * - `agent_orchestrator.agent.detail:tabs` — widgets with `placement.kind: 'tab'`
 *   (the default) become tabs; context `{ agentId, runtime, externalRunner }`.
 * - `agent_orchestrator.run.detail:sections` — rendered below the run inspector;
 *   context `{ runId, agentId, status, runtime }`, data = the run row.
 * - `agent_orchestrator.playground:panels` — rendered below the result panel;
 *   context `{ agentId, runtime, externalRunner, runId, resultKind }`.
 */
export const extensionPoints = defineModuleExtensionPoints({
  moduleId: 'agent_orchestrator',
  hosts: {
    agentDetailTabs: injectionExtensionHost({
      family: 'detail',
      spotId: 'agent_orchestrator.agent.detail:tabs',
      supported: ['render-widget'],
      contextContract: 'agent_orchestrator.agent.detail.v1',
      source: 'backend/agents/[id]/page.tsx',
    }),
    runDetailSections: injectionExtensionHost({
      family: 'detail',
      spotId: 'agent_orchestrator.run.detail:sections',
      supported: ['render-widget'],
      contextContract: 'agent_orchestrator.run.detail.v1',
      dataContract: 'agent_orchestrator.run.detail.v1',
      source: 'backend/traces/[id]/page.tsx',
    }),
    playgroundPanels: injectionExtensionHost({
      family: 'generic',
      spotId: 'agent_orchestrator.playground:panels',
      supported: ['render-widget'],
      contextContract: 'agent_orchestrator.playground.v1',
      source: 'backend/playground/page.tsx',
    }),
  },
})

export default extensionPoints
