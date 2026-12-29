/**
 * Widget-injection spot rendered wherever a run shows an INVOKE_AGENT step that
 * waits for an external agent runtime (the run inspector and the instance
 * banner). The module that owns the external runtime renders its live status
 * here (for example a voice call that is ringing or on the line), so this
 * module never imports or subscribes to the agent orchestrator or a provider.
 *
 * A FROZEN contract surface (BACKWARD_COMPATIBILITY.md §6) once a third party
 * mounts a widget on it. Context: {@link WorkflowDeferredAgentSpotContext}.
 */
export const WORKFLOW_DEFERRED_AGENT_INJECTION_SPOT_ID = 'workflows.instance.step:deferred-agent'

export type WorkflowDeferredAgentSpotPlacement = 'banner' | 'inspector'

export type WorkflowDeferredAgentSpotContext = {
  runId: string | null
  state: 'invoking' | 'pending'
  stepId: string | null
  instanceId: string | null
  placement: WorkflowDeferredAgentSpotPlacement
}
