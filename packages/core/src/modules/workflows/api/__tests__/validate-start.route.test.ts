/** @jest-environment node */
import { NextRequest } from 'next/server'
import { POST } from '../instances/validate-start/route'
import {
  WORKFLOW_VALIDATE_START_BODY_MAX_BYTES,
  WORKFLOW_VALIDATE_START_CONTEXT_MAX_BYTES,
} from '../../data/validators'

const tenantId = 'tenant'
const organizationId = 'organization'
const em = {}
const validateWorkflowStart = jest.fn()
let mockTranslations: Record<string, string> = {}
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
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback: string) => mockTranslations[key] ?? fallback,
  })),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => null,
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScopeFilter', () => ({
  resolveSingleOrganizationIdOrDeny: () => organizationId,
}))

beforeEach(() => {
  jest.clearAllMocks()
  mockTranslations = {}
})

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

it('accepts a context at the 64 KiB serialized UTF-8 limit', async () => {
  validateWorkflowStart.mockResolvedValue({ canStart: true, errors: [], validatedRules: [] })

  const overhead = JSON.stringify({ payload: '' }).length
  const context = { payload: 'a'.repeat(WORKFLOW_VALIDATE_START_CONTEXT_MAX_BYTES - overhead) }
  const response = await POST(new NextRequest('https://app.example/api/workflows/instances/validate-start', {
    method: 'POST',
    body: JSON.stringify({ workflowId: 'review', context }),
  }))

  expect(response.status).toBe(200)
  expect(validateWorkflowStart).toHaveBeenCalledTimes(1)
})

it('rejects a context exceeding 64 KiB with a localized 400 validation error', async () => {
  mockTranslations['workflows.validation.startContextTooLarge'] = 'Kontekst przekracza 64 KiB'
  const context = { payload: 'a'.repeat(WORKFLOW_VALIDATE_START_CONTEXT_MAX_BYTES) }

  const response = await POST(new NextRequest('https://app.example/api/workflows/instances/validate-start', {
    method: 'POST',
    body: JSON.stringify({ workflowId: 'review', context }),
  }))

  expect(response.status).toBe(400)
  const body = await response.json()
  expect(body).toMatchObject({
    error: 'Validation failed',
    details: [
      expect.objectContaining({
        path: ['context'],
        message: 'Kontekst przekracza 64 KiB',
      }),
    ],
  })
  expect(body.details[0]).not.toHaveProperty('params')
  expect(validateWorkflowStart).not.toHaveBeenCalled()
})

it('enforces the 64 KiB context limit on multi-byte UTF-8 payloads', async () => {
  // Each "é" is 2 UTF-8 bytes, so 33,000 characters is ~66,000 bytes (> 65,536)
  const context = { payload: 'é'.repeat(33_000) }

  const response = await POST(new NextRequest('https://app.example/api/workflows/instances/validate-start', {
    method: 'POST',
    body: JSON.stringify({ workflowId: 'review', context }),
  }))

  expect(response.status).toBe(400)
  expect(validateWorkflowStart).not.toHaveBeenCalled()
})

it('rejects oversized raw request bodies with 413 before JSON parsing', async () => {
  mockTranslations['workflows.validation.startBodyTooLarge'] = 'Treść przekracza 128 KiB'
  const oversized = JSON.stringify({
    workflowId: 'review',
    context: { itemCount: '1'.repeat(WORKFLOW_VALIDATE_START_BODY_MAX_BYTES) },
  })

  const response = await POST(new NextRequest('https://app.example/api/workflows/instances/validate-start', {
    method: 'POST',
    body: oversized,
  }))

  expect(response.status).toBe(413)
  const body = await response.json()
  expect(body).toEqual({
    error: 'Treść przekracza 128 KiB',
  })
  expect(validateWorkflowStart).not.toHaveBeenCalled()
})

it('rejects requests declaring a Content-Length above the body limit with 413', async () => {
  const response = await POST(new NextRequest('https://app.example/api/workflows/instances/validate-start', {
    method: 'POST',
    headers: { 'content-length': String(WORKFLOW_VALIDATE_START_BODY_MAX_BYTES + 1) },
    body: JSON.stringify({ workflowId: 'review', context: {} }),
  }))

  expect(response.status).toBe(413)
  expect(validateWorkflowStart).not.toHaveBeenCalled()
})
