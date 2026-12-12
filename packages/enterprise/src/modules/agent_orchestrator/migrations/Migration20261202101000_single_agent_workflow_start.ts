import { Migration } from '@mikro-orm/migrations'

export class Migration20261202101000_single_agent_workflow_start extends Migration {
  override up(): void {
    this.addSql(`
      do $migration$
      begin
        if to_regclass('workflow_definitions') is not null then
          update workflow_definitions as workflow
          set definition = jsonb_set(
            jsonb_set(
              jsonb_set(workflow.definition, '{transitions,0,trigger}', '"auto"'::jsonb),
              '{transitions,1,trigger}', '"auto"'::jsonb
            ),
            '{steps,1,activities,0,config,inputFromWorkflowContext}', 'true'::jsonb
          ), updated_at = now()
          where workflow.deleted_at is null
            and workflow.metadata #>> '{generatedBy,module}' = 'agent_orchestrator'
            and exists (
              select 1
              from process_definitions as process
              where process.id::text = workflow.metadata #>> '{generatedBy,ownerId}'
                and process.workflow_id = workflow.workflow_id
                and process.tenant_id = workflow.tenant_id
                and process.organization_id = workflow.organization_id
                and process.deleted_at is null
            )
            and workflow.definition #> '{transitions,0}' @>
              '{"transitionId":"t_start","fromStepId":"start","toStepId":"invoke_agent"}'::jsonb
            and workflow.definition #> '{transitions,1}' @>
              '{"transitionId":"t_done","fromStepId":"invoke_agent","toStepId":"end"}'::jsonb
            and workflow.definition #> '{transitions,2}' is null
            and workflow.definition #> '{transitions,0,trigger}' is null
            and workflow.definition #> '{transitions,1,trigger}' is null
            and workflow.definition #> '{steps,0}' @> '{"stepId":"start","stepType":"START"}'::jsonb
            and workflow.definition #> '{steps,1}' @> '{"stepId":"invoke_agent","stepType":"AUTOMATED"}'::jsonb
            and workflow.definition #> '{steps,2}' @> '{"stepId":"end","stepType":"END"}'::jsonb
            and workflow.definition #> '{steps,3}' is null
            and workflow.definition #> '{steps,1,activities,0}' @>
              '{"activityId":"invoke_agent","activityType":"INVOKE_AGENT","config":{"input":{}}}'::jsonb
            and workflow.definition #> '{steps,1,activities,0,config,input}' = '{}'::jsonb
            and workflow.definition #> '{steps,1,activities,0,config,inputFromWorkflowContext}' is null
            and workflow.definition #> '{steps,1,activities,1}' is null;
        end if;
      end;
      $migration$;
    `)
  }

  override down(): void {
    // Automatic transitions are valid in the previous runtime too.
  }
}
