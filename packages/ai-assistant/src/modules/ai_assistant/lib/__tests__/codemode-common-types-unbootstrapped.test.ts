import { getRawOpenApiSpec } from '../api-endpoint-index'
import { loadCodeModeTools } from '../codemode-tools'
import { toolRegistry } from '../tool-registry'

jest.mock('../api-endpoint-index', () => ({
  getRawOpenApiSpec: jest.fn(),
}))

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  ...jest.requireActual('@open-mercato/shared/security/enabledModulesRegistry'),
  hasEnabledModulesRegistry: () => false,
  isModuleEnabled: () => false,
}))

describe('Code Mode common request types without a module registry', () => {
  it('keeps every documented example when module enablement is unknown', async () => {
    const operation = {
      requestBody: { content: { 'application/json': { schema: { properties: { title: { type: 'string' } } } } } },
    }
    jest.mocked(getRawOpenApiSpec).mockResolvedValue({
      openapi: '3.1.0',
      info: { title: 'Module fixtures', version: '1' },
      paths: {
        '/api/catalog/products': { post: operation },
        '/api/customers/companies': { post: operation },
        '/api/sales/quotes': { post: operation },
      },
    })

    try {
      await loadCodeModeTools()
      const description = toolRegistry.getTool('execute')?.description
      expect(description).toContain('type CreateProduct')
      expect(description).toContain('type CreateCompany')
      expect(description).toContain('type CreateQuote')
    } finally {
      toolRegistry.clear()
      jest.mocked(getRawOpenApiSpec).mockReset()
    }
  })
})
