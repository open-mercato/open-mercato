import { Migration } from '@mikro-orm/migrations'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'
import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'

const BACKFILL_MAPS: readonly ModuleEncryptionMap[] = [
  {
    entityId: 'attachments:attachment_document_extraction',
    fields: [
      {
        field: 'normalized_text'
      },
      {
        field: 'failure_reason'
      }
    ]
  },
  {
    entityId: 'attachments:attachment_document_section',
    fields: [
      {
        field: 'heading'
      },
      {
        field: 'heading_path'
      },
      {
        field: 'text'
      }
    ]
  },
  {
    entityId: 'audit_logs:command_recovery_operation',
    fields: [
      {
        field: 'evidence_json'
      },
      {
        field: 'quiescence_proof_id'
      }
    ]
  },
  {
    entityId: 'audit_logs:action_log',
    fields: [
      {
        field: 'command_id'
      },
      {
        field: 'action_label'
      },
      {
        field: 'command_payload'
      },
      {
        field: 'snapshot_before'
      },
      {
        field: 'snapshot_after'
      },
      {
        field: 'changes_json'
      },
      {
        field: 'context_json'
      }
    ]
  },
  {
    entityId: 'audit_logs:access_log',
    fields: [
      {
        field: 'resource_id'
      },
      {
        field: 'fields_json'
      },
      {
        field: 'context_json'
      }
    ]
  },
  {
    entityId: 'auth:user',
    fields: [
      {
        field: 'email',
        hashField: 'email_hash'
      },
      {
        field: 'name'
      }
    ]
  },
  {
    entityId: 'auth:user_consent',
    fields: [
      {
        field: 'ip_address'
      },
      {
        field: 'source'
      }
    ]
  },
  {
    entityId: 'auth:consent_event',
    fields: [
      {
        field: 'ip_address'
      }
    ]
  },
  {
    entityId: 'auth:consent_subject',
    fields: [
      {
        field: 'subject_salt'
      }
    ]
  },
  {
    entityId: 'business_rules:business_rule',
    fields: [
      {
        field: 'success_actions'
      },
      {
        field: 'failure_actions'
      }
    ]
  },
  {
    entityId: 'communication_channels:channel_ingest_dead_letter',
    fields: [
      {
        field: 'raw_body'
      }
    ]
  },
  {
    entityId: 'customer_accounts:customer_user',
    fields: [
      {
        field: 'email',
        hashField: 'email_hash'
      },
      {
        field: 'display_name'
      }
    ]
  },
  {
    entityId: 'customer_accounts:customer_user_session',
    fields: [
      {
        field: 'ip_address'
      },
      {
        field: 'user_agent'
      }
    ]
  },
  {
    entityId: 'customer_accounts:customer_user_invitation',
    fields: [
      {
        field: 'email',
        hashField: 'email_hash'
      },
      {
        field: 'display_name'
      }
    ]
  },
  {
    entityId: 'customers:customer_address',
    fields: [
      {
        field: 'name'
      },
      {
        field: 'company_name'
      },
      {
        field: 'address_line1'
      },
      {
        field: 'address_line2'
      },
      {
        field: 'city'
      },
      {
        field: 'region'
      },
      {
        field: 'postal_code'
      },
      {
        field: 'country'
      },
      {
        field: 'building_number'
      },
      {
        field: 'flat_number'
      }
    ]
  },
  {
    entityId: 'customers:customer_entity',
    fields: [
      {
        field: 'display_name'
      },
      {
        field: 'primary_email',
        hashField: 'primary_email_hash'
      },
      {
        field: 'primary_phone'
      },
      {
        field: 'next_interaction_name'
      },
      {
        field: 'description'
      }
    ]
  },
  {
    entityId: 'customers:customer_deal',
    fields: [
      {
        field: 'title'
      },
      {
        field: 'description'
      }
    ]
  },
  {
    entityId: 'customers:customer_activity',
    fields: [
      {
        field: 'subject'
      },
      {
        field: 'body'
      }
    ]
  },
  {
    entityId: 'customers:customer_interaction',
    fields: [
      {
        field: 'title'
      },
      {
        field: 'body'
      }
    ]
  },
  {
    entityId: 'customers:customer_comment',
    fields: [
      {
        field: 'body'
      }
    ]
  },
  {
    entityId: 'customers:customer_person_profile',
    fields: [
      {
        field: 'first_name'
      },
      {
        field: 'last_name'
      },
      {
        field: 'preferred_name'
      },
      {
        field: 'job_title'
      },
      {
        field: 'department'
      },
      {
        field: 'seniority'
      },
      {
        field: 'timezone'
      },
      {
        field: 'linked_in_url'
      },
      {
        field: 'twitter_url'
      }
    ]
  },
  {
    entityId: 'customers:customer_company_profile',
    fields: [
      {
        field: 'legal_name'
      },
      {
        field: 'brand_name'
      },
      {
        field: 'domain',
        hashField: 'domain_hash'
      },
      {
        field: 'website_url'
      },
      {
        field: 'industry'
      }
    ]
  },
  {
    entityId: 'eudr:eudr_due_diligence_statement',
    fields: [
      {
        field: 'filed_packet'
      }
    ]
  },
  {
    entityId: 'eudr:eudr_evidence_submission',
    fields: [
      {
        field: 'producer_name'
      },
      {
        field: 'notes'
      }
    ]
  },
  {
    entityId: 'eudr:eudr_plot',
    fields: [
      {
        field: 'producer_name'
      }
    ]
  },
  {
    entityId: 'eudr:eudr_risk_assessment',
    fields: [
      {
        field: 'notes'
      }
    ]
  },
  {
    entityId: 'eudr:eudr_mitigation_action',
    fields: [
      {
        field: 'notes'
      }
    ]
  },
  {
    entityId: 'forms:form_invitation',
    fields: [
      {
        field: 'recipient_email'
      },
      {
        field: 'recipient_name'
      }
    ]
  },
  {
    entityId: 'integrations:integration_credentials',
    fields: [
      {
        field: 'credentials'
      }
    ]
  },
  {
    entityId: 'integrations:integration_log',
    fields: [
      {
        field: 'message'
      }
    ]
  },
  {
    entityId: 'messages:message',
    fields: [
      {
        field: 'subject'
      },
      {
        field: 'body'
      },
      {
        field: 'external_email',
        hashField: 'external_email_hash'
      },
      {
        field: 'external_name'
      },
      {
        field: 'action_data'
      },
      {
        field: 'action_result'
      }
    ]
  },
  {
    entityId: 'payment_gateways:gateway_transaction',
    fields: [
      {
        field: 'client_secret'
      },
      {
        field: 'gateway_metadata'
      },
      {
        field: 'webhook_log'
      }
    ]
  },
  {
    entityId: 'sales:sales_order',
    fields: [
      {
        field: 'customer_snapshot'
      },
      {
        field: 'billing_address_snapshot'
      },
      {
        field: 'shipping_address_snapshot'
      },
      {
        field: 'shipping_method_snapshot'
      },
      {
        field: 'delivery_window_snapshot'
      },
      {
        field: 'payment_method_snapshot'
      },
      {
        field: 'totals_snapshot'
      },
      {
        field: 'comments'
      },
      {
        field: 'internal_notes'
      },
      {
        field: 'metadata'
      }
    ]
  },
  {
    entityId: 'sales:sales_quote',
    fields: [
      {
        field: 'customer_snapshot'
      },
      {
        field: 'billing_address_snapshot'
      },
      {
        field: 'shipping_address_snapshot'
      },
      {
        field: 'shipping_method_snapshot'
      },
      {
        field: 'delivery_window_snapshot'
      },
      {
        field: 'payment_method_snapshot'
      },
      {
        field: 'totals_snapshot'
      },
      {
        field: 'comments'
      },
      {
        field: 'metadata'
      }
    ]
  },
  {
    entityId: 'sales:sales_document_address',
    fields: [
      {
        field: 'name'
      },
      {
        field: 'purpose'
      },
      {
        field: 'company_name'
      },
      {
        field: 'address_line1'
      },
      {
        field: 'address_line2'
      },
      {
        field: 'city'
      },
      {
        field: 'region'
      },
      {
        field: 'postal_code'
      },
      {
        field: 'country'
      },
      {
        field: 'building_number'
      },
      {
        field: 'flat_number'
      }
    ]
  },
  {
    entityId: 'sales:sales_note',
    fields: [
      {
        field: 'body'
      }
    ]
  },
  {
    entityId: 'sales:sales_channel',
    fields: [
      {
        field: 'contact_email'
      },
      {
        field: 'contact_phone'
      },
      {
        field: 'address_line1'
      },
      {
        field: 'address_line2'
      },
      {
        field: 'city'
      },
      {
        field: 'region'
      },
      {
        field: 'postal_code'
      },
      {
        field: 'country'
      }
    ]
  },
  {
    entityId: 'staff:staff_leave_request',
    fields: [
      {
        field: 'note'
      },
      {
        field: 'decision_comment'
      },
      {
        field: 'unavailability_reason_value'
      }
    ]
  },
  {
    entityId: 'warranty_claims:warranty_claim',
    fields: [
      {
        field: 'notes'
      },
      {
        field: 'resolution_summary'
      },
      {
        field: 'contact_email'
      }
    ]
  },
  {
    entityId: 'warranty_claims:warranty_claim_line',
    fields: [
      {
        field: 'fault_description'
      },
      {
        field: 'inspection_notes'
      }
    ]
  },
  {
    entityId: 'warranty_claims:warranty_claim_event',
    fields: [
      {
        field: 'body'
      }
    ]
  },
  {
    entityId: 'warranty_claims:warranty_claim_registration',
    fields: [
      {
        field: 'notes'
      }
    ]
  },
  {
    entityId: 'warranty_claims:warranty_vendor_policy',
    fields: [
      {
        field: 'contact_email'
      }
    ]
  },
  {
    entityId: 'workflows:workflow_instance',
    fields: [
      {
        field: 'context'
      },
      {
        field: 'pending_transition'
      }
    ]
  },
  {
    entityId: 'workflows:workflow_event',
    fields: [
      {
        field: 'event_data'
      }
    ]
  },
  {
    entityId: 'workflows:workflow_definition_draft',
    fields: [
      {
        field: 'definition'
      }
    ]
  },
  {
    entityId: 'documents:document_entity_link',
    fields: [
      {
        field: 'label_snapshot'
      }
    ]
  },
  {
    entityId: 'agent_orchestrator:agent_run',
    fields: [
      {
        field: 'input'
      },
      {
        field: 'output'
      }
    ]
  },
  {
    entityId: 'agent_orchestrator:agent_proposal',
    fields: [
      {
        field: 'payload'
      }
    ]
  },
  {
    entityId: 'agent_orchestrator:agent_eval_case',
    fields: [
      {
        field: 'input'
      },
      {
        field: 'expected'
      }
    ]
  },
  {
    entityId: 'agent_orchestrator:agent_eval_case_run',
    fields: [
      {
        field: 'error_message'
      }
    ]
  },
  {
    entityId: 'agent_orchestrator:agent_eval_result',
    fields: [
      {
        field: 'evidence'
      }
    ]
  },
  {
    entityId: 'agent_orchestrator:agent_eval_suite_run',
    fields: [
      {
        field: 'summary'
      }
    ]
  },
  {
    entityId: 'agent_orchestrator:agent_tool_call',
    fields: [
      {
        field: 'request_summary'
      },
      {
        field: 'response_summary'
      }
    ]
  },
  {
    entityId: 'agent_orchestrator:process_definition',
    fields: [
      {
        field: 'input_defaults'
      }
    ]
  },
  {
    entityId: 'agent_orchestrator:process_instance',
    fields: [
      {
        field: 'input'
      },
      {
        field: 'failure_reason'
      },
      {
        field: 'subject_title'
      }
    ]
  },
  {
    entityId: 'agent_orchestrator:agent_run_artifact',
    fields: [
      {
        field: 'caption'
      }
    ]
  },
  {
    entityId: 'data_exit:data_exit_run',
    fields: [
      {
        field: 'subject_request'
      },
      {
        field: 'archive_password'
      },
      {
        field: 'ticket_ref'
      },
      {
        field: 'erasure_report'
      }
    ]
  },
  {
    entityId: 'privacy:privacy_request',
    fields: [
      {
        field: 'candidate_subject'
      },
      {
        field: 'verified_subject'
      },
      {
        field: 'controller_reference'
      },
      {
        field: 'source_ip'
      }
    ]
  },
  {
    entityId: 'privacy:privacy_request_action',
    fields: [
      {
        field: 'target_subject'
      }
    ]
  },
  {
    entityId: 'inbox_ops:inbox_proposal_action',
    fields: [
      {
        field: 'description'
      },
      {
        field: 'payload'
      },
      {
        field: 'execution_error'
      }
    ]
  },
  {
    entityId: 'inbox_ops:inbox_settings',
    fields: [
      {
        field: 'webhook_secret'
      }
    ]
  },
  {
    entityId: 'inbox_ops:inbox_email',
    fields: [
      {
        field: 'subject'
      },
      {
        field: 'raw_text'
      },
      {
        field: 'raw_html'
      },
      {
        field: 'cleaned_text'
      },
      {
        field: 'thread_messages'
      },
      {
        field: 'forwarded_by_address'
      },
      {
        field: 'forwarded_by_name'
      },
      {
        field: 'to_address'
      },
      {
        field: 'reply_to'
      },
      {
        field: 'processing_error'
      }
    ]
  },
  {
    entityId: 'inbox_ops:inbox_proposal',
    fields: [
      {
        field: 'summary'
      },
      {
        field: 'participants'
      },
      {
        field: 'translations'
      }
    ]
  },
  {
    entityId: 'inbox_ops:inbox_discrepancy',
    fields: [
      {
        field: 'description'
      },
      {
        field: 'expected_value'
      },
      {
        field: 'found_value'
      }
    ]
  },
  {
    entityId: 'ledger:journal_entry_line',
    fields: [
      {
        field: 'contractor_snapshot'
      }
    ]
  },
  {
    entityId: 'vector:vector_search',
    fields: [
      {
        field: 'links'
      },
      {
        field: 'payload'
      },
      {
        field: 'result_title'
      },
      {
        field: 'result_subtitle'
      },
      {
        field: 'result_icon'
      },
      {
        field: 'result_badge'
      },
      {
        field: 'result_snapshot'
      },
      {
        field: 'primary_link_href'
      },
      {
        field: 'primary_link_label'
      }
    ]
  },
  {
    entityId: 'webhooks:webhook_entity',
    fields: [
      {
        field: 'secret'
      },
      {
        field: 'previous_secret'
      },
      {
        field: 'url'
      },
      {
        field: 'strategy_config'
      }
    ]
  },
  {
    entityId: 'webhooks:webhook_delivery_entity',
    fields: [
      {
        field: 'target_url'
      },
      {
        field: 'error_message'
      }
    ]
  },
  {
    entityId: 'webhooks:webhook_ingestion_entity',
    fields: [
      {
        field: 'payload'
      },
      {
        field: 'headers'
      }
    ]
  }
]

export class Migration20261231120000_backfill_declared_encryption_maps extends Migration {
  override async up(): Promise<void> {
    for (const map of BACKFILL_MAPS) {
      this.addSql(buildEncryptionMapBackfillSql(map))
    }
  }

  override async down(): Promise<void> {}
}
