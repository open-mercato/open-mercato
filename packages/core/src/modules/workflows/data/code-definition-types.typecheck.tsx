// Compile-time-only drift guard between the engine's zod schemas and the
// code-definition types `defineWorkflow` accepts (#7183, #12600). Never imported
// at runtime: `yarn typecheck` (`tsc --noEmit`) is the only gate that can catch a
// regression here, because this repo's Jest transform runs with
// `isolatedModules: true`.
//
// `@open-mercato/shared` cannot import these schemas, so it mirrors them by hand;
// this file is where the two meet. When it fails, the engine accepts something a
// code-defined workflow cannot express: add the key or member to
// `packages/shared/src/modules/workflows/types.ts` (optional keys and union members
// only — never narrow an existing one), `builder.ts`, and the key lists in
// `lib/__tests__/code-definition-types-parity.test.ts`.
import type { z } from 'zod'
import type { ComparisonOperator, LogicalOperator } from '@open-mercato/core/modules/business_rules/data/validators'
import type {
  ActivityType as CodeActivityType,
  CodeActivityDefinition,
  CodeComparisonOperator,
  CodeLogicalOperator,
  CodeStepDefinition,
  CodeTransitionDefinition,
  CodeWorkflowDefinitionData,
  WorkflowStepType as CodeWorkflowStepType,
} from '@open-mercato/shared/modules/workflows'
import type { BUILTIN_ACTIVITY_TYPE_IDS } from '../lib/activity-types'
import type {
  activityDefinitionSchema,
  contextSchemaSchema,
  stepErrorDirectiveSchema,
  transitionKindSchema,
  userTaskConfigSchema,
  workflowDefinitionDataSchema,
  workflowErrorHandlerSchema,
  workflowIoContractSchema,
  workflowStepSchema,
  workflowStepTypeSchema,
  workflowTransitionSchema,
} from './validators'

type CodeUserTaskConfig = NonNullable<CodeStepDefinition['userTaskConfig']>
type EngineUserTaskConfigInput = z.input<typeof userTaskConfigSchema>
type EngineWorkflowStepType = z.infer<typeof workflowStepTypeSchema>
type BuiltinEngineActivityType = (typeof BUILTIN_ACTIVITY_TYPE_IDS)[number]
type EngineActivityInput = z.input<typeof activityDefinitionSchema>
type EngineStepInput = z.input<typeof workflowStepSchema>
type EngineTransitionInput = z.input<typeof workflowTransitionSchema>
type EngineDefinitionDataInput = z.input<typeof workflowDefinitionDataSchema>

// Editor-only keys intentionally omitted from code-defined workflows (#12600).
type EditorOnlyStepKeys = '_editorPosition' | 'metadata'

// 1. Every step type the engine validates is a code step type, and vice versa.
type MutuallyAssignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
const stepTypesMatch: MutuallyAssignable<EngineWorkflowStepType, CodeWorkflowStepType> = true

// 2. Every built-in activity type is a code activity type, and vice versa.
const activityTypesMatch: MutuallyAssignable<BuiltinEngineActivityType, CodeActivityType> = true

// 3. No `userTaskConfig` key the engine accepts is missing from the code type.
type MissingUserTaskKeys = Exclude<keyof EngineUserTaskConfigInput, keyof CodeUserTaskConfig>
const noMissingUserTaskKeys: [MissingUserTaskKeys] extends [never] ? true : false = true

// 4. No code key is unknown to the engine (zod would strip it on save).
type UnknownUserTaskKeys = Exclude<keyof CodeUserTaskConfig, keyof EngineUserTaskConfigInput>
const noUnknownUserTaskKeys: [UnknownUserTaskKeys] extends [never] ? true : false = true

// 5. Every config the engine accepts is assignable to the code type, nested values
//    included (e.g. a new member of `onBreach.action` or a new key on `deadline`).
const engineConfigFitsCodeType: [EngineUserTaskConfigInput] extends [CodeUserTaskConfig] ? true : false = true

// 6. Activity definition key parity + timeoutMs compatibility.
type MissingActivityKeys = Exclude<keyof EngineActivityInput, keyof CodeActivityDefinition>
type UnknownActivityKeys = Exclude<keyof CodeActivityDefinition, keyof EngineActivityInput>
const noMissingActivityKeys: [MissingActivityKeys] extends [never] ? true : false = true
const noUnknownActivityKeys: [UnknownActivityKeys] extends [never] ? true : false = true
const activityTimeoutMsFits: MutuallyAssignable<EngineActivityInput['timeoutMs'], CodeActivityDefinition['timeoutMs']> = true

// 7. Step definition key parity (excluding editor-only keys) + errorDirective/milestone compatibility.
type MissingStepKeys = Exclude<Exclude<keyof EngineStepInput, EditorOnlyStepKeys>, keyof CodeStepDefinition>
type UnknownStepKeys = Exclude<keyof CodeStepDefinition, keyof EngineStepInput>
const noMissingStepKeys: [MissingStepKeys] extends [never] ? true : false = true
const noUnknownStepKeys: [UnknownStepKeys] extends [never] ? true : false = true
const stepErrorDirectiveFits: [z.input<typeof stepErrorDirectiveSchema>] extends [NonNullable<CodeStepDefinition['errorDirective']>] ? true : false = true
const stepMilestoneFits: MutuallyAssignable<EngineStepInput['milestone'], CodeStepDefinition['milestone']> = true

// 8. Transition definition key parity + kind/outcomeKind compatibility.
type MissingTransitionKeys = Exclude<keyof EngineTransitionInput, keyof CodeTransitionDefinition>
type UnknownTransitionKeys = Exclude<keyof CodeTransitionDefinition, keyof EngineTransitionInput>
const noMissingTransitionKeys: [MissingTransitionKeys] extends [never] ? true : false = true
const noUnknownTransitionKeys: [UnknownTransitionKeys] extends [never] ? true : false = true
const transitionKindFits: MutuallyAssignable<z.infer<typeof transitionKindSchema>, NonNullable<CodeTransitionDefinition['kind']>> = true
const transitionOutcomeKindFits: MutuallyAssignable<EngineTransitionInput['outcomeKind'], CodeTransitionDefinition['outcomeKind']> = true
const comparisonOperatorsMatch: MutuallyAssignable<ComparisonOperator, CodeComparisonOperator> = true
const logicalOperatorsMatch: MutuallyAssignable<LogicalOperator, CodeLogicalOperator> = true

// 9. Definition data key parity + contextSchema/io/interpolation/errorHandler compatibility.
type MissingDefinitionKeys = Exclude<keyof EngineDefinitionDataInput, keyof CodeWorkflowDefinitionData>
type UnknownDefinitionKeys = Exclude<keyof CodeWorkflowDefinitionData, keyof EngineDefinitionDataInput>
const noMissingDefinitionKeys: [MissingDefinitionKeys] extends [never] ? true : false = true
const noUnknownDefinitionKeys: [UnknownDefinitionKeys] extends [never] ? true : false = true
const contextSchemaFits: [z.input<typeof contextSchemaSchema>] extends [NonNullable<CodeWorkflowDefinitionData['contextSchema']>] ? true : false = true
const ioContractFits: [z.input<typeof workflowIoContractSchema>] extends [NonNullable<CodeWorkflowDefinitionData['io']>] ? true : false = true
const interpolationFits: MutuallyAssignable<EngineDefinitionDataInput['interpolation'], CodeWorkflowDefinitionData['interpolation']> = true
const errorHandlerFits: [z.input<typeof workflowErrorHandlerSchema>] extends [NonNullable<CodeWorkflowDefinitionData['errorHandler']>] ? true : false = true

void stepTypesMatch
void activityTypesMatch
void noMissingUserTaskKeys
void noUnknownUserTaskKeys
void engineConfigFitsCodeType
void noMissingActivityKeys
void noUnknownActivityKeys
void activityTimeoutMsFits
void noMissingStepKeys
void noUnknownStepKeys
void stepErrorDirectiveFits
void stepMilestoneFits
void noMissingTransitionKeys
void noUnknownTransitionKeys
void transitionKindFits
void transitionOutcomeKindFits
void comparisonOperatorsMatch
void logicalOperatorsMatch
void noMissingDefinitionKeys
void noUnknownDefinitionKeys
void contextSchemaFits
void ioContractFits
void interpolationFits
void errorHandlerFits
