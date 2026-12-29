import type { Node } from '@xyflow/react'
import { graphToDefinition } from '../graph-utils'
import { nodeToFormValues, formValuesToNodeUpdates } from '../nodeFormTransforms'
import { edgeToFormValues, formValuesToEdgeUpdates } from '../edgeFormTransforms'
import { convertStepType } from '../step-type-conversion'

function makeNode(type: string, data: Node['data']): Node {
  return { id: 'step_1', type, data: { stepName: 'Review', ...data }, position: { x: 0, y: 0 } }
}

it('persists removed form fields, assignment and escalation instead of restoring old step copies', () => {
  const existing = { formSchema: { fields: [{ name: 'before' }] }, assignmentRule: 'old', escalationRules: [{ after: 'PT1M' }] }
  const node = makeNode('userTask', { userTaskConfig: existing, ...existing })
  const values = nodeToFormValues(node)
  const updates = formValuesToNodeUpdates({ ...values, formFields: [], assignmentRule: '', escalationRules: [] }, node)
  const activities = [{ activityId: 'compensate' }]
  const definition = graphToDefinition([{ ...node, data: { ...node.data, ...updates } }], [], { activities })
  expect(definition.activities).toEqual(activities)
  for (const key of Object.keys(existing)) expect(definition.steps[0].userTaskConfig).not.toHaveProperty(key)
})

it('rejects invalid automatic approval thresholds and preserves activity and signal metadata', () => {
  const node = makeNode('invokeAgent', {
    signalConfig: { timeout: 'PT5M' },
    activities: [{ activityId: 'a', activityType: 'INVOKE_AGENT', async: true, config: { agentId: 'agent', input: {} } }],
  })
  const values = nodeToFormValues(node)
  expect(values.agentConfig?.inputs).toEqual([])
  for (const text of ['', ' ', '-1', '1.001', '0x1', '0.5x', 'NaN']) {
    const agentConfig = { ...values.agentConfig!, resultMode: 'autoApprove' as const, autoApproveThreshold: text }
    expect(() => formValuesToNodeUpdates({ ...values, agentConfig }, node)).toThrow('invalidAutoApproveThreshold')
  }
  expect(formValuesToNodeUpdates(values, node)).toMatchObject({
    activities: [{ activityId: 'a', async: true, config: { input: {} } }],
    signalConfig: { timeout: 'PT5M' },
  })
})

it('keeps an explicit zero route priority', () => {
  const edge = { id: 't', source: 'a', target: 'b', data: { priority: 0 } }
  const values = edgeToFormValues(edge)
  expect(values.priority).toBe('0')
  expect(formValuesToEdgeUpdates(values, edge).priority).toBe(0)
})

it('restores quarantined user task fields on a round trip', () => {
  const node = makeNode('userTask', { userTaskConfig: { instructions: 'Review order' } })
  const away = convertStepType(node, 'automated')
  if (!away.ok) throw new Error(away.code)
  const back = convertStepType({ ...node, type: away.type, data: away.data }, 'userTask')
  expect(back).toMatchObject({ ok: true, data: { userTaskConfig: { instructions: 'Review order' } } })
})
