import type { BusinessRuleFormValues } from '../formConfig'
import type { CreateBusinessRuleInput } from '../../data/validators'
import { toDateInputValue } from '@open-mercato/shared/lib/date/format'
<<<<<<< HEAD
=======
import { formatDisplayDate } from '@open-mercato/ui/primitives/date-format'
import { isGroupCondition } from './conditionValidation'
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))

/**
 * Convert form values to API payload
 */
export function buildRulePayload(
  formValues: BusinessRuleFormValues,
  tenantId: string,
  organizationId: string,
  createdBy?: string
): CreateBusinessRuleInput {
  return {
    ruleId: formValues.ruleId,
    ruleName: formValues.ruleName,
    description: formValues.description || null,
    ruleType: formValues.ruleType,
    ruleCategory: formValues.ruleCategory || null,
    entityType: formValues.entityType,
    eventType: formValues.eventType || null,
    conditionExpression: formValues.conditionExpression,
    successActions: formValues.successActions || null,
    failureActions: formValues.failureActions || null,
    enabled: formValues.enabled,
    priority: formValues.priority,
    version: formValues.version,
    effectiveFrom: formValues.effectiveFrom || null,
    effectiveTo: formValues.effectiveTo || null,
    tenantId,
    organizationId,
    createdBy: createdBy || null,
  }
}

/**
 * Convert API rule to form values
 */
export function parseRuleToFormValues(rule: any): BusinessRuleFormValues {
  // Normalize condition expression to GroupCondition format if needed (preserving AND, OR, and NOT groups)
  let conditionExpression = rule.conditionExpression
  if (conditionExpression && !isGroupCondition(conditionExpression)) {
    // It's a single condition, wrap it in a group
    conditionExpression = {
      operator: 'AND',
      rules: [conditionExpression]
    }
  }

  return {
    ruleId: rule.ruleId,
    ruleName: rule.ruleName,
    description: rule.description,
    ruleType: rule.ruleType,
    ruleCategory: rule.ruleCategory,
    entityType: rule.entityType,
    eventType: rule.eventType,
    conditionExpression,
    successActions: rule.successActions,
    failureActions: rule.failureActions,
    enabled: rule.enabled,
    priority: rule.priority,
    version: rule.version,
    effectiveFrom: toDateInputValue(rule.effectiveFrom),
    effectiveTo: toDateInputValue(rule.effectiveTo),
  }
}

/**
 * Generate a rule ID from rule name
 */
export function generateRuleId(ruleName: string): string {
  return ruleName
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/(?:^_+|_+$)/g, '')
    .substring(0, 50)
}

/**
 * Get common entity type suggestions
 */
export function getEntityTypeSuggestions(): string[] {
  return [
    'WorkOrder',
    'Order',
    'Invoice',
    'Customer',
    'Product',
    'User',
    'Task',
    'Ticket',
    'Deal',
    'Contact',
  ]
}

/**
 * Get common event type suggestions based on entity type
 */
export function getEventTypeSuggestions(entityType?: string): string[] {
  return [
    'beforeCreate',
    'afterCreate',
    'beforeUpdate',
    'afterUpdate',
    'beforeDelete',
    'afterDelete',
    'beforeSave',
    'afterSave',
    'onStatusChange',
    'onAssign',
  ]
}

/**
 * Format date for display
 */
export function formatDate(date: Date | string | null | undefined): string {
  if (!date) return '-'
  const d = typeof date === 'string' ? new Date(date) : date
  if (isNaN(d.getTime())) return '-'
  return d.toLocaleDateString()
}
