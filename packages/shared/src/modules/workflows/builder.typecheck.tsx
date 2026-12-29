// Compile-time-only guard for the code-definition types (#7183). Never imported at
// runtime: `yarn typecheck` (`tsc --noEmit`) is the only gate that can catch a
// regression here, because this repo's Jest transform runs with
// `isolatedModules: true` and therefore skips type diagnostics.
//
// It sits outside `__tests__` because `packages/shared/tsconfig.json` excludes that
// directory from `tsc --noEmit`, and it is a `.tsx` for the same mutation-gate reason
// as `lib/i18n/config.typecheck.tsx`.
//
// What it protects: every step type, activity type, and activity/step/transition/
// definition key the workflows engine validates must compile in `defineWorkflow`
// without a cast. The engine side of the contract is guarded in
// `packages/core/src/modules/workflows/data/code-definition-types.typecheck.tsx`.
import { defineWorkflow } from './builder'
import type {
  ActivityType,
  CodeActivityDefinition,
  CodeConditionExpression,
  CodeStepDefinition,
  CodeStepErrorDirective,
  CodeTransitionDefinition,
  CodeWorkflowDefinitionData,
  TransitionKind,
  WorkflowInterpolationMode,
  WorkflowStepType,
} from './types'

type UserTaskConfig = NonNullable<CodeStepDefinition['userTaskConfig']>

// 1. Every engine-supported user-task key, in one USER_TASK step, plus the
//    condition-wait and branching step types, compiles in the builder.
const everyEngineFeature = defineWorkflow({
  workflowId: 'shared.typecheck-engine-parity',
  workflowName: 'Engine parity',
  steps: [
    { stepId: 'start', stepName: 'Start', stepType: 'START' },
    {
      stepId: 'review',
      stepName: 'Review',
      stepType: 'USER_TASK',
      userTaskConfig: {
        formSchema: { fields: [{ name: 'approved', type: 'boolean' }] },
        assignedTo: 'user-1',
        assignedToRoles: ['reviewer'],
        assigneeKind: 'user',
        formKey: 'sales.review',
        allowedActions: ['complete', 'cancel'],
        assignmentRule: 'rule-1',
        slaDuration: 'P1D',
        escalationRules: [{ trigger: 'sla_breach', action: 'notify', notifyUsers: ['user-2'] }],
        instructions: { en: 'Review {{context.orderId}}', pl: 'Sprawdź {{context.orderId}}' },
        entityBindings: [{ entityType: 'sales:order', idPath: 'context.orderId', label: 'Order' }],
        priority: 'high',
        deadline: { duration: 'P2D' },
        reminders: [{ offset: 'PT4H' }],
        onBreach: { action: 'route', transitionId: 'review_to_end' },
        decisions: [
          { id: 'approve', label: 'Approve', transitionId: 'review_to_wait', style: 'primary' },
          { id: 'reject', label: { en: 'Reject' }, transitionId: 'review_to_end', style: 'destructive' },
        ],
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
      stepId: 'branch',
      stepName: 'Branch',
      stepType: 'IF_ELSE',
      milestone: 'decision_ready',
      errorDirective: { mode: 'continueWithFallback', fallbackValue: { branch: 'default' } },
      activities: [
        {
          activityId: 'set_flag',
          activityName: 'Set Flag',
          activityType: 'SET_VARIABLE',
          timeoutMs: 5000,
          config: { assignments: [{ path: 'flagged', value: true }] },
        },
        {
          activityId: 'invoke_triage',
          activityName: 'Invoke Triage',
          activityType: 'INVOKE_AGENT',
          timeoutMs: 30000,
          config: { agentId: 'triage-agent', input: { orderId: '{{context.orderId}}' }, onResult: { alwaysAsk: true } },
        },
      ],
    },
    { stepId: 'route', stepName: 'Route', stepType: 'SWITCH' },
    { stepId: 'handle_error', stepName: 'Handle Error', stepType: 'AUTOMATED' },
    { stepId: 'end', stepName: 'End', stepType: 'END' },
  ] as const,
  transitions: [
    { transitionId: 'start_to_review', fromStepId: 'start', toStepId: 'review', trigger: 'auto', kind: 'normal' },
    { transitionId: 'review_to_wait', fromStepId: 'review', toStepId: 'wait', trigger: 'manual' },
    { transitionId: 'review_to_end', fromStepId: 'review', toStepId: 'end', trigger: 'manual', kind: 'slaBreach' },
    {
      transitionId: 'wait_to_branch',
      fromStepId: 'wait',
      toStepId: 'branch',
      trigger: 'auto',
      condition: { field: 'payment.status', operator: '==', value: 'captured' },
    },
    {
      transitionId: 'branch_to_route',
      fromStepId: 'branch',
      toStepId: 'route',
      trigger: 'auto',
      condition: { operator: 'AND', rules: [{ field: 'flagged', operator: '==', value: true }] },
      kind: 'outcome',
      outcomeKind: 'approved',
    },
    {
      transitionId: 'branch_to_error',
      fromStepId: 'branch',
      toStepId: 'handle_error',
      trigger: 'auto',
      kind: 'error',
    },
    { transitionId: 'route_to_end', fromStepId: 'route', toStepId: 'end', trigger: 'auto' },
    { transitionId: 'error_to_end', fromStepId: 'handle_error', toStepId: 'end', trigger: 'auto' },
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
    outputs: [{ name: 'approved', type: 'boolean', label: 'Approved' }],
  },
  interpolation: 'strict',
  errorHandler: { stepId: 'handle_error' },
})

const workflowErrorHandlerSubworkflow = defineWorkflow({
  workflowId: 'shared.typecheck-error-handler-subworkflow',
  workflowName: 'Error handler sub-workflow',
  steps: [
    { stepId: 'start', stepName: 'Start', stepType: 'START' },
    { stepId: 'end', stepName: 'End', stepType: 'END' },
  ] as const,
  transitions: [
    { transitionId: 'start_to_end', fromStepId: 'start', toStepId: 'end', trigger: 'auto' },
  ],
  errorHandler: { workflowId: 'ops.error-handler', version: 2 },
})

// 2. The new step and activity types are members of the exported unions.
const newStepTypes: WorkflowStepType[] = ['WAIT_FOR_CONDITION', 'IF_ELSE', 'SWITCH']
const newActivityTypes: ActivityType[] = ['SET_VARIABLE', 'INVOKE_AGENT']
const newTransitionKinds: TransitionKind[] = ['normal', 'error', 'slaBreach', 'outcome']
const interpolationModes: WorkflowInterpolationMode[] = ['strict', 'lenient']

// 3. Pre-existing keys keep their original (wide) types — nothing was narrowed.
type MutuallyAssignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
const formSchemaStaysWide: MutuallyAssignable<UserTaskConfig['formSchema'], Record<string, unknown> | undefined> = true
const assignedToStaysWide: MutuallyAssignable<UserTaskConfig['assignedTo'], string | string[] | undefined> = true

// 4. The new keys are still checked, not `unknown`.
// @ts-expect-error 'urgent' is not an engine priority
const badPriority: UserTaskConfig = { priority: 'urgent' }
// @ts-expect-error a decision must name the transition it routes to
const decisionWithoutRoute: UserTaskConfig = { decisions: [{ id: 'approve', label: 'Approve' }] }
// @ts-expect-error 'WAIT_FOR_EVENT' is not an engine step type
const unknownStepType: WorkflowStepType = 'WAIT_FOR_EVENT'
// @ts-expect-error 'RUN_SCRIPT' is not a built-in engine activity type
const unknownActivityType: ActivityType = 'RUN_SCRIPT'
// @ts-expect-error timeoutMs must be a number
const badActivityTimeout: CodeActivityDefinition = { activityId: 'a', activityName: 'A', activityType: 'SET_VARIABLE', config: {}, timeoutMs: '5s' }
// @ts-expect-error 'retry' is not a valid errorDirective mode
const badErrorDirective: CodeStepErrorDirective = { mode: 'retry' }
// @ts-expect-error 'fallback' is not a valid transition kind
const badTransitionKind: CodeTransitionDefinition['kind'] = 'fallback'
// @ts-expect-error 'LIKE' is not a valid comparison operator
const badCondition: CodeConditionExpression = { field: 'a', operator: 'LIKE', value: 'x' }
// @ts-expect-error 'relaxed' is not a valid interpolation mode
const badInterpolation: CodeWorkflowDefinitionData['interpolation'] = 'relaxed'
const badErrorHandlerStep = defineWorkflow({
  workflowId: 'shared.typecheck-bad-error-handler',
  workflowName: 'Bad error handler step',
  steps: [
    { stepId: 'start', stepName: 'Start', stepType: 'START' },
    { stepId: 'end', stepName: 'End', stepType: 'END' },
  ] as const,
  transitions: [
    { transitionId: 'start_to_end', fromStepId: 'start', toStepId: 'end', trigger: 'auto' },
  ],
  // @ts-expect-error 'missing_step' is not a declared stepId
  errorHandler: { stepId: 'missing_step' },
})

void everyEngineFeature
void workflowErrorHandlerSubworkflow
void newStepTypes
void newActivityTypes
void newTransitionKinds
void interpolationModes
void formSchemaStaysWide
void assignedToStaysWide
void badPriority
void decisionWithoutRoute
void unknownStepType
void unknownActivityType
void badActivityTimeout
void badErrorDirective
void badTransitionKind
void badCondition
void badInterpolation
void badErrorHandlerStep
