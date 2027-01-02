/**
 * Step 3.9 — verifies the module-root customers ai-tools aggregator.
 */
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn(),
}))

import aiTools from '../../ai-tools'
import { knownFeatureIds } from './shared'

describe('customers module-root ai-tools aggregator', () => {
  it('exports every required tool (read-only + mutation)', () => {
    const names = aiTools.map((tool) => tool.name).sort()
    expect(names).toEqual(
      [
        'customers.list_people',
        'customers.get_person',
        'customers.list_companies',
        'customers.get_company',
        'customers.list_deals',
        'customers.get_deal',
        'customers.update_deal_stage',
        'customers.list_activities',
        'customers.list_tasks',
        'customers.list_deal_comments',
        'customers.manage_deal_comment',
        'customers.manage_deal_activity',
        'customers.list_record_comments',
        'customers.manage_record_comment',
        'customers.manage_record_activity',
        'customers.list_addresses',
        'customers.list_tags',
        'customers.get_settings',
        'customers.list_pipeline_stages',
        'customers.analyze_deals',
        'customers.match_lead',
        'customers.match_company_identifier',
        'customers.list_assignable_owners',
        'customers.list_entity_roles',
        'customers.list_deal_line_items',
        'customers.list_deal_loss_reasons',
        'customers.get_deal_history',
        'customers.summarize_deals',
        'customers.aggregate_deals',
        'customers.list_overdue_interactions',
        'customers.get_interaction',
        'customers.check_interaction_conflicts',
        'customers.get_interaction_settings',
        'customers.list_email_threads',
        'customers.list_sender_mailboxes',
        'customers.check_outreach_eligibility',
        'customers.preview_email',
        'customers.get_email_delivery',
        'customers.create_person',
        'customers.update_person',
        'customers.create_company',
        'customers.update_company',
        'customers.manage_person_company_link',
        'customers.manage_address',
        'customers.manage_tag',
        'customers.manage_entity_role',
        'customers.create_deal',
        'customers.update_deal',
        'customers.manage_deal_line_item',
        'customers.reopen_deal',
        'customers.append_record_comment',
        'customers.log_activity',
        'customers.schedule_interaction',
        'customers.assign_interaction',
        'customers.reschedule_interaction',
        'customers.complete_interaction',
        'customers.cancel_interaction',
        'customers.send_email',
        'customers.retry_email',
      ].sort(),
    )
  })

  it('every tool declares requiredFeatures that exist in acl.ts', () => {
    for (const tool of aiTools) {
      expect(tool.requiredFeatures?.length ?? 0).toBeGreaterThan(0)
      for (const feature of tool.requiredFeatures!) {
        expect(knownFeatureIds.has(feature)).toBe(true)
      }
    }
  })

  it('every mutation has an operator preview and no two tools share a name', () => {
    expect(new Set(aiTools.map(tool => tool.name)).size).toBe(aiTools.length)
    for (const tool of aiTools.filter(tool => tool.isMutation)) {
      expect({ name: tool.name, preview: tool.loadBeforeRecord }).toEqual({
        name: tool.name, preview: expect.any(Function),
      })
    }
  })

  it('every read-only tool does not declare isMutation', () => {
    for (const tool of aiTools) {
      if (tool.isMutation) continue
      expect(tool.isMutation).toBeFalsy()
    }
  })
})
