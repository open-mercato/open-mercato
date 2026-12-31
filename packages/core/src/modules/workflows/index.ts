/**
 * Workflows Module
 *
 * Orchestrates long-running business processes with state management,
 * transitions, activities, user tasks, and event handling.
 */

import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo = {
  name: 'workflows',
  title: 'Workflow Engine',
  description: 'Orchestrate business processes with state machines, transitions, and activities',
  version: '1.0.0',
  author: 'Open Mercato',
  requires: ['business_rules'],
  ejectable: true,
}

export {
  WORKFLOW_API_MOCK_MAX_MATCH_WORK,
  WORKFLOW_API_MOCK_MAX_PATTERN_LENGTH,
  WORKFLOW_API_MOCK_MAX_RULES,
  WORKFLOW_API_MOCK_MAX_URL_LENGTH,
  WORKFLOW_API_MOCK_MAX_WILDCARDS,
  WORKFLOW_API_MOCK_REDACTED_VALUE,
  WORKFLOW_API_MOCK_UNMATCHED_JOURNAL_MAX,
  workflowApiMockMatchModeSchema,
  workflowApiMockMethodSchema,
  workflowApiMockResponseSchema,
  workflowApiMockRuleSchema,
  workflowApiMocksInputSchema,
} from './lib/api-mock-schemas'

export type {
  WorkflowApiCallDescriptor,
  WorkflowApiMockContextOptions,
  WorkflowApiMockDecision,
  WorkflowApiMockErrorCode,
  WorkflowApiMockHitEvent,
  WorkflowApiMockMatchMode,
  WorkflowApiMockMissEvent,
  WorkflowApiMockMissResolution,
  WorkflowApiMockResolution,
  WorkflowApiMockResponse,
  WorkflowApiMockRule,
  WorkflowApiMockRuleInput,
  WorkflowApiMockSession,
  WorkflowApiMockUsage,
  WorkflowApiMocksInput,
  WorkflowApiRecordedFixture,
  WorkflowApiRequestSummary,
} from './lib/api-mock-context'
