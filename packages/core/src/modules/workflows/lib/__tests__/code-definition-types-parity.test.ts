/**
 * Runtime half of the drift guard between the engine's zod schemas and the
 * code-definition types `defineWorkflow` accepts (#7183, #12600). The type-level
 * half is `data/code-definition-types.typecheck.tsx`; this test runs in Jest,
 * where type diagnostics are off, so it compares the schemas' RUNTIME key sets
 * against exhaustive lists typed against the code definitions.
 *
 * When it fails, the engine gained a built-in activity type, step type, or
 * activity/step/transition/definition key: add it to
 * `packages/shared/src/modules/workflows/types.ts` (optional key / union member
 * only), pass it through in `builder.ts`, and update the matching list below.
 */
import { defineWorkflow } from '@open-mercato/shared/modules/workflows'
import type {
  ActivityType,
  CodeActivityDefinition,
  CodeStepDefinition,
  CodeTransitionDefinition,
  CodeWorkflowDefinitionData,
  WorkflowStepType,
} from '@open-mercato/shared/modules/workflows'
import {
  activityDefinitionSchema,
  userTaskConfigSchema,
  workflowDefinitionDataSchema,
  workflowStepSchema,
  workflowStepTypeSchema,
  workflowTransitionSchema,
} from '../../data/validators'
import { BUILTIN_ACTIVITY_TYPE_IDS } from '../activity-types'
import { activityTypeIds } from '../activity-registry'

type CodeUserTaskConfig = NonNullable<CodeStepDefinition['userTaskConfig']>

// Editor-only keys intentionally omitted from code-defined workflows (#12600).
const EDITOR_ONLY_STEP_KEYS = ['_editorPosition', 'metadata'] as const

const codeUserTaskConfigKeys = {
  formSchema: true,
  assignedTo: true,
  assignedToRoles: true,
  assigneeKind: true,
  formKey: true,
  allowedActions: true,
  assignmentRule: true,
  slaDuration: true,
  escalationRules: true,
  instructions: true,
  entityBindings: true,
  priority: true,
  deadline: true,
  deadlineAt: true,
  reminders: true,
  onBreach: true,
  decisions: true,
  editablePrefilled: true,
  completion: true,
} satisfies Record<keyof CodeUserTaskConfig, true>

const codeStepTypes = {
  START: true,
  END: true,
  USER_TASK: true,
  AUTOMATED: true,
  PARALLEL_FORK: true,
  PARALLEL_JOIN: true,
  SUB_WORKFLOW: true,
  WAIT_FOR_SIGNAL: true,
  WAIT_FOR_TIMER: true,
  WAIT_FOR_CONDITION: true,
  IF_ELSE: true,
  SWITCH: true,
} satisfies Record<WorkflowStepType, true>

const codeActivityTypes = {
  SEND_EMAIL: true,
  CALL_API: true,
  UPDATE_ENTITY: true,
  EMIT_EVENT: true,
  CALL_WEBHOOK: true,
  EXECUTE_FUNCTION: true,
  WAIT: true,
  SET_VARIABLE: true,
  INVOKE_AGENT: true,
} satisfies Record<ActivityType, true>

const codeActivityDefinitionKeys = {
  activityId: true,
  activityName: true,
  activityType: true,
  config: true,
  async: true,
  retryPolicy: true,
  timeoutMs: true,
  timeout: true,
  compensation: true,
} satisfies Record<keyof CodeActivityDefinition, true>

const codeStepDefinitionKeys = {
  stepId: true,
  stepName: true,
  stepType: true,
  description: true,
  config: true,
  userTaskConfig: true,
  subWorkflowConfig: true,
  signalConfig: true,
  activities: true,
  timeout: true,
  retryPolicy: true,
  preConditions: true,
  errorDirective: true,
  milestone: true,
} satisfies Record<keyof CodeStepDefinition, true>

const codeTransitionDefinitionKeys = {
  transitionId: true,
  fromStepId: true,
  toStepId: true,
  transitionName: true,
  trigger: true,
  preConditions: true,
  postConditions: true,
  condition: true,
  activities: true,
  continueOnActivityFailure: true,
  kind: true,
  outcomeKind: true,
  priority: true,
} satisfies Record<keyof CodeTransitionDefinition, true>

const codeWorkflowDefinitionDataKeys = {
  steps: true,
  transitions: true,
  triggers: true,
  contextSchema: true,
  io: true,
  interpolation: true,
  errorHandler: true,
  queries: true,
  signals: true,
  timers: true,
} satisfies Record<keyof CodeWorkflowDefinitionData, true>

describe('code-definition types stay in step with the engine schemas (#7183, #12600)', () => {
  it('declares every userTaskConfig key the engine accepts, and no other', () => {
    expect(Object.keys(codeUserTaskConfigKeys).sort()).toEqual(Object.keys(userTaskConfigSchema.shape).sort())
  })

  it('declares every step type the engine accepts, and no other', () => {
    expect(Object.keys(codeStepTypes).sort()).toEqual([...workflowStepTypeSchema.options].sort())
  })

  it('declares every built-in activity type the engine registers, and no other', () => {
    expect(Object.keys(codeActivityTypes).sort()).toEqual([...BUILTIN_ACTIVITY_TYPE_IDS].sort())
    const registeredIds = activityTypeIds()
    for (const builtinId of BUILTIN_ACTIVITY_TYPE_IDS) {
      expect(registeredIds).toContain(builtinId)
    }
  })

  it('declares every activity definition key the engine accepts, and no other', () => {
    expect(Object.keys(codeActivityDefinitionKeys).sort()).toEqual(Object.keys(activityDefinitionSchema.shape).sort())
  })

  it('declares every non-editor step definition key the engine accepts, and no other', () => {
    const engineStepKeys = Object.keys(workflowStepSchema.shape).filter(
      (key) => !(EDITOR_ONLY_STEP_KEYS as readonly string[]).includes(key),
    )
    expect(Object.keys(codeStepDefinitionKeys).sort()).toEqual(engineStepKeys.sort())
  })

  it('declares every transition definition key the engine accepts, and no other', () => {
    expect(Object.keys(codeTransitionDefinitionKeys).sort()).toEqual(Object.keys(workflowTransitionSchema.shape).sort())
  })

  it('declares every workflow definition data key the engine accepts, and no other', () => {
    expect(Object.keys(codeWorkflowDefinitionDataKeys).sort()).toEqual(
      Object.keys(workflowDefinitionDataSchema.shape).sort(),
    )
  })

  it('produces definitions the engine validates, including SET_VARIABLE, INVOKE_AGENT, and all step/transition/definition keys', () => {
    const workflow = defineWorkflow({
      workflowId: 'core.code-definition-parity',
      workflowName: 'Code definition parity',
      steps: [
        { stepId: 'start', stepName: 'Start', stepType: 'START' },
        {
          stepId: 'review',
          stepName: 'Review',
          stepType: 'USER_TASK',
          milestone: 'order_reviewed',
          userTaskConfig: {
            formSchema: { fields: [{ name: 'approved', type: 'boolean', label: 'Approved' }] },
            assignedTo: 'user-1',
            assignedToRoles: ['reviewer'],
            assigneeKind: 'user',
            formKey: 'sales.review',
            allowedActions: ['complete', 'cancel'],
            assignmentRule: 'rule-1',
            slaDuration: 'P1D',
            escalationRules: [{ trigger: 'sla_breach', action: 'notify', notifyUsers: ['user-2'] }],
            instructions: { en: 'Review the order' },
            entityBindings: [{ entityType: 'sales:order', idPath: 'context.orderId', label: 'Order' }],
            priority: 'high',
            deadline: { duration: 'P2D' },
            reminders: [{ offset: 'PT4H' }],
            onBreach: { action: 'route', transitionId: 'review_to_end' },
            decisions: [{ id: 'approve', label: 'Approve', transitionId: 'review_to_wait', style: 'primary' }],
            editablePrefilled: ['approved'],
          },
        },
        {
          stepId: 'wait',
          stepName: 'Wait for payment',
          stepType: 'WAIT_FOR_CONDITION',
          config: {
            condition: { operator: 'AND', rules: [{ field: 'payment.status', operator: '==', value: 'captured' }] },
            timeout: 'P1D',
            onTimeout: 'FAIL',
          },
        },
        {
          stepId: 'triage',
          stepName: 'AI Triage',
          stepType: 'AUTOMATED',
          milestone: 'triage_completed',
          errorDirective: { mode: 'continueWithFallback', fallbackValue: { triaged: false } },
          activities: [
            {
              activityId: 'set_triaged',
              activityName: 'Set Triaged Flag',
              activityType: 'SET_VARIABLE',
              async: false,
              timeoutMs: 5000,
              config: { assignments: [{ path: 'triaged', value: true }] },
            },
            {
              activityId: 'invoke_triage_agent',
              activityName: 'Invoke Triage Agent',
              activityType: 'INVOKE_AGENT',
              async: false,
              timeoutMs: 30000,
              config: {
                agentId: 'order-triage',
                input: { orderId: '{{context.orderId}}' },
                onResult: { alwaysAsk: true },
              },
            },
          ],
        },
        { stepId: 'handle_error', stepName: 'Handle Error', stepType: 'AUTOMATED' },
        { stepId: 'end', stepName: 'End', stepType: 'END' },
      ] as const,
      transitions: [
        { transitionId: 'start_to_review', fromStepId: 'start', toStepId: 'review', trigger: 'auto', continueOnActivityFailure: false, kind: 'normal', priority: 0 },
        { transitionId: 'review_to_wait', fromStepId: 'review', toStepId: 'wait', trigger: 'manual', continueOnActivityFailure: false, priority: 0 },
        { transitionId: 'review_to_end', fromStepId: 'review', toStepId: 'end', trigger: 'manual', continueOnActivityFailure: false, kind: 'slaBreach', priority: 0 },
        {
          transitionId: 'wait_to_triage',
          fromStepId: 'wait',
          toStepId: 'triage',
          trigger: 'auto',
          condition: { field: 'payment.status', operator: '==', value: 'captured' },
          continueOnActivityFailure: false,
          priority: 1,
        },
        {
          transitionId: 'triage_to_end',
          fromStepId: 'triage',
          toStepId: 'end',
          trigger: 'auto',
          continueOnActivityFailure: false,
          kind: 'outcome',
          outcomeKind: 'approved',
          priority: 1,
        },
        {
          transitionId: 'triage_to_error',
          fromStepId: 'triage',
          toStepId: 'handle_error',
          trigger: 'auto',
          continueOnActivityFailure: false,
          kind: 'error',
          priority: 0,
        },
        { transitionId: 'error_to_end', fromStepId: 'handle_error', toStepId: 'end', trigger: 'auto', continueOnActivityFailure: false, priority: 0 },
      ],
      contextSchema: {
        input: {
          fields: [
            { name: 'orderId', type: 'text', label: 'Order ID', required: true },
            { name: 'channel', type: 'select', options: ['web', 'pos'] },
          ],
        },
      },
      io: {
        inputs: [{ name: 'orderId', type: 'text', label: 'Order ID', required: true }],
        outputs: [{ name: 'triaged', type: 'boolean', label: 'Triaged', required: false }],
      },
      interpolation: 'strict',
      errorHandler: { stepId: 'handle_error' },
    })

    for (const step of workflow.definition.steps) {
      const parsed = workflowStepSchema.safeParse(step)
      expect(parsed.error?.issues ?? []).toEqual([])
      expect(parsed.data).toEqual(step)
    }

    for (const transition of workflow.definition.transitions) {
      const parsed = workflowTransitionSchema.safeParse(transition)
      expect(parsed.error?.issues ?? []).toEqual([])
      expect(parsed.data).toEqual(transition)
    }

    const parsedDefinition = workflowDefinitionDataSchema.safeParse(workflow.definition)
    expect(parsedDefinition.error?.issues ?? []).toEqual([])
    expect(parsedDefinition.data).toEqual(workflow.definition)
  })
})
