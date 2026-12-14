import type { TableRelation } from './scope'

export const EXPLICIT_PARENT_RULES: Readonly<Record<string, TableRelation>> = {
  message_recipients: { fkColumns: ['message_id'], targetTable: 'messages', targetColumns: ['id'] },
  message_objects: { fkColumns: ['message_id'], targetTable: 'messages', targetColumns: ['id'] },
  forms_form_access_audit: { fkColumns: ['submission_id'], targetTable: 'forms_form_submission', targetColumns: ['id'] },
  forms_form_attachment: { fkColumns: ['submission_id'], targetTable: 'forms_form_submission', targetColumns: ['id'] },
  forms_form_submission_actor: { fkColumns: ['submission_id'], targetTable: 'forms_form_submission', targetColumns: ['id'] },
  forms_form_submission_revision: { fkColumns: ['submission_id'], targetTable: 'forms_form_submission', targetColumns: ['id'] },
}

export const GLOBAL_TABLES: Readonly<Record<string, string>> = {
  agent_pricing_discrepancies: 'Instance-wide model price-source discrepancies; per-tenant review decisions live in agent_pricing_discrepancy_reviews.',
  app_initializations: 'Deployment bootstrap ledger with no tenant data.',
  backup_runs: 'Instance-wide backup ledger without tenant ownership.',
  feature_toggles: 'Global feature toggle definitions; per-tenant overrides live in scoped tables.',
  onboarding_existing_account_notices: 'Instance-wide pre-signup notice rate-limit ledger keyed by email hash, with no tenant ownership.',
  tenants: 'The scope root; the tenant id and name are written to the manifest instead.',
}

export const SELF_EXCLUDED_MODULES: ReadonlySet<string> = new Set(['data_exit'])
