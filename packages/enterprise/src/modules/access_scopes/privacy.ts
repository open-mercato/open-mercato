import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    access_scope_grants: {
      reason: 'Authorization scope configuration (feature patterns, organization ids, restrictions) keyed by role id, user id or user and role id pair; no personal data fields',
    },
    access_scope_visibility_policies: {
      reason: 'Record visibility rules (read/write presets per record type) per tenant; no personal data fields',
    },
    access_scope_reporting_lines: {
      reason: 'Reporting lines (user id to manager user id, source) per tenant; authorization configuration keyed by user ids with no personal data fields',
    },
    access_scope_reporting_closure: {
      reason: 'Derived reporting closure (ancestor and descendant user ids, depth) rebuilt from reporting lines; no personal data fields',
    },
    access_scope_record_assignments: {
      reason: 'Record assignments (entity id, record id, assignee user or team id, relation) per tenant; authorization data keyed by ids with no personal data fields',
    },
    access_scope_record_shares: {
      reason: 'Record shares (entity id, record id, grantee user, team or role id, access level, sharer id, source) per tenant; authorization data keyed by ids, the optional note is an admin remark about the share and holds no personal data by design',
    },
    access_scope_field_policies: {
      reason: 'Field access policies (entity id, field name, access mode, mask rule, unlocking feature ids) per tenant; authorization configuration with no personal data fields',
    },
    access_scope_dimensions: {
      reason: 'Admin-defined authorization dimensions (code, label, value source, dictionary id) per tenant; no personal data fields',
    },
  },
}

export default privacy
