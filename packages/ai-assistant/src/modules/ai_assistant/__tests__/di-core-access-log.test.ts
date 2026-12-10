import { createContainer } from 'awilix'
import {
  getDefaultCoreAccessLogResourceKinds,
  resetDefaultCoreAccessLogResourceKindsForTests,
} from '@open-mercato/shared/lib/db/accessLogCoreKinds'
import { register } from '../di'
import { MCP_AUDIT_RESOURCE_KIND } from '../lib/mcp-audit'

describe('ai_assistant DI core access log registration', () => {
  afterEach(() => {
    resetDefaultCoreAccessLogResourceKindsForTests()
  })

  it('registers ai_assistant.mcp_tool_call as a default core access-log resource kind', () => {
    resetDefaultCoreAccessLogResourceKindsForTests()
    const container = createContainer()

    register(container)

    expect(getDefaultCoreAccessLogResourceKinds()).toContain(MCP_AUDIT_RESOURCE_KIND)
  })
})
