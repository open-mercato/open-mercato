"use client"

import * as React from 'react'
import { z } from 'zod'
import type { CrudField, CrudFormGroup, CrudCustomFieldRenderProps } from '@open-mercato/ui/backend/CrudForm'
import {
  refineEffectiveDateRange,
  ruleTypeSchema,
  type RuleType,
} from '../data/validators'
import {
  getEntityTypeSuggestions,
  getEventTypeSuggestions,
  generateRuleId,
} from './utils/formHelpers'

/**
 * Form Values Type
 * Represents the structure of form data for creating/editing business rules
 */
export type BusinessRuleFormValues = {
  ruleId: string
  ruleName: string
  description?: string | null
  ruleType: RuleType
  ruleCategory?: string | null
  entityType: string
  eventType?: string | null
  conditionExpression: any
  successActions?: any[] | null
  failureActions?: any[] | null
  enabled: boolean
  priority: number
  version: number
  effectiveFrom?: string | null
  effectiveTo?: string | null
}

/**
 * Localized Form Validation Schema Factory
 * Produces a client-side Zod schema with translated validation messages.
 */
export function createBusinessRuleFormSchema(t: (key: string, fallback?: string) => string) {
  return z
    .object({
      ruleId: z
        .string()
        .min(1, t('business_rules.rules.form.validation.ruleIdRequired', 'Enter a rule ID.'))
        .max(50, t('business_rules.rules.form.validation.ruleIdMaxLength', 'Rule ID must be at most 50 characters long.')),
      ruleName: z
        .string()
        .min(1, t('business_rules.rules.form.validation.ruleNameRequired', 'Enter a rule name.'))
        .max(200, t('business_rules.rules.form.validation.ruleNameMaxLength', 'Rule name must be at most 200 characters long.')),
      description: z
        .string()
        .max(5000, t('business_rules.rules.form.validation.descriptionMaxLength', 'Description must be at most 5000 characters long.'))
        .optional()
        .nullable(),
      ruleType: ruleTypeSchema,
      ruleCategory: z
        .string()
        .max(50, t('business_rules.rules.form.validation.ruleCategoryMaxLength', 'Category must be at most 50 characters long.'))
        .optional()
        .nullable(),
      entityType: z
        .string()
        .min(1, t('business_rules.rules.form.validation.entityTypeRequired', 'Select an entity type.'))
        .max(50, t('business_rules.rules.form.validation.entityTypeMaxLength', 'Entity type must be at most 50 characters long.')),
      eventType: z
        .string()
        .max(50, t('business_rules.rules.form.validation.eventTypeMaxLength', 'Event type must be at most 50 characters long.'))
        .optional()
        .nullable(),
      conditionExpression: z.any(), // Validated by custom validator
      successActions: z.array(z.any()).optional().nullable(),
      failureActions: z.array(z.any()).optional().nullable(),
      enabled: z.boolean(),
      priority: z.number().int().min(0).max(9999),
      version: z.number().int().min(1),
      effectiveFrom: z.string().optional().nullable(),
      effectiveTo: z.string().optional().nullable(),
    })
    .superRefine((data, ctx) =>
      refineEffectiveDateRange(
        data,
        ctx,
        t('business_rules.rules.form.errors.effectiveToBeforeFrom', 'Effective To must be later than Effective From'),
      ),
    )
}

/**
 * Form Validation Schema (static fallback retained for backward compatibility)
 * Prefer `createBusinessRuleFormSchema(t)` in React components.
 */
export const businessRuleFormSchema = createBusinessRuleFormSchema(
  (key, fallback) => fallback ?? key,
)

export const createRuleSetFormSchema = (t: (key: string, fallback?: string) => string) =>
  z.object({
    setId: z.string().min(1, t('business_rules.sets.form.validation.setIdRequired')).max(50),
    setName: z.string().min(1, t('business_rules.sets.form.validation.setNameRequired')).max(200),
    description: z.string().max(5000, t('business_rules.rules.form.validation.descriptionMaxLength', 'Description must be at most 5000 characters long.')).optional().nullable(),
    enabled: z.boolean().optional(),
  })

export type RuleSetFormValues = z.infer<ReturnType<typeof createRuleSetFormSchema>>

/**
 * Get Rule Type Options
 */
export function getRuleTypeOptions(t: (key: string) => string) {
  return [
    { label: t('business_rules.types.guard'), value: 'GUARD' },
    { label: t('business_rules.types.validation'), value: 'VALIDATION' },
    { label: t('business_rules.types.calculation'), value: 'CALCULATION' },
    { label: t('business_rules.types.action'), value: 'ACTION' },
    { label: t('business_rules.types.assignment'), value: 'ASSIGNMENT' },
  ]
}

/**
 * Create Field Definitions
 * Returns field configurations for the CrudForm
 */
export function createFieldDefinitions(t: (key: string) => string): CrudField[] {
  return [
    {
      id: 'ruleId',
      label: t('business_rules.rules.form.ruleId'),
      type: 'text',
      required: true,
      placeholder: t('business_rules.rules.form.placeholders.ruleId'),
      description: t('business_rules.rules.form.descriptions.ruleId'),
    },
    {
      id: 'ruleName',
      label: t('business_rules.rules.form.ruleName'),
      type: 'text',
      required: true,
      placeholder: t('business_rules.rules.form.placeholders.ruleName'),
    },
    {
      id: 'description',
      label: t('business_rules.rules.form.description'),
      type: 'textarea',
      placeholder: t('business_rules.rules.form.placeholders.description'),
    },
    {
      id: 'ruleType',
      label: t('business_rules.rules.form.ruleType'),
      type: 'select',
      required: true,
      options: getRuleTypeOptions(t),
    },
    {
      id: 'ruleCategory',
      label: t('business_rules.rules.form.ruleCategory'),
      type: 'text',
      placeholder: t('business_rules.rules.form.placeholders.ruleCategory'),
    },
    {
      id: 'entityType',
      label: t('business_rules.rules.form.entityType'),
      type: 'combobox',
      required: true,
      placeholder: t('business_rules.rules.form.placeholders.entityType'),
      suggestions: getEntityTypeSuggestions(),
      description: t('business_rules.rules.form.descriptions.entityType'),
      allowCustomValues: true,
    },
    {
      id: 'eventType',
      label: t('business_rules.rules.form.eventType'),
      type: 'combobox',
      placeholder: t('business_rules.rules.form.placeholders.eventType'),
      suggestions: getEventTypeSuggestions(),
      description: t('business_rules.rules.form.descriptions.eventType'),
      allowCustomValues: true,
    },
    {
      id: 'priority',
      label: t('business_rules.rules.form.priority'),
      type: 'number',
      required: true,
      placeholder: '100',
      description: t('business_rules.rules.form.descriptions.priority'),
    },
    {
      id: 'enabled',
      label: t('business_rules.rules.form.enabled'),
      type: 'checkbox',
      description: t('business_rules.rules.form.descriptions.enabled'),
    },
    {
      id: 'version',
      label: t('business_rules.rules.form.version'),
      type: 'number',
      required: true,
    },
    {
      id: 'effectiveFrom',
      label: t('business_rules.rules.form.effectiveFrom'),
      type: 'date',
      description: t('business_rules.rules.form.descriptions.effectiveFrom'),
    },
    {
      id: 'effectiveTo',
      label: t('business_rules.rules.form.effectiveTo'),
      type: 'date',
      description: t('business_rules.rules.form.descriptions.effectiveTo'),
    },
  ]
}

/**
 * Create Form Groups
 * Returns grouped layout configuration for the CrudForm
 */
export function createFormGroups(
  t: (key: string) => string,
  ConditionBuilderComponent: React.ComponentType<any>,
  ActionBuilderComponent: React.ComponentType<any>
): CrudFormGroup[] {
  // Wrapper to adapt CrudForm props to ConditionBuilder props
  const ConditionBuilderWrapper = (props: { value: any; setValue: (v: any) => void; error?: string }) => {
    return <ConditionBuilderComponent value={props.value} onChangeAction={props.setValue} error={props.error} showJsonPreview />
  }

  // Wrapper to adapt CrudForm props to ActionBuilder props
  const ActionBuilderWrapper = (props: { value: any; setValue: (v: any) => void; error?: string }) => {
    return <ActionBuilderComponent value={props.value} onChange={props.setValue} error={props.error} showJsonPreview />
  }
  return [
    {
      id: 'basic',
      title: t('business_rules.rules.form.basic.title'),
      column: 1,
      fields: [
        'ruleId',
        'ruleName',
        'description',
        'ruleType',
        'ruleCategory',
        'entityType',
        'eventType',
      ],
    },
    {
      id: 'conditions',
      title: t('business_rules.rules.form.conditions.title'),
      column: 1,
      fields: [
        {
          id: 'conditionExpression',
          label: '',
          type: 'custom',
          component: ConditionBuilderWrapper,
          description: t('business_rules.rules.form.conditions.description'),
        },
      ],
    },
    {
      id: 'successActions',
      title: t('business_rules.rules.form.actions.title') + ' - ' + t('business_rules.rules.form.actions.success'),
      column: 1,
      fields: [
        {
          id: 'successActions',
          label: '',
          type: 'custom',
          component: ActionBuilderWrapper,
        },
      ],
    },
    {
      id: 'failureActions',
      title: t('business_rules.rules.form.actions.title') + ' - ' + t('business_rules.rules.form.actions.failure'),
      column: 1,
      fields: [
        {
          id: 'failureActions',
          label: '',
          type: 'custom',
          component: ActionBuilderWrapper,
        },
      ],
    },
    {
      id: 'metadata',
      title: t('business_rules.rules.form.metadata.title'),
      column: 2,
      fields: ['priority', 'enabled', 'version', 'effectiveFrom', 'effectiveTo'],
    },
  ]
}

/**
 * Default Form Values
 * Initial values for creating a new rule
 */
export const defaultFormValues: Partial<BusinessRuleFormValues> = {
  enabled: true,
  priority: 100,
  version: 1,
  conditionExpression: null,
  successActions: null,
  failureActions: null,
}
