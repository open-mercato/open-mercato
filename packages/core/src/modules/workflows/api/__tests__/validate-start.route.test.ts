/** @jest-environment node */
import { NextRequest } from 'next/server'
import { POST } from '../instances/validate-start/route'

const tenantId = 'tenant'
const organizationId = 'organization'
const em = {}
const validateWorkflowStart = jest.fn()
const container = {
  resolve(name: string) {
    if (name === 'em') return em
    throw new Error(`[internal] Missing registration ${name}`)
  },
}

jest.mock('../../lib/start-validator', () => ({
  validateWorkflowStart: (...args: unknown[]) => validateWorkflowStart(...args),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => container,
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: 'user', tenantId, orgId: organizationId }),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => null,
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScopeFilter', () => ({
  resolveSingleOrganizationIdOrDeny: () => organizationId,
}))

it('validates START pre-conditions with actions disabled', async () => {
  validateWorkflowStart.mockResolvedValue({ canStart: true, errors: [], validatedRules: [] })

  const response = await POST(new NextRequest('https://app.example/api/workflows/instances/validate-start', {
    method: 'POST',
    body: JSON.stringify({ workflowId: 'review', context: { ready: true } }),
  }))

  expect(response.status).toBe(200)
  expect(validateWorkflowStart).toHaveBeenCalledWith(
    em,
    { workflowId: 'review', version: undefined, context: { ready: true }, locale: 'en', tenantId, organizationId },
    { container, skipActions: true },
  )
})
