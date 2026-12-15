import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, jest, test } from '@jest/globals'
import { asValue, createContainer } from 'awilix'
import '@open-mercato/core/modules/sales/events'
import { workflowsConfig as salesWorkflowsConfig } from '@open-mercato/core/modules/sales/workflows'
import { WorkflowInstance } from '../data/entities'
import { workflowDefinitionDataSchema } from '../data/validators'
import { eventsConfig } from '../events'
import { executeEmitEvent } from '../lib/activity-executor'
import { workflowsConfig } from '../workflows'

const examplesDir = join(__dirname, '../examples')
const exampleWorkflows = readdirSync(examplesDir, { withFileTypes: true, recursive: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
  .flatMap((entry) => {
    const document: unknown = JSON.parse(readFileSync(join(entry.parentPath, entry.name), 'utf8'))
    if (!document || typeof document !== 'object' || !('definition' in document)) return []
    return [{ workflowId: entry.name, definition: workflowDefinitionDataSchema.parse(document.definition) }]
  })

describe('shipped workflows EMIT_EVENT config', () => {
  const workflows = [...workflowsConfig.workflows, ...salesWorkflowsConfig.workflows, ...exampleWorkflows]
  const emitEventActivities = workflows.flatMap(({ workflowId, definition }) =>
    [...definition.steps, ...definition.transitions]
      .flatMap((node) => node.activities ?? [])
      .filter((activity) => activity.activityType === 'EMIT_EVENT')
      .map(({ activityId, config }) => ({ workflowId, activityId, config })),
  )

  test('module ships EMIT_EVENT activities to guard', () => {
    expect(emitEventActivities.length).toBeGreaterThan(0)
  })

  test.each(eventsConfig.events.filter((event) => event.id.startsWith('workflows.example.')))(
    '$id is excluded from workflow triggers and outbound webhooks',
    (event) => {
      expect(event.excludeFromTriggers).toBe(true)
    },
  )

  test.each(emitEventActivities.map((entry) => [
    `${entry.workflowId} / ${entry.activityId}`,
    entry,
  ] as const))('%s can emit its declared event', async (_label, { workflowId, config }) => {
    const emitEvent = jest.fn()
    const container = createContainer().register({ eventBus: asValue({ emitEvent }) })
    const workflowInstance = Object.assign(new WorkflowInstance(), {
      id: 'example-instance', workflowId, tenantId: 'tenant', organizationId: 'organization',
    })

    expect(config).not.toHaveProperty('eventType')
    await expect(executeEmitEvent({ eventName: config.eventName }, { workflowInstance, workflowContext: {} }, container))
      .resolves.toMatchObject({ emitted: true, eventName: config.eventName })
    expect(emitEvent).toHaveBeenCalledWith(config.eventName, expect.any(Object), {
      tenantId: 'tenant', organizationId: 'organization',
    })
  })
})
