import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {
  extractNamedObjectLiteralExport,
  hasNamedExport,
  namedObjectLiteralDeclaresProperty,
  resolveNamedObjectExport,
  workerMetadataHasDynamicConcurrency,
} from '../module-registry'

let tmpDir: string

function writeSource(fileName: string, source: string): string {
  const fullPath = path.join(tmpDir, fileName)
  fs.mkdirSync(path.dirname(fullPath), { recursive: true })
  fs.writeFileSync(fullPath, source)
  return fullPath
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metadata-extraction-'))
})

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('extractNamedObjectLiteralExport', () => {
  it('resolves a direct object literal export', () => {
    const file = writeSource('route.ts', `
      export const metadata = {
        GET: { requireAuth: true, requireFeatures: ['auth.users.view'] },
        POST: { requireAuth: true, requireFeatures: ['auth.users.manage'] },
      }
    `)
    expect(extractNamedObjectLiteralExport(file, 'metadata')).toEqual({
      GET: { requireAuth: true, requireFeatures: ['auth.users.view'] },
      POST: { requireAuth: true, requireFeatures: ['auth.users.manage'] },
    })
  })

  it('resolves an object literal containing a local identifier value', () => {
    const file = writeSource('route.ts', `
      const FEATURE = 'dashboards.admin.assign-widgets'
      export const metadata = {
        GET: { requireAuth: true, requireFeatures: [FEATURE] },
        PUT: { requireAuth: true, requireFeatures: [FEATURE] },
      }
    `)
    expect(extractNamedObjectLiteralExport(file, 'metadata')).toEqual({
      GET: { requireAuth: true, requireFeatures: ['dashboards.admin.assign-widgets'] },
      PUT: { requireAuth: true, requireFeatures: ['dashboards.admin.assign-widgets'] },
    })
  })

  it('resolves an identifier reference export (export const metadata = routeMetadata)', () => {
    const file = writeSource('route.ts', `
      const routeMetadata = {
        GET: { requireAuth: true, requireFeatures: ['auth.roles.list'] },
        POST: { requireAuth: true, requireFeatures: ['auth.roles.manage'] },
      }
      export const metadata = routeMetadata
    `)
    expect(extractNamedObjectLiteralExport(file, 'metadata')).toEqual({
      GET: { requireAuth: true, requireFeatures: ['auth.roles.list'] },
      POST: { requireAuth: true, requireFeatures: ['auth.roles.manage'] },
    })
  })

  it('resolves property access on a factory call (export const metadata = crud.metadata)', () => {
    const file = writeSource('route.ts', `
      const routeMetadata = {
        GET: { requireAuth: true, requireFeatures: ['webhooks.view'] },
        POST: { requireAuth: true, requireFeatures: ['webhooks.manage'] },
      }
      const crud = makeCrudRoute({
        metadata: routeMetadata,
        orm: { entity: Thing, idField: 'id' },
      })
      export const metadata = crud.metadata
    `)
    expect(extractNamedObjectLiteralExport(file, 'metadata')).toEqual({
      GET: { requireAuth: true, requireFeatures: ['webhooks.view'] },
      POST: { requireAuth: true, requireFeatures: ['webhooks.manage'] },
    })
  })

  it('resolves a destructured export (export const { metadata } = makeCrudRoute(...))', () => {
    const file = writeSource('route.ts', `
      export const { metadata, GET, POST } = makeCrudRoute({
        metadata: {
          GET: { requireAuth: true, requireFeatures: ['example.todos.view'] },
          POST: { requireAuth: true, requireFeatures: ['example.todos.manage'] },
        },
        orm: { entity: Todo, idField: 'id' },
      })
    `)
    expect(extractNamedObjectLiteralExport(file, 'metadata')).toEqual({
      GET: { requireAuth: true, requireFeatures: ['example.todos.view'] },
      POST: { requireAuth: true, requireFeatures: ['example.todos.manage'] },
    })
  })

  it('resolves const-destructuring combined with re-export (export { metadata })', () => {
    const file = writeSource('route.ts', `
      const { GET, metadata, openApi } = makeDashboardWidgetRoute({
        metadata: {
          GET: { requireAuth: true, requireFeatures: ['dashboards.view'] },
        },
      })
      export { GET, metadata, openApi }
    `)
    expect(extractNamedObjectLiteralExport(file, 'metadata')).toEqual({
      GET: { requireAuth: true, requireFeatures: ['dashboards.view'] },
    })
  })

  it('unwraps as-expressions and type assertions', () => {
    const file = writeSource('route.ts', `
      const routeMetadata = {
        GET: { requireAuth: true },
      } as const
      export const metadata = routeMetadata as Record<string, unknown>
    `)
    expect(extractNamedObjectLiteralExport(file, 'metadata')).toEqual({
      GET: { requireAuth: true },
    })
  })

  it('handles spread assignments inside nested objects', () => {
    const file = writeSource('route.ts', `
      const base = { requireAuth: true, requireFeatures: ['x.view'] }
      export const metadata = {
        GET: { ...base },
        POST: { ...base, requireFeatures: ['x.manage'] },
      }
    `)
    expect(extractNamedObjectLiteralExport(file, 'metadata')).toEqual({
      GET: { requireAuth: true, requireFeatures: ['x.view'] },
      POST: { requireAuth: true, requireFeatures: ['x.manage'] },
    })
  })

  it('resolves metadata with imported and local defaults', () => {
    writeSource('policy.ts', `
      export const defaults = {
        read: { requireAuth: true, requireFeatures: ['example.records.view'] },
      }
    `)
    const file = writeSource('route.ts', `
      import * as policy from './policy'
      const marker = 'records'
      const fields = { marker, description: null, targetOffset: -3 }
      export const metadata = {
        GET: { ...policy.defaults.read, ...fields },
        POST: {
          ...policy.defaults.read,
          requireFeatures: [...policy.defaults.read.requireFeatures, 'example.records.manage'],
        },
      }
    `)

    expect(extractNamedObjectLiteralExport(file, 'metadata')).toEqual({
      GET: {
        requireAuth: true,
        requireFeatures: ['example.records.view'],
        marker: 'records',
        description: null,
        targetOffset: -3,
      },
      POST: { requireAuth: true, requireFeatures: ['example.records.view', 'example.records.manage'] },
    })
  })

  it('returns null when no metadata export exists', () => {
    const file = writeSource('route.ts', `
      export async function GET() { return new Response('ok') }
    `)
    expect(resolveNamedObjectExport(file, 'metadata')).toBeNull()
  })

  it('returns null when destructured source cannot be resolved (factory without literal arg)', () => {
    const file = writeSource('route.ts', `
      const route = makeStatusDictionaryRoute({ kind: 'order-status' })
      export const metadata = route.metadata
    `)
    expect(resolveNamedObjectExport(file, 'metadata')).toBeNull()
  })

  it('avoids infinite recursion on self-referencing identifiers', () => {
    const file = writeSource('route.ts', `
      const metadata = metadata
      export { metadata }
    `)
    // Should not hang; either returns null or a degenerate value.
    expect(resolveNamedObjectExport(file, 'metadata')).toBeNull()
  })
})

describe('hasNamedExport', () => {
  it('detects a direct export const', () => {
    const file = writeSource('route.ts', `
      export const metadata = { GET: { requireAuth: true } }
    `)
    expect(hasNamedExport(file, 'metadata')).toBe(true)
  })

  it('detects a destructured export const', () => {
    const file = writeSource('route.ts', `
      export const { metadata, GET } = makeCrudRoute({ metadata: {} })
    `)
    expect(hasNamedExport(file, 'metadata')).toBe(true)
  })

  it('detects a named re-export clause', () => {
    const file = writeSource('route.ts', `
      const { metadata } = makeDashboardWidgetRoute({})
      export { metadata }
    `)
    expect(hasNamedExport(file, 'metadata')).toBe(true)
  })

  it('detects a renamed re-export (export { GET as metadata })', () => {
    const file = writeSource('route.ts', `
      const foo = {}
      export { foo as metadata }
    `)
    expect(hasNamedExport(file, 'metadata')).toBe(true)
  })

  it('detects a cross-module re-export (export { metadata } from "..")', () => {
    const file = writeSource('route.ts', `
      export { metadata, GET } from '../other/route'
    `)
    expect(hasNamedExport(file, 'metadata')).toBe(true)
  })

  it('returns false when metadata is not exported', () => {
    const file = writeSource('route.ts', `
      export async function GET() {}
    `)
    expect(hasNamedExport(file, 'metadata')).toBe(false)
  })

  it('returns false for non-exported local const with matching name', () => {
    const file = writeSource('route.ts', `
      const metadata = { GET: { requireAuth: true } }
      export async function GET() {}
    `)
    expect(hasNamedExport(file, 'metadata')).toBe(false)
  })
})

describe('namedObjectLiteralDeclaresProperty', () => {
  // A worker declaring `onJobAbandoned: someImportedFn` is the case that broke: the value resolvers
  // cannot evaluate an imported identifier, so "is it declared" has to be answered from the syntax.
  // Getting this wrong is silent — the generator simply never emits the hook.
  it('sees a property whose value is an unresolvable identifier', () => {
    const file = writeSource('worker.ts', `
      import { failAbandonedRun } from '../lib/abandoned-run'
      export const metadata = {
        queue: 'data-sync-import',
        concurrency: 5,
        onJobAbandoned: failAbandonedRun,
      }
    `)
    expect(namedObjectLiteralDeclaresProperty(file, 'metadata', 'onJobAbandoned')).toBe(true)
    expect(extractNamedObjectLiteralExport(file, 'metadata')?.onJobAbandoned).toBeUndefined()
  })

  it('sees a property declared as an inline function', () => {
    const file = writeSource('worker.ts', `
      export const metadata = {
        queue: 'q',
        onJobAbandoned: async () => {},
      }
    `)
    expect(namedObjectLiteralDeclaresProperty(file, 'metadata', 'onJobAbandoned')).toBe(true)
  })

  it('reports absence for a worker that declares no hook', () => {
    const file = writeSource('worker.ts', `
      export const metadata = { queue: 'q', concurrency: 1 }
    `)
    expect(namedObjectLiteralDeclaresProperty(file, 'metadata', 'onJobAbandoned')).toBe(false)
  })

  it('reports absence for a metadata export that is not an object literal', () => {
    const file = writeSource('worker.ts', `
      const base = buildMetadata()
      export const metadata = base
    `)
    expect(namedObjectLiteralDeclaresProperty(file, 'metadata', 'onJobAbandoned')).toBe(false)
  })
})

describe('workerMetadataHasDynamicConcurrency', () => {
  it('returns true for conditional env expressions with local constants', () => {
    const file = writeSource('invoke-agent.worker.ts', `
      const DEFAULT_CONCURRENCY = 5
      const envConcurrency = process.env.WORKERS_WORKFLOW_INVOKE_AGENT_CONCURRENCY
      export const metadata = {
        queue: 'workflow-invoke-agent',
        id: 'workflows:workflow-invoke-agent',
        concurrency: envConcurrency ? parseInt(envConcurrency, 10) : DEFAULT_CONCURRENCY,
      }
    `)
    expect(workerMetadataHasDynamicConcurrency(file)).toBe(true)
  })

  it('returns true for inline process.env expressions without evaluating them at generate time', () => {
    const file = writeSource('inline-env.worker.ts', `
      export const metadata = {
        queue: 'inline-env',
        concurrency: process.env.INLINE_CONCURRENCY ? parseInt(process.env.INLINE_CONCURRENCY, 10) : 5,
      }
    `)
    expect(workerMetadataHasDynamicConcurrency(file)).toBe(true)
  })

  it('returns true for function call concurrency resolvers', () => {
    const file = writeSource('ocr.ts', `
      import { resolveAttachmentOcrWorkerConcurrency } from '../lib/ocr'
      export const metadata = {
        queue: 'attachment-ocr',
        concurrency: resolveAttachmentOcrWorkerConcurrency(),
      }
    `)
    expect(workerMetadataHasDynamicConcurrency(file)).toBe(true)
  })

  it('returns true for compiled standalone .js modules with env-driven concurrency', () => {
    const file = writeSource('workflow-invoke-agent.worker.js', `
      const DEFAULT_CONCURRENCY = 5;
      const envConcurrency = process.env.WORKERS_WORKFLOW_INVOKE_AGENT_CONCURRENCY;
      export const metadata = {
        queue: 'workflow-invoke-agent',
        id: 'workflows:workflow-invoke-agent',
        concurrency: envConcurrency ? parseInt(envConcurrency, 10) : DEFAULT_CONCURRENCY,
      };
    `)
    expect(workerMetadataHasDynamicConcurrency(file)).toBe(true)
  })

  it('returns true for shorthand dynamic concurrency properties', () => {
    const file = writeSource('shorthand.worker.ts', `
      const concurrency = process.env.DEMO_CONCURRENCY ? 4 : 2
      export const metadata = { queue: 'demo', concurrency }
    `)
    expect(workerMetadataHasDynamicConcurrency(file)).toBe(true)
  })

  it('honors the last property or spread that can set concurrency', () => {
    const override = writeSource('override.worker.ts', `
      const defaults = { concurrency: 2 }
      export const metadata = { queue: 'demo', ...defaults, concurrency: Number(process.env.LIMIT) }
    `)
    const spread = writeSource('spread.worker.ts', `
      export const metadata = { queue: 'demo', concurrency: 2, ...runtimeOptions() }
    `)
    const fixed = writeSource('fixed.worker.ts', `
      export const metadata = { queue: 'demo', ...runtimeOptions(), concurrency: 2 }
    `)
    expect(workerMetadataHasDynamicConcurrency(override)).toBe(true)
    expect(workerMetadataHasDynamicConcurrency(spread)).toBe(true)
    expect(workerMetadataHasDynamicConcurrency(fixed)).toBe(false)
  })

  it('returns false for literal numeric concurrency and static local constants', () => {
    const literalFile = writeSource('literal.worker.ts', `
      export const metadata = { queue: 'literal', concurrency: 5 }
    `)
    const constFile = writeSource('const.worker.ts', `
      const FIXED_CONCURRENCY = 3
      export const metadata = { queue: 'const', concurrency: FIXED_CONCURRENCY }
    `)
    expect(workerMetadataHasDynamicConcurrency(literalFile)).toBe(false)
    expect(workerMetadataHasDynamicConcurrency(constFile)).toBe(false)
  })

  it('returns false when concurrency is omitted', () => {
    const file = writeSource('omitted.worker.ts', `
      export const metadata = { queue: 'omitted' }
    `)
    expect(workerMetadataHasDynamicConcurrency(file)).toBe(false)
  })

  it('distinguishes literal vs dynamic concurrency in CommonJS modules', () => {
    const staticCjs = writeSource('static.cjs.js', `
      exports.metadata = { queue: 'static', concurrency: 4 };
    `)
    const dynamicCjs = writeSource('dynamic.cjs.js', `
      exports.metadata = { queue: 'dynamic', concurrency: resolveConcurrency() };
    `)
    expect(workerMetadataHasDynamicConcurrency(staticCjs)).toBe(false)
    expect(workerMetadataHasDynamicConcurrency(dynamicCjs)).toBe(true)
  })
})
