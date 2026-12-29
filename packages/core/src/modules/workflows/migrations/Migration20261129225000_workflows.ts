import { Migration } from '@mikro-orm/migrations'
import { declareQueryIndexReindex } from '@open-mercato/shared/lib/query/migration-reindex'

export const queryIndexReindexEntityTypes = declareQueryIndexReindex(['workflows:workflow_definition'])

export class Migration20261129225000_workflows extends Migration {
  override up(): void {
    this.addSql(`
      with demo_events(transition_id, activity_id, old_id, new_id) as (values
        ('start_to_order', 'emit_order_created', 'order.created', 'workflows.example.order_created'),
        ('approval_to_approved', 'emit_order_approved', 'order.approved', 'workflows.example.order_approved'),
        ('invoicing_to_fulfillment', 'emit_fulfillment_ready', 'fulfillment.ready', 'workflows.example.fulfillment_ready'),
        ('fulfillment_to_end', 'emit_pipeline_completed', 'sales.pipeline.completed', 'workflows.example.sales_pipeline_completed')
      ), candidates as materialized (
        select workflow.id, workflow.tenant_id, workflow.organization_id, workflow.definition->'transitions' as transitions
        from workflow_definitions as workflow
        where workflow.workflow_id = 'sales_pipeline_v1'
          and workflow.workflow_name = 'Sales Pipeline - Order to Fulfillment'
          and workflow.version = 1
          and workflow.deleted_at is null
          and workflow.created_by is null
          and workflow.code_workflow_id is null
          and workflow.metadata->'generatedBy' is null
          and workflow.metadata @> '{
            "category": "Sales", "icon": "shopping-cart",
            "tags": ["sales", "orders", "invoicing", "fulfillment"]
          }'::jsonb
          and jsonb_typeof(workflow.definition->'transitions') = 'array'
        order by workflow.id
        for update
      ), rewritten as (
        select workflow.id, workflow.tenant_id, workflow.organization_id, (
          select jsonb_agg(
            case when jsonb_typeof(transition.value->'activities') = 'array' and demo_events.activity_id is not null
              then jsonb_set(transition.value, '{activities}', (
                select coalesce(jsonb_agg(
                  case when activity.value->>'activityId' = demo_events.activity_id
                    and activity.value->>'activityType' = 'EMIT_EVENT'
                    and coalesce(
                      activity.value#>'{config,eventName}', activity.value#>'{config,eventType}'
                    ) = to_jsonb(demo_events.old_id)
                    then jsonb_set(
                      case when activity.value#>'{config,eventName}' is null
                        then activity.value #- '{config,eventType}'
                        else activity.value
                      end,
                      '{config,eventName}', to_jsonb(demo_events.new_id)
                    )
                    else activity.value
                  end order by activity.ordinality
                ), '[]'::jsonb)
                from jsonb_array_elements(transition.value->'activities') with ordinality as activity(value, ordinality)
              ))
              else transition.value
            end order by transition.ordinality
          )
          from jsonb_array_elements(workflow.transitions) with ordinality as transition(value, ordinality)
          left join demo_events on transition.value->>'transitionId' = demo_events.transition_id
        ) as transitions
        from candidates as workflow
      )
      update workflow_definitions as workflow
      set definition = jsonb_set(workflow.definition, '{transitions}', rewritten.transitions),
        updated_at = current_timestamp
      from rewritten
      where workflow.id = rewritten.id
        and workflow.tenant_id = rewritten.tenant_id
        and workflow.organization_id = rewritten.organization_id
        and rewritten.transitions is not null
        and rewritten.transitions is distinct from workflow.definition->'transitions';
    `)
  }

  override down(): void {}
}
