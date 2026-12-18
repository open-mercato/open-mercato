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
  CreateWorkflowDefinitionApiInput,
  CreateWorkflowDefinitionInput,
  TaskDeadline as ValidatorsTaskDeadline,
  UpdateWorkflowDefinitionApiInput,
  UpdateWorkflowDefinitionInput,
  UserTaskConfig,
  activityDefinitionSchema,
  contextSchemaSchema,
  stepErrorDirectiveSchema,
  transitionKindSchema,
  userTaskConfigSchema,
  workflowErrorHandlerSchema,
  workflowIoContractSchema,
  workflowStepTypeSchema,
  workflowTransitionSchema,
} from './validators'
import type { TaskDeadline } from './task-primitives'
import { workflowDefinitionDataSchema, workflowStepSchema } from './validators'
import type {
  workflowDefinitionDetailResponseSchema,
  workflowDefinitionListResponseSchema,
  workflowDefinitionMutationResponseSchema,
  workflowDefinitionResetResponseSchema,
  workflowDefinitionResponseSchema,
} from '../api/openapi'
import { resolveTaskDeadlinePersistence, type TaskDeadlinePersistence } from '../lib/task-inspector-config'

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

// What it protects (#7181): an absolute deadline is the ADDITIVE sibling
// `userTaskConfig.deadlineAt`, never a form of `deadline`. `TaskDeadline` —
// re-exported from `data/validators` — must keep `duration` as a required
// `string`, so consumer code reading `deadline.duration` as a `string` keeps
// compiling (BACKWARD_COMPATIBILITY.md). The same holds for every schema RESULT
// that nests it: a parsed step or definition, the definition API inputs, and the
// definition response schemas the routes document.
// 1. `TaskDeadline['duration']` is still exactly `string` — not optional, not widened.
const durationIsString: MutuallyAssignable<TaskDeadline['duration'], string> = true

// 2. The whole legacy shape is unchanged: `{ duration: string }`, nothing more.
const shapeIsUnchanged: MutuallyAssignable<TaskDeadline, { duration: string }> = true

// 3. The re-export from `data/validators` is the same contract.
const validatorsReExportIsUnchanged: MutuallyAssignable<ValidatorsTaskDeadline, { duration: string }> = true

// 4. Consumer code that treats `deadline.duration` as a `string` compiles.
function readDuration(deadline: TaskDeadline): string {
  return deadline.duration
}

// 5. An absolute `at` was never a `TaskDeadline` and still is not one.
// @ts-expect-error an `at`-only deadline has no `duration`, so it is not a TaskDeadline
const absoluteIsNotADeadline: TaskDeadline = { at: '{{context.dueDate}}' }

// 6. The absolute form is the optional sibling `deadlineAt`, a plain string.
const deadlineAtIsOptionalString: MutuallyAssignable<UserTaskConfig['deadlineAt'], string | undefined> = true
const absoluteConfig: UserTaskConfig = { deadlineAt: '{{context.dueDate}}' }

// 7. The NESTED contracts are unchanged too: `UserTaskConfig['deadline']`,
//    `TaskDeadlinePersistence['deadline']` and the `resolveTaskDeadlinePersistence`
//    return type still carry exactly `TaskDeadline`.
const configDeadlineIsLegacy: MutuallyAssignable<UserTaskConfig['deadline'], TaskDeadline | undefined> = true
const persistenceDeadlineIsLegacy: MutuallyAssignable<
  TaskDeadlinePersistence['deadline'],
  TaskDeadline | undefined
> = true
const persistenceReturnIsLegacy: MutuallyAssignable<
  ReturnType<typeof resolveTaskDeadlinePersistence>,
  TaskDeadlinePersistence
> = true

// 8. Consumer code that narrows the nested deadline and reads it as before compiles.
function readConfigDuration(config: UserTaskConfig): string | null {
  if (!config.deadline) return null
  const deadline: TaskDeadline = config.deadline
  const duration: string = config.deadline.duration
  return deadline.duration === duration ? duration : null
}
function readPersistedDuration(config: UserTaskConfig, edited: string): string | null {
  const persisted = resolveTaskDeadlinePersistence(config, edited)
  if (!persisted.deadline) return persisted.slaDuration ?? null
  const deadline: TaskDeadline = persisted.deadline
  const duration: string = persisted.deadline.duration
  return deadline.duration === duration ? duration : null
}

// 9. The enclosing schema RESULTS are unchanged: a consumer parsing with them
//    narrows the deadline and reads `duration` as a `string`, and may assign the
//    parsed config to `UserTaskConfig`.
type StepDeadline<Step extends { userTaskConfig?: { deadline?: unknown } }> = NonNullable<
  Step['userTaskConfig']
>['deadline']
type DefinitionDeadline<Definition extends { steps: Array<{ userTaskConfig?: { deadline?: unknown } }> }> =
  StepDeadline<Definition['steps'][number]>

function readParsedStepDuration(raw: unknown): string | null {
  const step = workflowStepSchema.parse(raw)
  if (!step.userTaskConfig?.deadline) return null
  const config: UserTaskConfig = step.userTaskConfig
  const duration: string = step.userTaskConfig.deadline.duration
  return config.deadline?.duration === duration ? duration : null
}
function readParsedDefinitionDuration(raw: unknown): string | null {
  const definition = workflowDefinitionDataSchema.parse(raw)
  const config: UserTaskConfig | undefined = definition.steps[0]?.userTaskConfig
  const duration: string | undefined = definition.steps[0]?.userTaskConfig?.deadline?.duration
  return config?.deadline?.duration === duration ? (duration ?? null) : null
}

type Legacy = TaskDeadline | undefined
const createInputIsLegacy: MutuallyAssignable<DefinitionDeadline<CreateWorkflowDefinitionInput['definition']>, Legacy> = true
const updateInputIsLegacy: MutuallyAssignable<
  DefinitionDeadline<NonNullable<UpdateWorkflowDefinitionInput['definition']>>,
  Legacy
> = true
const createApiInputIsLegacy: MutuallyAssignable<
  DefinitionDeadline<CreateWorkflowDefinitionApiInput['definition']>,
  Legacy
> = true
const updateApiInputIsLegacy: MutuallyAssignable<
  DefinitionDeadline<NonNullable<UpdateWorkflowDefinitionApiInput['definition']>>,
  Legacy
> = true

type ResponseRow = z.infer<typeof workflowDefinitionResponseSchema>
const responseIsLegacy: MutuallyAssignable<DefinitionDeadline<ResponseRow['definition']>, Legacy> = true
const listResponseIsLegacy: MutuallyAssignable<
  z.infer<typeof workflowDefinitionListResponseSchema>['data'][number],
  ResponseRow
> = true
const detailResponseIsLegacy: MutuallyAssignable<
  z.infer<typeof workflowDefinitionDetailResponseSchema>['data'],
  ResponseRow
> = true
const mutationResponseIsLegacy: MutuallyAssignable<
  z.infer<typeof workflowDefinitionMutationResponseSchema>['data'],
  ResponseRow
> = true
const resetResponseIsLegacy: MutuallyAssignable<
  z.infer<typeof workflowDefinitionResetResponseSchema>['data'],
  ResponseRow | null
> = true

// 10. A code-defined USER_TASK declares the absolute form as the sibling key,
//    and its `deadline` stays duration-only.
const codeStepCarriesAt: CodeStepDefinition = {
  stepId: 'review',
  stepName: 'Review',
  stepType: 'USER_TASK',
  userTaskConfig: { deadlineAt: '{{context.dueDate}}' },
}
const codeStepDeadlineIsLegacy: MutuallyAssignable<
  NonNullable<CodeStepDefinition['userTaskConfig']>['deadline'],
  TaskDeadline | undefined
> = true

void codeStepCarriesAt
void readParsedStepDuration
void readParsedDefinitionDuration
void createInputIsLegacy
void updateInputIsLegacy
void createApiInputIsLegacy
void updateApiInputIsLegacy
void responseIsLegacy
void listResponseIsLegacy
void detailResponseIsLegacy
void mutationResponseIsLegacy
void resetResponseIsLegacy
void configDeadlineIsLegacy
void persistenceDeadlineIsLegacy
void persistenceReturnIsLegacy
void readConfigDuration
void readPersistedDuration
void durationIsString
void shapeIsUnchanged
void validatorsReExportIsUnchanged
void readDuration
void absoluteIsNotADeadline
void deadlineAtIsOptionalString
void absoluteConfig
void codeStepDeadlineIsLegacy
