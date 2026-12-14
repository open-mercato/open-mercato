import {
  dataTableExtensionHost,
  defineModuleExtensionPoints,
  injectionExtensionHost,
} from '@open-mercato/shared/modules/widgets/extension-points'
import { WORKFLOW_DEFERRED_AGENT_INJECTION_SPOT_ID } from './lib/deferred-agent-spot'

export const extensionPoints = defineModuleExtensionPoints({
  moduleId: 'workflows',
  hosts: {
    definitionsTable: dataTableExtensionHost({ tableId: 'workflows.definitions.list', source: 'backend/definitions/page.tsx' }),
    instancesTable: dataTableExtensionHost({ tableId: 'workflows.instances.list', source: 'backend/instances/page.tsx' }),
    tasksTable: dataTableExtensionHost({ tableId: 'workflows.tasks.list', source: 'backend/work-inbox/page.tsx' }),
    deferredAgentStatus: injectionExtensionHost({
      family: 'generic',
      spotId: WORKFLOW_DEFERRED_AGENT_INJECTION_SPOT_ID,
      supported: ['render-widget'],
      contextContract: 'workflows.instance.step.deferred-agent.v1',
      source: 'components/run/RunStepInspector.tsx',
    }),
  },
})

export default extensionPoints
