import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import { getRawOpenApiSpec } from '../api-endpoint-index'
import { loadCodeModeTools } from '../codemode-tools'
import { toolRegistry } from '../tool-registry'

jest.mock('../api-endpoint-index', () => ({
  getRawOpenApiSpec: jest.fn(),
}))

describe('Code Mode common request types', () => {
  it('emits documented examples only for enabled modules, including after a registry change', async () => {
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
      registerModules([{ id: 'customers', apis: [] }])
      await loadCodeModeTools()
      const first = toolRegistry.getTool('execute')?.description
      expect(first).toContain('type CreateCompany')
      expect(first).not.toContain('type CreateProduct')
      expect(first).not.toContain('type CreateQuote')

      toolRegistry.clear()
      registerModules([{ id: 'catalog', apis: [] }, { id: 'sales', apis: [] }])
      await loadCodeModeTools()
      const next = toolRegistry.getTool('execute')?.description
      expect(next).toContain('type CreateProduct')
      expect(next).toContain('type CreateQuote')
      expect(next).not.toContain('type CreateCompany')
    } finally {
      toolRegistry.clear()
      registerModules([])
      jest.mocked(getRawOpenApiSpec).mockReset()
    }
  })
})
