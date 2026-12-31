import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
/**
 * Workflows Module - Dependency Injection
 *
 * Register workflow engine services in the DI container.
 */

import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { asFunction } from 'awilix'
import { createGenericOptimisticLockReader } from '@open-mercato/shared/lib/crud/optimistic-lock'
import { registerOptimisticLockReaders } from '@open-mercato/shared/lib/crud/optimistic-lock-store'
import { WorkflowDefinition } from './data/entities'
import * as workflowExecutor from './lib/workflow-executor'
import * as stepHandler from './lib/step-handler'
import * as transitionHandler from './lib/transition-handler'
import * as activityExecutor from './lib/activity-executor'
import * as workflowApiMockContext from './lib/api-mock-context'
import * as eventLogger from './lib/event-logger'
import * as signalHandler from './lib/signal-handler'
import * as timerHandler from './lib/timer-handler'
import * as conditionHandler from './lib/condition-handler'
import * as taskHandler from './lib/task-handler'
import * as taskCompletionGuards from './lib/task-completion-guards'
import * as workInboxService from './lib/work-inbox/service'
import { sqlWorkInboxReadSession } from './lib/work-inbox/read-session'
import { createWorkflowDefinitionAuthoring } from './lib/owned-definition'
import { createWorkflowExampleAuthoring } from './lib/example-definition-authoring'
import { createWorkflowDeferredAgentCompletion } from './lib/invoke-agent-deferred-completion'
import { createWorkflowStepProgress } from './lib/step-progress'
import { registerWorkInboxSources } from './lib/work-inbox/provider'
import { userTaskWorkInboxSource, WORKFLOWS_MODULE_ID } from './lib/work-inbox/user-task-source'
import { createWorkflowPrivacyService, createWorkflowsPrivacyHandler } from './lib/privacy'
import { createActorPrivacyHandler } from './lib/actorPrivacy'

// Register the `workflows.definition` optimistic-lock reader at module-DI load
// time (top-level, like sales/customers) so it is present in the global reader
// store before any request-scoped `crudMutationGuardService` snapshots
// `getAllOptimisticLockReaders()`. Registering it only as a side-effect of
// importing the definition route module left it absent from that snapshot, so
// the guard short-circuited and the visual editor's stale saves overwrote with
// no 409 and no conflict bar.
registerOptimisticLockReaders({
  'workflows.definition': createGenericOptimisticLockReader({
    entity: WorkflowDefinition,
    idField: 'id',
    tenantField: 'tenantId',
    orgField: 'organizationId',
    softDeleteField: 'deletedAt',
  }),
})

// Registered at module-DI load time (top-level, like the optimistic-lock reader
// above) so the `user_task` source is present before the first work-inbox
// request resolves `workInboxService`. Registration merges by module id, so
// `agent_orchestrator` registering `agent_disposition` from its own `di.ts` adds
// to this set regardless of which module loads first — and when enterprise is
// absent the inbox simply lists workflow tasks (spec §2.3).
registerWorkInboxSources([
  { moduleId: WORKFLOWS_MODULE_ID, sources: [userTaskWorkInboxSource] },
])

export function register(container: AwilixContainer): void {
  container.register({
    workflowExecutor: asFunction(() => workflowExecutor).scoped(),
    stepHandler: asFunction(() => stepHandler).scoped(),
    transitionHandler: asFunction(() => transitionHandler).scoped(),
    activityExecutor: asFunction(() => activityExecutor).scoped(),
    workflowApiMockContext: asFunction(() => workflowApiMockContext).scoped(),
    eventLogger: asFunction(() => eventLogger).scoped(),
    signalHandler: asFunction(() => signalHandler).scoped(),
    timerHandler: asFunction(() => timerHandler).scoped(),
    conditionHandler: asFunction(() => conditionHandler).scoped(),
    taskHandler: asFunction(() => taskHandler).scoped(),
    // Host modules register completion vetoes here; `completeUserTask` and the
    // task detail affordances consult them — see lib/task-completion-guards.ts.
    taskCompletionGuards: asFunction(() => taskCompletionGuards).scoped(),
    workInboxService: asFunction(() => workInboxService).scoped(),
    // The bounded Work Inbox selects pages through this seam (#8165).
    workInboxReadSession: asFunction(() => sqlWorkInboxReadSession).scoped(),
    // Lets another module own a real workflow definition instead of building a
    // second executor for its simple case — see lib/owned-definition.ts.
    workflowDefinitionAuthoring: asScopedService((scope) => createWorkflowDefinitionAuthoring(scope)),
    workflowExampleAuthoring: asScopedService((scope) => createWorkflowExampleAuthoring(scope)),
    // An external agent runtime reports a deferred INVOKE_AGENT outcome here —
    // see lib/invoke-agent-deferred-completion.ts.
    workflowDeferredAgentCompletion: asScopedService((scope) => createWorkflowDeferredAgentCompletion(scope)),
    // Report a running step's sub-status and/or a run-log message (never moves
    // the step state machine) — see lib/step-progress.ts.
    workflowStepProgress: asScopedService((scope) => createWorkflowStepProgress(scope.resolve<EntityManager>('em'))),
    workflowsActorPrivacyHandler: asScopedService((scope) =>
      createActorPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
    workflowsPrivacyHandler: asScopedService((scope) =>
      createWorkflowsPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
    workflowPrivacyService: asScopedService((scope) =>
      createWorkflowPrivacyService(scope.resolve<EntityManager>('em')),
    ),
  })
}

defineProcessDiRegistrar(register)
