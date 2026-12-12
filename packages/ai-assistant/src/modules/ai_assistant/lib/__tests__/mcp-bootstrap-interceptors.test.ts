import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const checkFixture = `
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { asValue, createContainer } from 'awilix'
import { z } from 'zod'
import { createMcpServer } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/mcp-server'
import { registerMcpTool } from '@open-mercato/ai-assistant/tools'
import { defineApiBackedAiTool } from '@open-mercato/shared/lib/ai/api-backed-tool'
import { bootstrapFromAppRoot } from '@open-mercato/shared/lib/bootstrap/dynamicLoader'
import { runApiInterceptorsBefore } from '@open-mercato/shared/lib/crud/interceptor-runner'
import { resolveApiInterceptorRoutePath } from '@open-mercato/shared/lib/modules/api-route-identity'
import { registerApiRouteManifests } from '@open-mercato/shared/modules/registry'

await bootstrapFromAppRoot(process.argv[1])

const identity = { userId: randomUUID(), tenantId: randomUUID(), organizationId: randomUUID() }
const features = ['fixture.items.view']
const container = createContainer().register({
  rbacService: asValue({ loadAcl: async () => ({ features, isSuperAdmin: false }) }),
})
registerApiRouteManifests([{
  path: '/fixture/items', moduleId: 'fixture', kind: 'route-file', methods: ['GET'],
  load: async () => ({
    openApi: { methods: { GET: {} } },
    metadata: { GET: { requireAuth: true, requireFeatures: features } },
    async GET(request) {
      const routePath = resolveApiInterceptorRoutePath(request)
      assert.equal(routePath, 'fixture/items')
      const url = new URL(request.url)
      const policy = await runApiInterceptorsBefore({
        routePath,
        method: 'GET',
        request: { method: 'GET', url: request.url, headers: {}, query: Object.fromEntries(url.searchParams) },
        context: { ...identity, container, userFeatures: features },
      })
      return policy.ok
        ? Response.json({ item: 'sample' })
        : Response.json(policy.body, { status: policy.statusCode })
    },
  }),
}])
const name = 'fixture_read_item'
registerMcpTool(defineApiBackedAiTool({
  name,
  description: 'Read an in-memory test item',
  inputSchema: z.object({ visibility: z.enum(['public', 'private']) }),
  requiredFeatures: features,
  toOperation: ({ visibility }) => ({ method: 'GET', path: '/fixture/items', query: { visibility } }),
  mapResponse: (response) => response.data,
}), { moduleId: 'fixture' })

const server = await createMcpServer({ config: { name: 'fixture', version: '1.0.0' }, container, context: identity })
const client = new Client({ name: 'fixture-client', version: '1.0.0' })
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
try {
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  const allowed = await client.callTool({ name, arguments: { visibility: 'public' } })
  assert.notEqual(allowed.isError, true, JSON.stringify(allowed.content))
  assert.deepEqual(JSON.parse(allowed.content[0].text), { item: 'sample' })
  const denied = await client.callTool({ name, arguments: { visibility: 'private' } })
  assert.equal(denied.isError, true)
  assert.equal(JSON.parse(denied.content[0].text).error, 'Item denied by fixture policy')
} finally {
  await client.close()
  await server.close()
  await container.dispose()
}
`

it('applies a generated module policy to API-backed MCP tool calls in a fresh Node process', () => {
  const appRoot = mkdtempSync(path.join(tmpdir(), 'om-mcp-policy-'))
  try {
    const generated = path.join(appRoot, '.mercato', 'generated')
    mkdirSync(generated, { recursive: true })
    writeFileSync(path.join(appRoot, 'next.config.ts'), 'export default {}')
    writeFileSync(path.join(appRoot, 'tsconfig.json'), '{"compilerOptions":{"target":"ES2022"}}')
    const manifests = {
      'entities.ids': 'export const E = {}',
      'entities': 'export const entities = []',
      'modules.cli': `export const modules = [{ id: 'fixture', features: [
        { id: 'fixture.items.view', title: 'Read test items', module: 'fixture' },
      ] }]`,
      'di': 'export const diRegistrars = []',
      'bootstrap-registrations': 'export const runBootstrapRegistrations = () => {}',
      'interceptors': `export const interceptorEntries = [{ moduleId: 'fixture', interceptors: [{
        id: 'fixture.item-policy', targetRoute: 'fixture/items', methods: ['GET'],
        before: async (request) => request.query?.visibility === 'public'
          ? { ok: true }
          : { ok: false, statusCode: 403, message: 'Item denied by fixture policy' },
      }] }]`,
    }
    for (const [file, source] of Object.entries(manifests)) {
      writeFileSync(path.join(generated, `${file}.generated.ts`), source)
    }

    execFileSync(process.execPath, ['--input-type=module', '-e', checkFixture, appRoot], {
      timeout: 30_000,
      env: { NODE_ENV: 'test', PATH: process.env.PATH },
      stdio: 'pipe',
    })
  } finally {
    rmSync(appRoot, { recursive: true, force: true })
  }
}, 35_000)
