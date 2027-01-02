import { CITE_SOURCES_TOOL_NAME } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/citation-prompt'
import { TASK_PLAN_TOOL_NAME } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/task-plan-labels'
import { aiTools, LOAD_SKILL_TOOL_ID, RUN_SKILL_SCRIPT_TOOL_ID } from '../../../ai-tools'
import { DELEGATE_TOOL_ID } from '../../sdk/defineAgent'
import { webFetchTool, webSearchTool } from '../../webSearch/tools'
import { classifyToolDataFlow, combinesPrivateDataWithWeb } from '../toolDataFlow'

describe('classifyToolDataFlow', () => {
  it('counts every tool it does not know as reading private data', () => {
    for (const toolName of ['customers.list_activities', 'customers__list_activities', 'unknown', '']) {
      expect(classifyToolDataFlow(toolName)).toBe('private_read')
    }
  })

  it('knows the web tools under their registered and their model-facing names', () => {
    for (const toolName of [webSearchTool.name, webFetchTool.name]) {
      expect(classifyToolDataFlow(toolName)).toBe('web_egress')
      expect(classifyToolDataFlow(toolName.replace(/\./g, '__'))).toBe('web_egress')
    }
  })

  it('keeps the list of tools that return no workspace records short and explicit', () => {
    const neutral = [
      CITE_SOURCES_TOOL_NAME,
      TASK_PLAN_TOOL_NAME,
      DELEGATE_TOOL_ID,
      LOAD_SKILL_TOOL_ID,
      RUN_SKILL_SCRIPT_TOOL_ID,
    ]
    for (const toolName of neutral) expect(classifyToolDataFlow(toolName)).toBe('neutral')
    const others = aiTools.map((tool) => tool.name).filter((name) => !neutral.includes(name))
    expect(others.filter((name) => classifyToolDataFlow(name) === 'neutral')).toEqual([])
  })
})

describe('combinesPrivateDataWithWeb', () => {
  it('is true only when one agent holds both kinds of tools', () => {
    expect(combinesPrivateDataWithWeb(['customers.list_people', webFetchTool.name])).toBe(true)
    expect(combinesPrivateDataWithWeb([webSearchTool.name, webFetchTool.name, DELEGATE_TOOL_ID])).toBe(false)
    expect(combinesPrivateDataWithWeb(['customers.list_people'])).toBe(false)
    expect(combinesPrivateDataWithWeb([])).toBe(false)
  })
})
