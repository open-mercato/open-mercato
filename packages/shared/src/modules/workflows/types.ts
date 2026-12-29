/**
 * Code-Based Workflow Definitions — Shared Types
 *
 * These types are used by the builder API, generator extension, and in-memory registry.
 * They mirror the JSONB shape stored in workflow_definitions.definition but add
 * generic type safety for step ID references in transitions.
 *
 * The engine's zod schemas (`@open-mercato/core/modules/workflows/data/validators`)
 * and built-in activity registry (`lib/activity-types.ts`) are the source of truth.
 * This package cannot import them, so the unions and definition shapes are mirrored
 * by hand and guarded against drift by `code-definition-types.typecheck.tsx` and
 * `code-definition-types-parity.test.ts` in the core workflows module.
 */

// ============================================================================
// Step Types
// ============================================================================

export type WorkflowStepType =
  | 'START'
  | 'END'
  | 'USER_TASK'
  | 'AUTOMATED'
  | 'PARALLEL_FORK'
  | 'PARALLEL_JOIN'
  | 'SUB_WORKFLOW'
  | 'WAIT_FOR_SIGNAL'
  | 'WAIT_FOR_TIMER'
  | 'WAIT_FOR_CONDITION'
  | 'IF_ELSE'
  | 'SWITCH'

export type TransitionTrigger = 'auto' | 'manual' | 'signal' | 'timer'

export type TransitionKind = 'normal' | 'error' | 'slaBreach' | 'outcome'

export type ActivityType =
  | 'SEND_EMAIL'
  | 'CALL_API'
  | 'UPDATE_ENTITY'
  | 'EMIT_EVENT'
  | 'CALL_WEBHOOK'
  | 'EXECUTE_FUNCTION'
  | 'WAIT'
  | 'SET_VARIABLE'
  | 'INVOKE_AGENT'

// ============================================================================
// Activity Definition
// ============================================================================

export interface CodeActivityDefinition {
  activityId: string
  activityName: string
  activityType: ActivityType
  config: Record<string, unknown>
  async?: boolean
  retryPolicy?: {
    maxAttempts: number
    initialIntervalMs: number
    backoffCoefficient: number
    maxIntervalMs: number
  }
  timeoutMs?: number
  timeout?: string
  compensation?: {
    activityId: string
    automatic?: boolean
  }
}

// ============================================================================
// Step Definition (generic over step IDs)
// ============================================================================

export type CodeStepErrorDirectiveMode = 'fail' | 'continueWithFallback' | 'failureQueue'

export interface CodeStepErrorDirective {
  mode: CodeStepErrorDirectiveMode
  fallbackValue?: unknown
}

export interface CodeStepDefinition<TStepId extends string = string> {
  stepId: TStepId
  stepName: string
  stepType: WorkflowStepType
  description?: string
  config?: Record<string, unknown>
  userTaskConfig?: {
    formSchema?: Record<string, unknown>
    assignedTo?: string | string[]
    assignmentRule?: string
    slaDuration?: string
    /** An absolute ISO date or datetime, usually `{{context.*}}`; validated at registration. */
    deadlineAt?: string
    escalationRules?: Array<{
      trigger: 'sla_breach' | 'no_progress' | 'custom'
      action: 'reassign' | 'notify' | 'escalate'
      escalateTo?: string
      notifyUsers?: string[]
    }>
    assignedToRoles?: string[]
    assigneeKind?: 'user' | 'customer'
    formKey?: string
    allowedActions?: string[]
    instructions?: string | Record<string, string>
    entityBindings?: Array<{
      entityType: string
      idPath: string
      label?: string | Record<string, string>
    }>
    priority?: 'low' | 'medium' | 'high' | 'extreme'
    /** A duration anchored to task creation; mutually exclusive with `deadlineAt`. */
    deadline?: {
      duration: string
    }
    reminders?: Array<{
      offset: string
    }>
    onBreach?: {
      action: 'notify' | 'reassign' | 'route'
      reassignTo?: string
      transitionId?: string
    }
    decisions?: Array<{
      id: string
      label: string | Record<string, string>
      transitionId: string
      style?: 'primary' | 'secondary' | 'destructive'
    }>
    editablePrefilled?: string[]
    completion?: {
      surface: 'core' | 'host'
      href?: string
    }
  }
  subWorkflowConfig?: {
    subWorkflowId: string
    version?: number
    inputMapping?: Record<string, string>
    outputMapping?: Record<string, string>
    timeoutMs?: number
  }
  signalConfig?: {
    signalName: string
    timeout?: string
  }
  activities?: CodeActivityDefinition[]
  timeout?: string
  retryPolicy?: {
    maxAttempts: number
    backoffMs: number
  }
  preConditions?: Array<{
    ruleId: string
    required?: boolean
    validationMessage?: Record<string, string>
  }>
  errorDirective?: CodeStepErrorDirective
  milestone?: string
}

// ============================================================================
// Transition Definition (generic over step IDs)
// ============================================================================

export type CodeComparisonOperator =
  | '='
  | '=='
  | '!='
  | '>'
  | '>='
  | '<'
  | '<='
  | 'IN'
  | 'NOT_IN'
  | 'CONTAINS'
  | 'NOT_CONTAINS'
  | 'STARTS_WITH'
  | 'ENDS_WITH'
  | 'MATCHES'
  | 'IS_EMPTY'
  | 'IS_NOT_EMPTY'

export type CodeLogicalOperator = 'AND' | 'OR' | 'NOT'

export interface CodeSimpleCondition {
  field: string
  operator: CodeComparisonOperator
  value: unknown
  valueField?: string
}

export interface CodeGroupCondition {
  operator: CodeLogicalOperator
  rules: CodeConditionExpression[]
}

export type CodeConditionExpression = CodeSimpleCondition | CodeGroupCondition

export interface CodeTransitionDefinition<TStepId extends string = string> {
  transitionId: string
  fromStepId: TStepId
  toStepId: TStepId
  transitionName?: string
  trigger: TransitionTrigger
  preConditions?: Array<{
    ruleId: string
    required?: boolean
  }>
  postConditions?: Array<{
    ruleId: string
    required?: boolean
  }>
  condition?: CodeConditionExpression | null
  activities?: CodeActivityDefinition[]
  continueOnActivityFailure?: boolean
  kind?: TransitionKind
  outcomeKind?: string
  priority?: number
}

// ============================================================================
// Trigger Definition
// ============================================================================

export interface CodeTriggerDefinition {
  triggerId: string
  name: string
  description?: string | null
  eventPattern: string
  config?: {
    filterConditions?: Array<{
      field: string
      operator: string
      value: unknown
    }>
    contextMapping?: Array<{
      targetKey: string
      sourceExpression: string
      defaultValue?: unknown
    }>
    debounceMs?: number
    maxConcurrentInstances?: number
    entityType?: string
  } | null
  enabled: boolean
  priority: number
}

// ============================================================================
// Workflow Definition Data (matches JSONB shape)
// ============================================================================

export type CodeWorkflowFieldType = 'text' | 'number' | 'boolean' | 'select' | 'date'

export interface CodeWorkflowContextSchemaField {
  name: string
  type: CodeWorkflowFieldType
  label?: string
  required?: boolean
  options?: string[]
}

export interface CodeWorkflowContextSchema {
  input?: {
    fields: CodeWorkflowContextSchemaField[]
  }
}

export interface CodeWorkflowPortField {
  name: string
  type: CodeWorkflowFieldType
  label: string
  required?: boolean
  options?: string[]
}

export interface CodeWorkflowIoContract {
  inputs?: CodeWorkflowPortField[]
  outputs?: CodeWorkflowPortField[]
}

export type WorkflowInterpolationMode = 'strict' | 'lenient'

export interface CodeWorkflowErrorHandler<TStepId extends string = string> {
  workflowId?: string
  version?: number
  stepId?: TStepId
}

export interface CodeWorkflowDefinitionData {
  steps: CodeStepDefinition[]
  transitions: CodeTransitionDefinition[]
  triggers?: CodeTriggerDefinition[]
  contextSchema?: CodeWorkflowContextSchema
  io?: CodeWorkflowIoContract
  interpolation?: WorkflowInterpolationMode
  errorHandler?: CodeWorkflowErrorHandler
  queries?: unknown[]
  signals?: unknown[]
  timers?: unknown[]
}

// ============================================================================
// Code Workflow Definition (output of defineWorkflow)
// ============================================================================

export interface CodeWorkflowDefinition {
  workflowId: string
  workflowName: string
  description: string | null
  version: number
  enabled: boolean
  metadata: { tags?: string[]; category?: string; icon?: string } | null
  definition: CodeWorkflowDefinitionData
  moduleId: string
}

// ============================================================================
// Module Config (for generator discovery)
// ============================================================================

export interface WorkflowsModuleConfig {
  moduleId: string
  workflows: CodeWorkflowDefinition[]
}
