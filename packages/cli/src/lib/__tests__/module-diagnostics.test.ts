import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import { analyzeModuleCoupling } from '../module-coupling/analyze'
import { runModuleDiagnostics } from '../module-diagnostics'
import { buildModuleIndex, inactiveModuleDependencies, missingModuleRequirements, resolveIndexedModule, type IndexedModule } from '../module-index'
import { createResolver } from '../resolver'

let root: string

function fixture(file: string, contents: string): void {
  const target = path.join(root, file)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, contents)
}

function moduleSource(module: string, suffix: string, contents: string): void {
  fixture(`src/modules/${module}/${suffix}`, contents)
}

function register(...ids: string[]): void {
  fixture('src/modules.ts', `export const enabledModules = [${ids.map((id) => `{ id: '${id}', from: '@app' }`).join(', ')}]`)
}

function descriptor(id: string, other = ''): void {
  moduleSource(id, 'index.ts', `export const metadata = { name: '${id}'${other ? `, ${other}` : ''} }`)
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'module-diagnostics-'))
  fixture('package.json', '{"name":"fixture","version":"1.0.0"}')
})

afterEach(() => {
  jest.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

it('indexes local and packaged module declarations and reports transitive inactive hard dependencies', () => {
  register('first')
  descriptor('first', "requires: ['second'], optionalRequires: ['addon']")
  descriptor('second', "requires: ['third']")
  descriptor('third', "requires: ['first']")
  fixture('node_modules/@open-mercato/core/package.json', '{"name":"@open-mercato/core","version":"2.0.0"}')
  fixture('node_modules/@open-mercato/core/dist/modules/addon/index.js',
    "exports.metadata = { name: 'addon', requires: ['third'], optionalRequires: ['first'] }")

  const index = buildModuleIndex(createResolver(root))
  expect(index.find((module) => module.id === 'addon')).toMatchObject({
    packageName: '@open-mercato/core', version: '2.0.0', enabled: false, requires: ['third'], optionalRequires: ['first'],
  })
  const first = index.find((module) => module.id === 'first')!
  expect(missingModuleRequirements(first, index)).toEqual([
    { requirement: 'second', path: ['first', 'second'] },
    { requirement: 'third', path: ['first', 'second', 'third'] },
  ])
  expect(inactiveModuleDependencies(index)).toEqual([{ source: first, target: 'addon' }])
})

it('checks import, route and DI ownership, optional guards, and integration declarations from source', () => {
  register('core_user', 'provider')
  descriptor('core_user', "optionalRequires: ['provider']")
  descriptor('provider')
  descriptor('unrelated', "requires: ['core_user']")
  moduleSource('core_user', 'i18n/en.json', '{"core_user.optionalRequires.provider":"Provider sync"}')
  moduleSource('provider', 'api/read/route.ts', "export const metadata = { path: '/custom/endpoint' }; export const GET = () => null")
  moduleSource('provider', 'di.ts',
    'export const register = (container) => container.register({ providerService: asFunction(createService) })')
  moduleSource('core_user', 'service.ts', [
    "import type { PrivateShape } from '../unrelated/contract'",
    "export async function list() { return fetch('/api/custom/endpoint') }",
    "export async function useOther() { return import('../unrelated/runtime') }",
  ].join('\n'))
  moduleSource('core_user', 'guarded.ts',
    "export function guarded(container) { try { return container.resolve('providerService') } catch { return null } }")
  moduleSource('core_user', '__integration__/TC-TEST-001.spec.ts', "test('provider', () => fetch('/api/custom/endpoint'))")
  moduleSource('core_user', '__integration__/TC-TEST-002.spec.ts',
    "export const meta = { dependsOnModules: ['provider'] }; test('provider', () => fetch('/api/custom/endpoint'))")

  moduleSource('core_user', '__integration__/nested/meta.ts',
    "export const meta = { requiredModules: ['provider'] }")
  moduleSource('core_user', '__integration__/nested/TC-TEST-003.spec.ts',
    "test('provider', () => fetch('/api/custom/endpoint'))")
  moduleSource('core_user', '__integration__/TC-TEST-004.meta.ts',
    "export const meta = { requiresModules: ['provider'] }")
  moduleSource('core_user', '__integration__/TC-TEST-004.spec.ts',
    "test('provider', () => fetch('/api/custom/endpoint'))")
  moduleSource('core_user', '__integration__/helpers/provider.ts',
    "export const read = () => fetch('/api/custom/endpoint')")
  moduleSource('core_user', '__integration__/TC-TEST-005.spec.ts',
    "export const meta = { optionalModules: ['provider'] }; test('provider', () => fetch('/api/custom/endpoint'))")

  const facts = analyzeModuleCoupling(buildModuleIndex(createResolver(root)))
  expect(facts.findings.map(({ rule, target, kind }) => ({ rule, target, kind }))).toEqual([
    { rule: 'R4', target: 'provider', kind: 'api-path' },
    { rule: 'R2', target: 'provider', kind: 'api-path' },
    { rule: 'R1', target: 'unrelated', kind: 'import' },
    { rule: 'R5', target: 'unrelated', kind: 'import' },
  ])
})

it('recognizes only the matching server-gated API prop and keeps absence probes optional', () => {
  register('directory', 'attachments', 'reader')
  descriptor('reader')
  descriptor('directory')
  descriptor('attachments')
  moduleSource('attachments', 'api/route.ts', 'export const GET = () => null')
  const registry = "import { isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'"
  const gated = "<Editor uploadUrl={isModuleEnabled('attachments') ? '/api/attachments' : null} />"
  moduleSource('reader', 'editor.tsx', `${registry}\nconst editor = ${gated}`)
  moduleSource('directory', 'page.tsx', [
    registry,
    `const guarded = ${gated}`,
    "const unguarded = <Editor uploadUrl='/api/attachments' />",
    "const wrongPeer = <Editor uploadUrl={isModuleEnabled('other') ? '/api/attachments' : null} />",
    "const inverted = <Editor uploadUrl={isModuleEnabled('attachments') ? null : '/api/attachments'} />",
  ].join('\n'))
  moduleSource('directory', 'client.tsx', `'use client'\n${registry}\nconst client = ${gated}`)
  const probe = "const response = await apiRequest(request, 'GET', '/api/attachments'); expect(response.status()).toBe(404)"
  moduleSource('directory', '__integration__/absence.spec.ts', `export const integrationMeta = { optionalModules: ['attachments'] }\n${probe}`)
  moduleSource('directory', '__integration__/undeclared.spec.ts', probe)

  const report = analyzeModuleCoupling(buildModuleIndex(createResolver(root)))
  expect(report.findings.map(({ rule, file, line }) => [rule, path.basename(file), line])).toEqual([
    ['R4', 'undeclared.spec.ts', 1],
    ['R1', 'client.tsx', 3],
    ['R1', 'page.tsx', 3],
    ['R1', 'page.tsx', 4],
    ['R1', 'page.tsx', 5],
    ['R1', 'editor.tsx', 2],
  ])
})

it('exempts kernel references from declaration rules but detects reverse edges from non-kernel modules', () => {
  register('auth', 'directory', 'plugin')
  descriptor('auth', "requires: ['directory', 'plugin']")
  descriptor('directory')
  descriptor('plugin')
  moduleSource('directory', 'runtime.ts', "export const internal = () => import('../auth/index')")
  moduleSource('plugin', 'runtime.ts', "export const internal = () => import('../auth/index')")
  moduleSource('plugin', '__integration__/TC-TEST-003.spec.ts', "test('kernel', () => import('../auth/index'))")

  const facts = analyzeModuleCoupling(buildModuleIndex(createResolver(root)))
  expect(facts.findings.map(({ rule, module, target }) => ({ rule, module, target }))).toEqual([
    { rule: 'R5', module: 'plugin', target: 'auth' },
  ])
})

it('prints all six doctor groups, supports JSON, and only blocks optional drift in strict mode', () => {
  register('auth', 'directory', 'reader')
  descriptor('auth')
  descriptor('directory')
  descriptor('reader', "requires: ['missing'], optionalRequires: ['addon']")
  descriptor('addon')
  descriptor('peer')
  moduleSource('reader', 'i18n/en.json', '{"reader.optionalRequires.addon":"Optional export"}')
  moduleSource('reader', 'references.ts',
    "export async function peers() { await import('../peer/index'); await fetch('/api/not-found') }")
  moduleSource('reader', 'extension-points.ts',
    "export const extensionPoints = defineModuleExtensionPoints({ moduleId: 'reader', hosts: { index: injectionExtensionHost({ family: 'generic', spotId: 'reader:host', supported: ['render-widget'], source: 'references.ts', minContributions: 1 }) } })")
  const output = jest.spyOn(console, 'log').mockImplementation(() => {})
  const resolver = createResolver(root)
  expect(runModuleDiagnostics('doctor', ['--json'], resolver)).toBe(1)
  const doctor = JSON.parse(output.mock.calls.at(-1)?.[0] ?? '{}')
  expect(doctor).toMatchObject({ version: 1, enabled: ['auth', 'directory', 'reader'] })
  expect(doctor.findings.map((finding: { group: string }) => finding.group)).toEqual([
    'missing-kernel', 'missing-hard', 'inactive-optional', 'undeclared-or-upstream', 'missing-contributions', 'dangling',
  ])
  expect(doctor.findings[2].message).toContain('Optional export')

  expect(runModuleDiagnostics('list', ['--all', '--json'], resolver)).toBe(0)
  const modules = JSON.parse(output.mock.calls.at(-1)?.[0] ?? '{}')
  expect(modules.modules).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'addon', enabled: false }),
    expect.objectContaining({ id: 'reader', requires: ['missing'], optionalRequires: ['addon'] }),
  ]))

  register('auth', 'directory', 'api_keys', 'reader')
  descriptor('api_keys')
  descriptor('reader', "optionalRequires: ['addon']")
  expect(runModuleDiagnostics('doctor', [], resolver)).toBe(0)
  expect(runModuleDiagnostics('doctor', ['--strict'], resolver)).toBe(1)
})

it('recognizes an InboxOps action contribution without accepting other module imports', () => {
  register('reader', 'inbox_ops')
  descriptor('reader')
  descriptor('inbox_ops')
  moduleSource('reader', 'inbox-actions.ts', "import { helper } from '../inbox_ops/helpers'; export default [helper]")
  moduleSource('reader', 'runtime.ts', "import '../inbox_ops/helpers'")
  moduleSource('inbox_ops', 'helpers.ts', 'export const helper = {}')

  const report = analyzeModuleCoupling(buildModuleIndex(createResolver(root)))
  expect(report.findings).toEqual([expect.objectContaining({
    rule: 'R1', module: 'reader', target: 'inbox_ops', file: expect.stringContaining('runtime.ts'),
  })])
})

it('keeps a package-qualified requirement bound to its intended provider', () => {
  const base = { id: 'provider', version: '1.0.0', roots: [], requires: [], optionalRequires: [] }
  const enabled: IndexedModule = { ...base, packageName: '@example/alternate', locators: ['@example/alternate'], enabled: true }
  const installed: IndexedModule = { ...base, packageName: '@example/provider', locators: ['@example/provider'], enabled: false }
  const entries = [enabled, installed]
  expect(resolveIndexedModule('@example/provider', entries)).toBe(installed)
  expect(resolveIndexedModule('provider', entries)).toBe(enabled)
  expect(missingModuleRequirements({ ...enabled, id: 'reader', requires: ['@example/provider'] }, entries))
    .toEqual([{ requirement: '@example/provider', path: ['reader', 'provider'] }])
})

it('reads the feature ID in a hasFeature call', () => {
  register('reader', 'provider')
  descriptor('reader')
  descriptor('provider')
  moduleSource('provider', 'acl.ts', "export const features = [{ id: 'provider.view', title: 'View', module: 'provider' }]")
  moduleSource('reader', 'runtime.ts', "export const canView = (grants) => hasFeature(grants, 'provider.view')")
  const report = analyzeModuleCoupling(buildModuleIndex(createResolver(root)))
  expect(report.findings).toEqual([expect.objectContaining({
    rule: 'R1', module: 'reader', target: 'provider', kind: 'feature',
  })])
})

it('does not count a widget whose required module is absent', () => {
  register('reader', 'provider')
  descriptor('reader')
  descriptor('provider')
  descriptor('addon')
  moduleSource('reader', 'extension-points.ts',
    "export const extensionPoints = defineModuleExtensionPoints({ moduleId: 'reader', hosts: { index: injectionExtensionHost({ family: 'generic', spotId: 'reader:host', supported: ['render-widget'], source: 'references.ts', minContributions: 1 }) } })")
  moduleSource('provider', 'widgets/injection-table.ts',
    "export const injectionTable = { 'reader:host': ['provider.widget'] }")
  moduleSource('provider', 'widgets/injection/example/widget.ts',
    "export default { metadata: { id: 'provider.widget', requiredModules: ['addon'] } }")
  const resolver = createResolver(root)
  expect(analyzeModuleCoupling(buildModuleIndex(resolver)).contributions)
    .toEqual([expect.objectContaining({ count: 0, minimum: 1, spotId: 'reader:host' })])

  register('reader', 'provider', 'addon')
  expect(analyzeModuleCoupling(buildModuleIndex(resolver)).contributions).toEqual([])
})

it('reports legacy core activation of moved modules and fails only when the new package is missing', () => {
  fixture('src/modules.ts', [
    'export const enabledModules = [',
    "  { id: 'auth', from: '@app' }, { id: 'directory', from: '@app' }, { id: 'api_keys', from: '@app' },",
    "  { id: 'customers', from: '@open-mercato/core' }, { id: 'cart' }, { id: 'promotions', from: '@open-mercato/core' },",
    ']',
  ].join('\n'))
  descriptor('auth')
  descriptor('directory')
  descriptor('api_keys')
  fixture('node_modules/@open-mercato/core/package.json', '{"name":"@open-mercato/core","version":"2.0.0"}')
  fixture('node_modules/@open-mercato/core/dist/modules/customers/index.js', "exports.metadata = { name: 'customers' }")
  fixture('node_modules/@open-mercato/cart/package.json', '{"name":"@open-mercato/cart","version":"2.0.0"}')
  fixture('node_modules/@open-mercato/cart/dist/modules/cart/index.js', "exports.metadata = { name: 'cart' }")
  const output = jest.spyOn(console, 'log').mockImplementation(() => {})
  jest.spyOn(console, 'warn').mockImplementation(() => {})
  const resolver = createResolver(root)

  expect(runModuleDiagnostics('doctor', ['--json'], resolver)).toBe(1)
  const doctor = JSON.parse(output.mock.calls.at(-1)?.[0] ?? '{}')
  expect(doctor.findings.filter((finding: { group: string }) => finding.group === 'moved-module')).toEqual([
    expect.objectContaining({ module: 'cart', target: '@open-mercato/cart', kind: 'legacy-activation', message: expect.stringContaining('[deprecated] Module "cart" moved to @open-mercato/cart.') }),
    expect.objectContaining({ module: 'promotions', target: '@open-mercato/promotions', kind: 'missing-package', message: expect.stringContaining('Install @open-mercato/promotions') }),
  ])
  expect(doctor.findings.some((finding: { group: string; module: string }) => finding.group === 'dangling' || finding.module === 'customers')).toBe(false)

  fixture('node_modules/@open-mercato/promotions/package.json', '{"name":"@open-mercato/promotions","version":"2.0.0"}')
  fixture('node_modules/@open-mercato/promotions/dist/modules/promotions/index.js', "exports.metadata = { name: 'promotions' }")
  expect(runModuleDiagnostics('doctor', [], resolver)).toBe(0)
  expect(output.mock.calls.map(([line]) => String(line))).toContain('moved-module (2)')
  expect(runModuleDiagnostics('doctor', ['--strict'], resolver)).toBe(1)
})

it('reads the shipped sources of an installed package instead of its compiled output', () => {
  fixture('src/modules.ts', [
    'export const enabledModules = [',
    "  { id: 'auth', from: '@app' }, { id: 'directory', from: '@app' }, { id: 'api_keys', from: '@app' },",
    "  { id: 'reader', from: '@app' }, { id: 'orders', from: '@open-mercato/orders' },",
    ']',
  ].join('\n'))
  for (const id of ['auth', 'directory', 'api_keys']) descriptor(id)
  descriptor('reader', "requires: ['orders']")
  moduleSource('reader', 'links.ts', [
    "export const list = '/backend/orders'",
    "export const detail = '/backend/orders/{sourceEntityId}'",
    "export const missing = '/backend/orders/missing/page'",
  ].join('\n'))
  const packageRoot = 'node_modules/@open-mercato/orders'
  fixture(`${packageRoot}/package.json`, '{"name":"@open-mercato/orders","version":"2.0.0"}')
  fixture(`${packageRoot}/dist/modules/orders/index.js`, "const metadata = { name: 'orders', optionalRequires: ['cart'] }; export { metadata }")
  fixture(`${packageRoot}/dist/modules/orders/backend/orders/page.js`, 'function Page() { return null } export { Page as default }')
  fixture(`${packageRoot}/dist/modules/orders/backend/orders/[id]/page.js`, 'function Page() { return null } export { Page as default }')
  fixture(`${packageRoot}/src/modules/orders/index.ts`, "export const metadata = { name: 'orders', optionalRequires: ['cart'] }")
  fixture(`${packageRoot}/src/modules/orders/i18n/en.json`, '{"orders.optionalRequires.cart":"Cart conversion"}')
  fixture(`${packageRoot}/src/modules/orders/backend/orders/page.tsx`, 'export default function Page() { return null }')
  fixture(`${packageRoot}/src/modules/orders/backend/orders/[id]/page.tsx`, 'export default function Page() { return null }')
  const output = jest.spyOn(console, 'log').mockImplementation(() => {})

  expect(runModuleDiagnostics('doctor', ['--json'], createResolver(root))).toBe(0)
  const { findings } = JSON.parse(output.mock.calls.at(-1)?.[0] ?? '{}')
  expect(findings).toEqual([
    expect.objectContaining({
      group: 'inactive-optional',
      module: 'orders',
      message: 'Cart conversion is inactive. Install @open-mercato/cart (yarn add @open-mercato/cart), then run yarn mercato module enable @open-mercato/cart --module cart',
    }),
    expect.objectContaining({ group: 'dangling', module: 'reader', target: '/backend/orders/missing/page' }),
  ])
})

it('keeps the app-module scan fallback when the modules config cannot be read', () => {
  descriptor('auth')
  descriptor('directory')
  descriptor('api_keys')
  fs.mkdirSync(path.join(root, 'src/modules.ts'))
  const output = jest.spyOn(console, 'log').mockImplementation(() => {})
  jest.spyOn(console, 'warn').mockImplementation(() => {})

  const reportError = jest.fn()
  const releaseReporter = registerTelemetryErrorReporter(reportError)
  try {
    expect(runModuleDiagnostics('doctor', ['--json'], createResolver(root))).toBe(0)
    const result = JSON.parse(output.mock.calls.at(-1)?.[0] ?? '{}')
    expect(result.enabled.sort()).toEqual(['api_keys', 'auth', 'directory'])
    expect(result.findings).toEqual([])
    expect(reportError).toHaveBeenCalledWith(expect.objectContaining({ code: 'EISDIR' }), {
      module: 'cli',
      code: 'cli.module_diagnostics_config_read_failed',
    })
  } finally {
    releaseReporter()
  }
})
