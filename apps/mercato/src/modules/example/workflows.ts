import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import {
  createWorkflowsModuleConfig,
  defineWorkflow,
} from '@open-mercato/shared/modules/workflows'
import {
  registerTaskEntityAclRequirements,
  registerTaskEntityLinkBuilders,
} from '@open-mercato/core/modules/workflows/lib/task-entity-registry'
import { registerTaskCompletionGuards } from '@open-mercato/core/modules/workflows/lib/task-completion-guards'

const todoCreatedReference = defineWorkflow({
  workflowId: 'example.todo-created-reference',
  workflowName: 'Example Todo Created Reference',
  description: 'A minimal code workflow started by the typed Todo creation event.',
  metadata: {
    category: 'Example',
    tags: ['example', 'todo', 'reference'],
    icon: 'check-square',
  },
  steps: [
    {
      stepId: 'start',
      stepName: 'Todo created',
      stepType: 'START',
      description: 'Receive the scoped Todo creation event.',
    },
    {
      stepId: 'end',
      stepName: 'Complete',
      stepType: 'END',
      description: 'Finish without external calls or credentials.',
    },
  ] as const,
  transitions: [
    {
      transitionId: 'complete-reference',
      transitionName: 'Complete reference workflow',
      fromStepId: 'start',
      toStepId: 'end',
      trigger: 'auto',
      priority: 100,
    },
  ],
  triggers: [
    {
      triggerId: 'example-todo-created',
      name: 'Example Todo Created',
      description: 'Starts once for each scoped example.todo.created event delivery.',
      eventPattern: 'example.todo.created',
      config: {
        entityType: 'example:todo',
        contextMapping: [
          { targetKey: 'todoId', sourceExpression: 'id' },
        ],
      },
      enabled: true,
      priority: 100,
    },
  ],
})

const VERSION_PINNING_FIXTURE_WORKFLOW_ID = 'example.version-pinning-fixture'
const VERSION_PINNING_FIXTURE_SIGNAL = 'example_version_pinning_approve'

function versionPinningFixture(version: 1 | 2) {
  const waitStepId = `wait_v${version}`
  const approvedStepId = `approved_v${version}`
  return defineWorkflow({
    workflowId: VERSION_PINNING_FIXTURE_WORKFLOW_ID,
    workflowName: `Example Version Pinning Fixture v${version}`,
    description: 'Integration-test fixture: two retained versions that park on a signal and take different paths.',
    version,
    metadata: {
      category: 'Example',
      tags: ['example', 'integration-test'],
    },
    steps: [
      { stepId: 'start', stepName: 'Start', stepType: 'START' },
      {
        stepId: waitStepId,
        stepName: `Wait v${version}`,
        stepType: 'WAIT_FOR_SIGNAL',
        signalConfig: { signalName: VERSION_PINNING_FIXTURE_SIGNAL },
      },
      { stepId: approvedStepId, stepName: `Approved v${version}`, stepType: 'AUTOMATED' },
      { stepId: 'end', stepName: 'End', stepType: 'END' },
    ],
    transitions: [
      { transitionId: `start_to_${waitStepId}`, fromStepId: 'start', toStepId: waitStepId, trigger: 'auto', priority: 0 },
      { transitionId: `${waitStepId}_to_${approvedStepId}`, fromStepId: waitStepId, toStepId: approvedStepId, trigger: 'auto', priority: 0 },
      { transitionId: `${approvedStepId}_to_end`, fromStepId: approvedStepId, toStepId: 'end', trigger: 'auto', priority: 0 },
    ],
  })
}

const versionPinningParentFixture = defineWorkflow({
  workflowId: 'example.version-pinning-parent-fixture',
  workflowName: 'Example Version Pinning Parent Fixture',
  description: 'Integration-test fixture: a trusted SUB_WORKFLOW pin that starts the retained v1 of the version-pinning fixture.',
  version: 1,
  metadata: {
    category: 'Example',
    tags: ['example', 'integration-test'],
  },
  steps: [
    { stepId: 'start', stepName: 'Start', stepType: 'START' },
    {
      stepId: 'call_pinned_v1',
      stepName: 'Call pinned v1',
      stepType: 'SUB_WORKFLOW',
      config: { subWorkflowId: VERSION_PINNING_FIXTURE_WORKFLOW_ID, version: 1, inputMapping: {}, outputMapping: {} },
    },
    { stepId: 'end', stepName: 'End', stepType: 'END' },
  ],
  transitions: [
    { transitionId: 'start_to_call_pinned_v1', fromStepId: 'start', toStepId: 'call_pinned_v1', trigger: 'auto', priority: 0 },
    { transitionId: 'call_pinned_v1_to_end', fromStepId: 'call_pinned_v1', toStepId: 'end', trigger: 'auto', priority: 0 },
  ],
})

const integrationTestWorkflows = parseBooleanWithDefault(process.env.OM_INTEGRATION_TEST, false)
  ? [versionPinningFixture(1), versionPinningFixture(2), versionPinningParentFixture]
  : []

/**
 * Test-only fixture for TC-WF-068 (task entity registration seam, #7180).
 *
 * Registers nothing unless the integration runner exported
 * `OM_INTEGRATION_TEST=true`, so development and production keep the default
 * fail-closed behaviour for app-owned task entity types. Under the runner it
 * registers:
 *
 * - `example:todo` — view requirement plus a same-origin deep link;
 * - `example:example_item` — view requirement plus a link builder that answers
 *   an off-origin URL, which the server MUST drop.
 *
 * `example:example_customer_priority` is deliberately left unregistered so the
 * spec can assert that an unregistered app-owned type still fails closed.
 */
if (parseBooleanWithDefault(process.env.OM_INTEGRATION_TEST, false)) {
  registerTaskEntityAclRequirements([
    { entityId: 'example:todo', view: ['example.todos.view'] },
    { entityId: 'example:example_item', view: ['example.todos.view'] },
  ])
  registerTaskEntityLinkBuilders([
    { entityId: 'example:todo', buildHref: (recordId) => `/backend/todos/${encodeURIComponent(recordId)}/edit` },
    { entityId: 'example:example_item', buildHref: (recordId) => `https://evil.example/items/${encodeURIComponent(recordId)}` },
  ])
}

/**
 * Test-only fixture for TC-WF-070 (task completion guards, #7178).
 *
 * Registers nothing unless the integration runner exported
 * `OM_INTEGRATION_TEST=true`, so development and production never carry a
 * completion veto. Each guard selects on a `formKey` only the spec authors,
 * so no other task in the shared test database is affected:
 *
 * - `example.tc_wf_070.veto` — refuses with its own code and message key;
 * - `example.tc_wf_070.pass` — allows;
 * - `example.tc_wf_070.throw` — throws, which MUST fail closed.
 */
export const EXAMPLE_COMPLETION_GUARD_FORM_KEYS = {
  veto: 'example.tc_wf_070.veto',
  pass: 'example.tc_wf_070.pass',
  throw: 'example.tc_wf_070.throw',
} as const

if (parseBooleanWithDefault(process.env.OM_INTEGRATION_TEST, false)) {
  registerTaskCompletionGuards([
    {
      moduleId: 'example',
      guards: [
        {
          id: 'example.tc_wf_070.veto',
          formKey: EXAMPLE_COMPLETION_GUARD_FORM_KEYS.veto,
          evaluate: () => ({
            ok: false,
            code: 'EXAMPLE_PRECONDITION_NOT_MET',
            messageKey: 'example.workflows.completionGuard.vetoed',
            message: 'The example precondition is not met',
          }),
        },
        {
          id: 'example.tc_wf_070.pass',
          formKey: EXAMPLE_COMPLETION_GUARD_FORM_KEYS.pass,
          evaluate: () => ({ ok: true }),
        },
        {
          id: 'example.tc_wf_070.throw',
          formKey: EXAMPLE_COMPLETION_GUARD_FORM_KEYS.throw,
          evaluate: () => {
            throw new Error('[internal] example completion guard failure')
          },
        },
      ],
    },
  ])
}

export const workflowsConfig = createWorkflowsModuleConfig({
  moduleId: 'example',
  workflows: [todoCreatedReference, ...integrationTestWorkflows],
})

export default workflowsConfig

