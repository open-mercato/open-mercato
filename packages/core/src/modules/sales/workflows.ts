/**
 * Sales Module — Code-Based Workflow Definitions
 *
 * Order approval workflow shipped with the sales module.
 */

import { defineWorkflow, createWorkflowsModuleConfig } from '@open-mercato/shared/modules/workflows'
import { registerWorkflowSafeCommands } from '@open-mercato/shared/modules/workflows/safe-commands'

registerWorkflowSafeCommands([
  {
    commandId: 'sales.orders.update',
    requiredFeatures: ['sales.orders.manage'],
    risk: 'medium',
    labelKey: 'sales.workflows.commands.orders.update',
    // GRANDFATHERED: the only command reachable by UPDATE_ENTITY before the
    // tenant enablement setting existed, and the one `sales.order-approval`
    // (shipped above, and as a gallery template) runs on every transition. A
    // tenant that never opens the settings page must keep executing it, so this
    // flag is what makes the gate ship without changing anybody's behaviour.
    // New candidates MUST NOT copy it — see workflow-safe-commands.ts.
    defaultEnabled: true,
  },
])

const orderApproval = defineWorkflow({
  workflowId: 'sales.order-approval',
  workflowName: 'Sales Order Approval Workflow',
  description: 'Approval workflow for sales orders requiring authorization before processing',
  metadata: { category: 'Sales', tags: ['sales', 'approval', 'order'], icon: 'check-circle' },
  steps: [
    { stepId: 'start', stepName: 'Start', stepType: 'START', description: 'Initialize order approval workflow' },
    {
      stepId: 'pending_approval',
      stepName: 'Pending Approval',
      stepType: 'USER_TASK',
      description: 'Order awaiting approval decision',
      userTaskConfig: {
        formSchema: {
          type: 'object',
          required: ['decision'],
          properties: {
            comments: { type: 'string', title: 'Comments', description: 'Optional comments for the decision' },
            decision: { enum: ['approve', 'reject'], type: 'string', title: 'Decision', description: 'Approve or reject the order' },
          },
        },
        slaDuration: 'PT24H',
      },
    },
    { stepId: 'approved', stepName: 'Approved', stepType: 'AUTOMATED', description: 'Order has been approved' },
    { stepId: 'rejected', stepName: 'Rejected', stepType: 'AUTOMATED', description: 'Order has been rejected' },
    { stepId: 'end', stepName: 'Complete', stepType: 'END', description: 'Workflow complete' },
  ] as const,
  transitions: [
    {
      transitionId: 'start_to_pending',
      transitionName: 'Submit for Approval',
      fromStepId: 'start',
      toStepId: 'pending_approval',
      trigger: 'auto',
      priority: 100,
      continueOnActivityFailure: true,
      activities: [
        {
          activityId: 'set_pending_status',
          activityName: 'Set Order to Pending Approval',
          activityType: 'UPDATE_ENTITY',
          async: false,
          config: {
            commandId: 'sales.orders.update',
            statusDictionary: 'sales.order_status',
            input: { id: '{{context.orderId}}', statusValue: 'pending_approval' },
          },
          retryPolicy: { maxAttempts: 3, initialIntervalMs: 1000, backoffCoefficient: 2, maxIntervalMs: 10000 },
        },
        {
          activityId: 'emit_approval_requested',
          activityName: 'Emit Approval Requested Event',
          activityType: 'EMIT_EVENT',
          async: true,
          config: {
            eventName: 'sales.order.approval.requested',
            payload: { orderId: '{{context.orderId}}', workflowInstanceId: '{{workflow.instanceId}}' },
          },
        },
      ],
    },
    {
      transitionId: 'pending_approval_to_approved',
      transitionName: 'Approve Order',
      fromStepId: 'pending_approval',
      toStepId: 'approved',
      trigger: 'auto',
      priority: 100,
      preConditions: [{ ruleId: 'workflow_order_approval_check_approved', required: true }],
      continueOnActivityFailure: true,
      activities: [
        {
          activityId: 'set_approved_status',
          activityName: 'Set Order to Approved',
          activityType: 'UPDATE_ENTITY',
          async: false,
          config: {
            commandId: 'sales.orders.update',
            statusDictionary: 'sales.order_status',
            input: { id: '{{context.orderId}}', statusValue: 'approved' },
          },
          retryPolicy: { maxAttempts: 3, initialIntervalMs: 1000, backoffCoefficient: 2, maxIntervalMs: 10000 },
        },
        {
          activityId: 'emit_order_approved',
          activityName: 'Emit Order Approved Event',
          activityType: 'EMIT_EVENT',
          async: true,
          config: {
            eventName: 'sales.order.approval.approved',
            payload: {
              orderId: '{{context.orderId}}',
              workflowInstanceId: '{{workflow.instanceId}}',
              approvedBy: '{{context.completedBy}}',
              comments: '{{context.comments}}',
            },
          },
        },
      ],
    },
    {
      transitionId: 'pending_approval_to_rejected',
      transitionName: 'Reject Order',
      fromStepId: 'pending_approval',
      toStepId: 'rejected',
      trigger: 'auto',
      priority: 90,
      preConditions: [{ ruleId: 'workflow_order_approval_check_rejected', required: true }],
      continueOnActivityFailure: true,
      activities: [
        {
          activityId: 'set_rejected_status',
          activityName: 'Set Order to Rejected',
          activityType: 'UPDATE_ENTITY',
          async: false,
          config: {
            commandId: 'sales.orders.update',
            statusDictionary: 'sales.order_status',
            input: { id: '{{context.orderId}}', statusValue: 'rejected' },
          },
          retryPolicy: { maxAttempts: 3, initialIntervalMs: 1000, backoffCoefficient: 2, maxIntervalMs: 10000 },
        },
        {
          activityId: 'emit_order_rejected',
          activityName: 'Emit Order Rejected Event',
          activityType: 'EMIT_EVENT',
          async: true,
          config: {
            eventName: 'sales.order.approval.rejected',
            payload: {
              orderId: '{{context.orderId}}',
              workflowInstanceId: '{{workflow.instanceId}}',
              rejectedBy: '{{context.completedBy}}',
              comments: '{{context.comments}}',
            },
          },
        },
      ],
    },
    {
      transitionId: 'approved_to_end',
      transitionName: 'Complete After Approval',
      fromStepId: 'approved',
      toStepId: 'end',
      trigger: 'auto',
      priority: 100,
      continueOnActivityFailure: true,
    },
    {
      transitionId: 'rejected_to_end',
      transitionName: 'Complete After Rejection',
      fromStepId: 'rejected',
      toStepId: 'end',
      trigger: 'auto',
      priority: 100,
      continueOnActivityFailure: true,
    },
  ],
  triggers: [{
    triggerId: 'order_approval_trigger',
    name: 'Order Approval Trigger',
    description: 'Triggers when a new sales order is created',
    eventPattern: 'sales.order.created',
    config: {
      entityType: 'SalesOrder',
      contextMapping: [{ targetKey: 'orderId', sourceExpression: 'id' }],
    },
    enabled: true,
    priority: 0,
  }],
})

export const workflowsConfig = createWorkflowsModuleConfig({
  moduleId: 'sales',
  workflows: [orderApproval],
})

export default workflowsConfig
