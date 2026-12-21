/** @jest-environment node */
import fs from 'node:fs'
import path from 'node:path'
import { attachWorkflowFacts, resolveProcessWorkflowBinding } from '../api/processes/route'
import { generatedWorkflowId } from '../lib/processes/materializeAgentWorkflow'
import { readMigrationsSql } from './helpers/migrations'

const DEFINITION_ID = '0b7f4c1e-8a52-4d0f-9a35-3f1a2b6c7d8e'

jest.mock('../lib/processes/materializeAgentWorkflow', () => {
  const actual = jest.requireActual('../lib/processes/materializeAgentWorkflow')
  return { ...actual, readWorkflowFacts: jest.fn(async () => new Map()) }
})

describe('ProcessDefinition.workflowMode', () => {
  it('points a single-agent definition at the workflow it generates — never a placeholder', () => {
    expect(resolveProcessWorkflowBinding(DEFINITION_ID, { workflowMode: 'single_agent', workflowId: null })).toEqual({
      workflowMode: 'single_agent',
      workflowId: generatedWorkflowId(DEFINITION_ID),
    })
  })

  it('keeps the caller-chosen workflow in workflow mode, even one shaped like a generated id', () => {
    const lookalike = generatedWorkflowId(DEFINITION_ID)
    expect(resolveProcessWorkflowBinding(DEFINITION_ID, { workflowMode: 'workflow', workflowId: lookalike })).toEqual({
      workflowMode: 'workflow',
      workflowId: lookalike,
    })
    expect(resolveProcessWorkflowBinding(DEFINITION_ID, { workflowMode: 'workflow' })).toEqual({
      workflowMode: 'workflow',
      workflowId: null,
    })
  })

  it('lists the stored mode instead of inferring it from the workflow id', async () => {
    const items: Array<Record<string, unknown>> = [
      { id: DEFINITION_ID, workflow_id: generatedWorkflowId(DEFINITION_ID), workflow_mode: 'workflow' },
      { id: 'b2c1e0a4-1d1f-4c2b-9a7e-5e6f7a8b9c0d', workflow_id: 'claims_v1', workflow_mode: 'single_agent' },
    ]
    await attachWorkflowFacts({} as never, {} as never, { tenantId: 't', organizationId: 'o' }, items)
    expect(items.map((item) => item.workflow_mode)).toEqual(['workflow', 'single_agent'])
  })

  it('stops deriving the mode from the workflow id string in the route and the definition page', () => {
    const root = path.resolve(__dirname, '..')
    const route = fs.readFileSync(path.join(root, 'api', 'processes', 'route.ts'), 'utf8')
    const page = fs.readFileSync(path.join(root, 'backend', 'processes', 'definitions', '[id]', 'page.tsx'), 'utf8')
    expect(route).not.toMatch(/workflowId === generatedWorkflowId/)
    expect(route).not.toContain("workflowId: input.workflowMode === 'workflow' ? (input.workflowId as string) : ''")
    expect(page).not.toContain('generatedWorkflowId')
  })

  it('adds a defaulted column and backfills generated bindings to single_agent', () => {
    const sql = readMigrationsSql('up')
    expect(sql).toContain(`add column "workflow_mode" varchar(20) not null default 'workflow'`)
    expect(sql).toContain(`set "workflow_mode" = 'single_agent' where "workflow_id" = 'process_' || replace("id"::text, '-', '')`)
  })
})
