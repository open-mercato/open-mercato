import { createContainer } from 'awilix'
import {
  getDefaultCoreAccessLogResourceKinds,
  resetDefaultCoreAccessLogResourceKindsForTests,
} from '@open-mercato/shared/lib/db/accessLogCoreKinds'
import { register } from '../di'
import { MCP_AUDIT_RESOURCE_KIND, MCP_TRANSPORT_AUTH_AUDIT_RESOURCE_KIND } from '../lib/mcp-audit'

describe('ai_assistant DI core access log registration', () => {
  afterEach(() => {
    resetDefaultCoreAccessLogResourceKindsForTests()
  })

  it('registers ai_assistant.mcp_tool_call and ai_assistant.mcp_transport_auth as default core access-log resource kinds', () => {
    resetDefaultCoreAccessLogResourceKindsForTests()
    const container = createContainer()

    register(container)

    const kinds = getDefaultCoreAccessLogResourceKinds()
    expect(kinds).toContain(MCP_AUDIT_RESOURCE_KIND)
    expect(kinds).toContain(MCP_TRANSPORT_AUTH_AUDIT_RESOURCE_KIND)
  })
})
