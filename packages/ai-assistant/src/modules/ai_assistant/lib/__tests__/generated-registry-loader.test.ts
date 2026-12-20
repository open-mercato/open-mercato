import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import * as registry from '@open-mercato/shared/modules/registry'
import {
  rewriteGeneratedAliasImports,
  collectAppLocalSpecifiers,
  escapeUnsafeJsStringChars,
  findGeneratedFile,
  compileAndImportGenerated,
  ensureApiRouteManifestsRegistered,
  resolveAppAliasPath,
  createAppAliasPlugin,
} from '../generated-registry-loader'

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'om-gen-loader-'))
}

// The compile path needs a real app tsconfig: it is what esbuild reads for the
// app's TypeScript settings, and its absence is the loader's "not an app root"
// signal.
function makeTempAppRoot(): string {
  const appRoot = makeTempDir()
  fs.writeFileSync(
    path.join(appRoot, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { target: 'esnext', module: 'esnext', moduleResolution: 'bundler' } }),
  )
  return appRoot
}

// Mirror the production sanitizer so expectations match how the rewriter
// embeds a resolved path into the generated source. For ordinary file URLs the
// escape is a no-op, but routing the expected literal through the same helper
// keeps the test honest if the rewriter's escaping ever changes.
function safeJsLiteral(value: string): string {
  return escapeUnsafeJsStringChars(JSON.stringify(value))
}

describe('Next.js bundle boundary', () => {
  it('keeps runtime-only imports out of the Next.js bundle', () => {
    const loaderSource = fs.readFileSync(
      path.join(__dirname, '..', 'generated-registry-loader.ts'),
      'utf8',
    )

    expect(loaderSource).toMatch(
      /await import\(\s*\/\* webpackIgnore: true \*\/\s*\/\* turbopackIgnore: true \*\/\s*pathToFileURL\(jsPath\)\.href\s*\)/,
    )
    expect(loaderSource).toMatch(
      /await import\(\s*\/\* webpackIgnore: true \*\/\s*\/\* turbopackIgnore: true \*\/\s*'@open-mercato\/shared\/lib\/bootstrap\/dynamicLoader'\s*\)/,
    )
  })
})

describe('rewriteGeneratedAliasImports', () => {
  // Regression for the MCP dev-server crash:
  //   "Cannot find package '@/.mercato' imported from .../tool-loader.js"
  // Generated registries use the Next.js `@/` alias, which a standalone Node
  // process cannot resolve. The rewrite turns it into an absolute file URL.

  it('rewrites a static `from "@/..."` import to an absolute file URL', () => {
    const appRoot = makeTempDir()
    const out = rewriteGeneratedAliasImports(
      `import { x } from '@/.mercato/generated/entities'`,
      appRoot,
    )
    const expectedUrl = pathToFileURL(
      path.join(appRoot, '.mercato/generated/entities'),
    ).href
    expect(out).toBe(`import { x } from ${safeJsLiteral(expectedUrl)}`)
    expect(out).not.toContain('@/')
  })

  it('rewrites a dynamic `import("@/...")` call to an absolute file URL', () => {
    const appRoot = makeTempDir()
    const aliasSpecifier = '"@/.mercato/generated/ai-tools.generated"'
    const source = `const tools = () => import(${aliasSpecifier})`
    const out = rewriteGeneratedAliasImports(source, appRoot)
    const expectedUrl = pathToFileURL(
      path.join(appRoot, '.mercato/generated/ai-tools.generated'),
    ).href
    const expected = source.replace(aliasSpecifier, safeJsLiteral(expectedUrl))
    expect(out).toBe(expected)
    expect(out).not.toContain('@/')
  })

  it('appends `.ts` when the aliased target exists only as a TypeScript file', () => {
    const appRoot = makeTempDir()
    fs.mkdirSync(path.join(appRoot, 'src'), { recursive: true })
    fs.writeFileSync(path.join(appRoot, 'src', 'thing.ts'), 'export const a = 1\n')

    const out = rewriteGeneratedAliasImports(`import x from '@/src/thing'`, appRoot)

    const expectedUrl = pathToFileURL(path.join(appRoot, 'src', 'thing.ts')).href
    expect(out).toBe(`import x from ${safeJsLiteral(expectedUrl)}`)
  })

  // Regression for #6575: apps whose tsconfig maps `@/*` to `./src/*` must
  // resolve `@/...` against src/ first, not the app root.
  it('resolves a `@/...` import to the app src/ directory when the target lives there', () => {
    const appRoot = makeTempDir()
    fs.mkdirSync(path.join(appRoot, 'src', 'lib'), { recursive: true })
    fs.writeFileSync(path.join(appRoot, 'src', 'lib', 'helpers.ts'), 'export const a = 1\n')

    const out = rewriteGeneratedAliasImports(`import { a } from '@/lib/helpers'`, appRoot)

    const expectedUrl = pathToFileURL(path.join(appRoot, 'src', 'lib', 'helpers.ts')).href
    expect(out).toBe(`import { a } from ${safeJsLiteral(expectedUrl)}`)
  })

  it('leaves non-alias imports untouched', () => {
    const source = [
      `import { z } from 'zod'`,
      `import x from './local'`,
      `import y from '@open-mercato/shared/x'`,
    ].join('\n')
    expect(rewriteGeneratedAliasImports(source, makeTempDir())).toBe(source)
  })

  // Regression for issue #3524: the MCP dev server crashed with
  //   "ERR_MODULE_NOT_FOUND: Cannot find module '.../src/modules/<id>/ai-tools'"
  // because the generator emits `../../src/modules/<id>/ai-tools` relative
  // imports for @app local modules, which the rewriter previously left intact.
  // esbuild.transform keeps them verbatim, so Node ESM can't resolve the
  // extensionless `.ts`-only specifier from the compiled `.mjs`.

  it('rewrites a `../../src/...` @app relative import to an absolute file URL', () => {
    const appRoot = makeTempDir()
    const out = rewriteGeneratedAliasImports(
      `import * as AI_TOOLS from "../../src/modules/media_campaigns/ai-tools"`,
      appRoot,
    )
    const expectedUrl = pathToFileURL(
      path.join(appRoot, 'src', 'modules', 'media_campaigns', 'ai-tools'),
    ).href
    expect(out).toBe(`import * as AI_TOOLS from ${safeJsLiteral(expectedUrl)}`)
    expect(out).not.toContain('../../src/')
  })

  it('rewrites a dynamic `import("../../src/...")` @app call to an absolute file URL', () => {
    const appRoot = makeTempDir()
    const specifier = '"../../src/modules/media_campaigns/ai-tools"'
    const source = `const load = () => import(${specifier})`
    const out = rewriteGeneratedAliasImports(source, appRoot)
    const expectedUrl = pathToFileURL(
      path.join(appRoot, 'src', 'modules', 'media_campaigns', 'ai-tools'),
    ).href
    expect(out).toBe(source.replace(specifier, safeJsLiteral(expectedUrl)))
    expect(out).not.toContain('../../src/')
  })

  it('appends `.ts` for a `../../src/...` @app import that exists only as TypeScript', () => {
    const appRoot = makeTempDir()
    const moduleDir = path.join(appRoot, 'src', 'modules', 'media_campaigns')
    fs.mkdirSync(moduleDir, { recursive: true })
    fs.writeFileSync(path.join(moduleDir, 'ai-tools.ts'), 'export const aiTools = []\n')

    const out = rewriteGeneratedAliasImports(
      `import * as AI_TOOLS from "../../src/modules/media_campaigns/ai-tools"`,
      appRoot,
    )

    const expectedUrl = pathToFileURL(path.join(moduleDir, 'ai-tools.ts')).href
    expect(out).toBe(`import * as AI_TOOLS from ${safeJsLiteral(expectedUrl)}`)
  })

  it('prefers a compiled artifact over the raw `.ts` target when one was built', () => {
    const appRoot = makeTempDir()
    const moduleDir = path.join(appRoot, 'src', 'modules', 'media_campaigns')
    fs.mkdirSync(moduleDir, { recursive: true })
    fs.writeFileSync(path.join(moduleDir, 'ai-tools.ts'), 'export const aiTools = []\n')
    const artifact = path.join(appRoot, '.mercato', 'generated', 'app-modules', 'ai-tools.mjs')

    const out = rewriteGeneratedAliasImports(
      `import * as AI_TOOLS from "../../src/modules/media_campaigns/ai-tools"`,
      appRoot,
      new Map([['../../src/modules/media_campaigns/ai-tools', artifact]]),
    )

    expect(out).toBe(`import * as AI_TOOLS from ${safeJsLiteral(pathToFileURL(artifact).href)}`)
    expect(out).not.toContain('ai-tools.ts')
  })
})

describe('resolveAppAliasPath', () => {
  it('prefers src/ over the app root for ordinary alias paths', () => {
    const appRoot = makeTempDir()
    fs.mkdirSync(path.join(appRoot, 'src', 'lib'), { recursive: true })
    fs.mkdirSync(path.join(appRoot, 'lib'), { recursive: true })
    fs.writeFileSync(path.join(appRoot, 'src', 'lib', 'x.ts'), '')
    fs.writeFileSync(path.join(appRoot, 'lib', 'x.ts'), '')

    expect(resolveAppAliasPath(appRoot, 'lib/x')).toBe(path.join(appRoot, 'src', 'lib', 'x.ts'))
  })

  it('falls back to the app root for apps that keep their sources there', () => {
    const appRoot = makeTempDir()
    fs.mkdirSync(path.join(appRoot, 'modules', 'demo'), { recursive: true })
    fs.writeFileSync(path.join(appRoot, 'modules', 'demo', 'index.ts'), '')

    expect(resolveAppAliasPath(appRoot, 'modules/demo')).toBe(
      path.join(appRoot, 'modules', 'demo', 'index.ts'),
    )
  })

  it('maps `.mercato/*` to the app root only', () => {
    const appRoot = makeTempDir()
    fs.mkdirSync(path.join(appRoot, 'src', '.mercato', 'generated'), { recursive: true })
    fs.writeFileSync(path.join(appRoot, 'src', '.mercato', 'generated', 'entities.ts'), '')

    expect(resolveAppAliasPath(appRoot, '.mercato/generated/entities')).toBeNull()

    fs.mkdirSync(path.join(appRoot, '.mercato', 'generated'), { recursive: true })
    fs.writeFileSync(path.join(appRoot, '.mercato', 'generated', 'entities.ts'), '')
    expect(resolveAppAliasPath(appRoot, '.mercato/generated/entities')).toBe(
      path.join(appRoot, '.mercato', 'generated', 'entities.ts'),
    )
  })

  it('returns null when nothing matches', () => {
    expect(resolveAppAliasPath(makeTempDir(), 'lib/missing')).toBeNull()
  })
})

describe('createAppAliasPlugin', () => {
  // Regression for #6575: `bundleLocalModules` bundled @app module sources with
  // `alias: { '@': appRoot }`, so every `@/lib/...` / `@/modules/...` import in
  // an app with `@/*` -> `./src/*` failed with esbuild "Could not resolve".
  it('bundles an @app module whose sources import through `@/` into src/', async () => {
    const appRoot = makeTempAppRoot()
    const generatedDir = path.join(appRoot, '.mercato', 'generated')
    const moduleDir = path.join(appRoot, 'src', 'modules', 'example')
    fs.mkdirSync(generatedDir, { recursive: true })
    fs.mkdirSync(moduleDir, { recursive: true })
    fs.mkdirSync(path.join(appRoot, 'src', 'lib'), { recursive: true })
    fs.writeFileSync(path.join(appRoot, 'src', 'lib', 'toolName.ts'), 'export const TOOL_NAME = "example.from_src_lib"\n')
    fs.writeFileSync(
      path.join(moduleDir, 'ai-tools.ts'),
      [`import { TOOL_NAME } from '@/lib/toolName'`, 'export const aiTools = [{ name: TOOL_NAME }]'].join('\n'),
    )
    const generatedPath = path.join(generatedDir, 'ai-tools.generated.ts')
    fs.writeFileSync(
      generatedPath,
      [
        'import * as ExampleTools from "../../src/modules/example/ai-tools"',
        'export const aiToolConfigEntries = ExampleTools.aiTools',
      ].join('\n'),
    )

    const esbuild = await import('esbuild')
    const result = await esbuild.build({
      entryPoints: [generatedPath],
      bundle: true,
      packages: 'external',
      format: 'esm',
      platform: 'node',
      write: false,
      logLevel: 'silent',
      plugins: [createAppAliasPlugin(appRoot)],
    })

    expect(result.errors).toEqual([])
    expect(result.outputFiles[0].text).toContain('example.from_src_lib')
  })

  it('wires the alias plugin into the bundling compile path', () => {
    const loaderSource = fs.readFileSync(
      path.join(__dirname, '..', 'generated-registry-loader.ts'),
      'utf8',
    )

    expect(loaderSource).toContain('plugins: [createAppAliasPlugin(appRoot)]')
    expect(loaderSource).not.toMatch(/alias:\s*\{\s*'@'/)
  })
})

describe('collectAppLocalSpecifiers', () => {
  it('collects static and dynamic @app specifiers once each, and nothing else', () => {
    const source = [
      `import * as A from "../../src/modules/example/ai-tools"`,
      `const b = () => import("../../src/modules/example/ai-agents")`,
      `import * as C from "../../src/modules/example/ai-tools"`,
      `import { z } from "zod"`,
      `import D from "@/.mercato/generated/entities"`,
      `import E from "@open-mercato/core/modules/customers/ai-tools"`,
    ].join('\n')

    expect(collectAppLocalSpecifiers(source)).toEqual([
      '../../src/modules/example/ai-agents',
      '../../src/modules/example/ai-tools',
    ])
  })

  it('returns nothing for a registry that only references package-backed modules', () => {
    expect(collectAppLocalSpecifiers(`import * as A from "@open-mercato/core/x"`)).toEqual([])
  })
})

describe('escapeUnsafeJsStringChars', () => {
  it('escapes characters JSON.stringify leaves intact in a JS string literal', () => {
    const lineSep = String.fromCharCode(0x2028)
    const paraSep = String.fromCharCode(0x2029)
    const out = escapeUnsafeJsStringChars(`a<b>c${lineSep}d${paraSep}e`)
    expect(out).toBe('a\\u003Cb\\u003Ec\\u2028d\\u2029e')
    expect(out).not.toContain('<')
    expect(out).not.toContain('>')
    expect(out).not.toContain(lineSep)
    expect(out).not.toContain(paraSep)
  })

  it('leaves ordinary file URLs unchanged', () => {
    const url = pathToFileURL(path.join('/tmp', 'app', '.mercato', 'x.generated')).href
    expect(escapeUnsafeJsStringChars(JSON.stringify(url))).toBe(JSON.stringify(url))
  })
})

describe('findGeneratedFile', () => {
  let cwdSpy: jest.SpyInstance

  afterEach(() => {
    cwdSpy?.mockRestore()
  })

  it('returns null when the file exists nowhere on the search path', () => {
    // A name that cannot exist anywhere up the tree or under cwd.
    expect(findGeneratedFile('definitely-not-real-xyz.generated.ts')).toBeNull()
  })

  it('locates the file under <cwd>/.mercato/generated (standalone app layout)', () => {
    const appRoot = makeTempDir()
    const generatedDir = path.join(appRoot, '.mercato', 'generated')
    fs.mkdirSync(generatedDir, { recursive: true })
    const target = path.join(generatedDir, 'unique-standalone.generated.ts')
    fs.writeFileSync(target, 'export const apiRoutes = []\n')
    cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(appRoot)

    expect(findGeneratedFile('unique-standalone.generated.ts')).toBe(target)
  })

  it('locates the file under <cwd>/apps/mercato/.mercato/generated (monorepo layout)', () => {
    const root = makeTempDir()
    const generatedDir = path.join(root, 'apps', 'mercato', '.mercato', 'generated')
    fs.mkdirSync(generatedDir, { recursive: true })
    const target = path.join(generatedDir, 'unique-monorepo.generated.ts')
    fs.writeFileSync(target, 'export const apiRoutes = []\n')
    cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(root)

    expect(findGeneratedFile('unique-monorepo.generated.ts')).toBe(target)
  })

  it('prefers the apps/mercato layout over the cwd-root layout when both exist', () => {
    const root = makeTempDir()
    const appsDir = path.join(root, 'apps', 'mercato', '.mercato', 'generated')
    const rootDir = path.join(root, '.mercato', 'generated')
    fs.mkdirSync(appsDir, { recursive: true })
    fs.mkdirSync(rootDir, { recursive: true })
    const fileName = 'unique-both.generated.ts'
    fs.writeFileSync(path.join(appsDir, fileName), 'export const apiRoutes = []\n')
    fs.writeFileSync(path.join(rootDir, fileName), 'export const apiRoutes = []\n')
    cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(root)

    expect(findGeneratedFile(fileName)).toBe(path.join(appsDir, fileName))
  })
})

describe('compileAndImportGenerated', () => {
  it('reloads a bundled registry after direct and transitive app source edits in Node', () => {
    const appRoot = makeTempAppRoot()
    try {
      const generatedDir = path.join(appRoot, '.mercato', 'generated')
      const sourceDir = path.join(appRoot, 'src')
      const packageDir = path.join(appRoot, 'node_modules', 'registry-fixture')
      fs.mkdirSync(generatedDir, { recursive: true })
      fs.mkdirSync(sourceDir, { recursive: true })
      fs.mkdirSync(packageDir, { recursive: true })
      fs.writeFileSync(path.join(packageDir, 'package.json'), '{"exports":"./index.mjs"}')
      const packageEntry = path.join(packageDir, 'index.mjs')
      fs.writeFileSync(packageEntry, 'export const marker = {}\n')

      const generatedPath = path.join(generatedDir, 'ai-tools.generated.ts')
      fs.writeFileSync(generatedPath, [
        'import { tool } from "../../src/ai-tools"',
        'export const aiToolConfigEntries = [{ moduleId: "example", tools: [tool] }]',
      ].join('\n'))

      const loaderUrl = pathToFileURL(path.resolve(__dirname, '../generated-registry-loader.ts')).href
      const script = `
        import assert from 'node:assert/strict'
        import { rmSync, writeFileSync } from 'node:fs'
        import { join } from 'node:path'
        import { compileAndImportGenerated } from ${JSON.stringify(loaderUrl)}
        import { marker } from ${JSON.stringify(pathToFileURL(packageEntry).href)}

        delete process.env.JEST_WORKER_ID
        const [generatedPath, sourceDir] = process.argv.slice(1)
        const directPath = join(sourceDir, 'ai-tools.ts')
        const helperPath = join(sourceDir, 'label.ts')
        const writeTool = (name) => writeFileSync(directPath, [
          'import { marker } from "registry-fixture"',
          'import { label } from "@/label"',
          'export const tool = { name: ' + JSON.stringify(name) + ', label, marker }',
        ].join('\\n'))
        const load = () => compileAndImportGenerated(generatedPath, { bundleLocalModules: true })
        const expectTool = (registry, name, label) => {
          const tool = registry.aiToolConfigEntries[0].tools[0]
          assert.deepEqual(tool, { name, label, marker })
          assert.strictEqual(tool.marker, marker)
        }

        writeTool('example.first')
        writeFileSync(helperPath, 'export const label = "first"\\n')
        const initial = await load()
        expectTool(initial, 'example.first', 'first')
        assert.strictEqual(await load(), initial)

        writeTool('example.second')
        expectTool(await load(), 'example.second', 'first')

        writeFileSync(helperPath, 'export const label = "second"\\n')
        expectTool(await load(), 'example.second', 'second')

        rmSync(helperPath)
        await assert.rejects(load, /Build failed/)
      `
      execFileSync(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', script, generatedPath, sourceDir],
        {
          cwd: path.resolve(__dirname, '../../../../..'),
          env: { ...process.env },
          timeout: 15_000,
        },
      )
    } finally {
      fs.rmSync(appRoot, { recursive: true, force: true })
    }
  })

  it('isolates compile-time and runtime failures per module while keeping valid entries, overrides, and cache in Node', () => {
    const appRoot = makeTempAppRoot()
    try {
      const generatedDir = path.join(appRoot, '.mercato', 'generated')
      const modulesDir = path.join(appRoot, 'src', 'modules')
      const libDir = path.join(appRoot, 'src', 'lib')
      const pkgDir = path.join(appRoot, 'node_modules', 'pkg-tools-fixture')
      fs.mkdirSync(generatedDir, { recursive: true })
      fs.mkdirSync(libDir, { recursive: true })
      fs.mkdirSync(pkgDir, { recursive: true })
      for (const name of [
        'good_app',
        'broken_compile',
        'broken_missing_local',
        'broken_runtime_import',
        'broken_runtime_throw',
      ]) {
        fs.mkdirSync(path.join(modulesDir, name), { recursive: true })
      }

      fs.writeFileSync(path.join(pkgDir, 'package.json'), '{"exports":"./index.mjs"}')
      fs.writeFileSync(
        path.join(pkgDir, 'index.mjs'),
        'export const aiTools = [{ name: "agent_orchestrator.submit_outcome", isMutation: false }]\n',
      )

      fs.writeFileSync(path.join(libDir, 'tag.ts'), 'export const TAG = "v1"\n')
      fs.writeFileSync(
        path.join(modulesDir, 'good_app', 'ai-tools.ts'),
        [
          'import { TAG } from "@/lib/tag"',
          'export const aiTools = [{ name: "good_app.lookup", tag: TAG, isMutation: false }]',
          'export const aiToolOverrides = { "good_app.disabled": null }',
        ].join('\n'),
      )
      fs.writeFileSync(path.join(modulesDir, 'broken_compile', 'ai-tools.ts'), 'export const = {{{\n')
      fs.writeFileSync(
        path.join(modulesDir, 'broken_missing_local', 'ai-tools.ts'),
        'import { nope } from "./does-not-exist"\nexport const aiTools = [nope]\n',
      )
      fs.writeFileSync(
        path.join(modulesDir, 'broken_runtime_import', 'ai-tools.ts'),
        'import { headers } from "nonexistent-node-incompatible-pkg"\nexport const aiTools = [{ name: String(headers) }]\n',
      )
      fs.writeFileSync(
        path.join(modulesDir, 'broken_runtime_throw', 'ai-tools.ts'),
        'throw new Error("window is not defined")\n',
      )

      const generatedPath = path.join(generatedDir, 'ai-tools.generated.ts')
      const makeEntry = (moduleId: string, ident: string) => `{
        moduleId: ${JSON.stringify(moduleId)},
        tools: ((() => {
          for (const key of ["aiTools", "default"]) {
            const candidate = (${ident} as Record<string, unknown>)[key];
            if (candidate != null) return candidate;
          }
          return [];
        })() as unknown[]),
        overrides: ((() => {
          for (const key of ["aiToolOverrides"]) {
            const candidate = (${ident} as Record<string, unknown>)[key];
            if (candidate != null) return candidate;
          }
          return {};
        })() as Record<string, unknown>),
      }`
      fs.writeFileSync(
        generatedPath,
        [
          '// AUTO-GENERATED by mercato generate registry',
          'import * as AI_TOOLS_pkg from "pkg-tools-fixture";',
          'import * as AI_TOOLS_pkg_missing from "missing-pkg-tools-fixture";',
          'import * as AI_TOOLS_broken_compile from "../../src/modules/broken_compile/ai-tools";',
          'import * as AI_TOOLS_broken_missing_local from "../../src/modules/broken_missing_local/ai-tools";',
          'import * as AI_TOOLS_broken_runtime_import from "../../src/modules/broken_runtime_import/ai-tools";',
          'import * as AI_TOOLS_broken_runtime_throw from "../../src/modules/broken_runtime_throw/ai-tools";',
          'import * as AI_TOOLS_good_app from "../../src/modules/good_app/ai-tools";',
          'const aiToolConfigEntriesRaw = [',
          [
            makeEntry('agent_orchestrator', 'AI_TOOLS_pkg'),
            makeEntry('missing_pkg', 'AI_TOOLS_pkg_missing'),
            makeEntry('broken_compile', 'AI_TOOLS_broken_compile'),
            makeEntry('broken_missing_local', 'AI_TOOLS_broken_missing_local'),
            makeEntry('broken_runtime_import', 'AI_TOOLS_broken_runtime_import'),
            makeEntry('broken_runtime_throw', 'AI_TOOLS_broken_runtime_throw'),
            makeEntry('good_app', 'AI_TOOLS_good_app'),
          ].join(',\n'),
          '];',
          'export const aiToolConfigEntries = aiToolConfigEntriesRaw.filter((entry) => entry.tools.length > 0);',
          'export const allAiTools = aiToolConfigEntries.flatMap((entry) => entry.tools);',
          'export const aiToolOverrideEntries = aiToolConfigEntriesRaw.filter((entry) => Object.keys(entry.overrides).length > 0).map((entry) => ({ moduleId: entry.moduleId, overrides: entry.overrides }));',
        ].join('\n'),
      )

      const loaderUrl = pathToFileURL(path.resolve(__dirname, '../generated-registry-loader.ts')).href
      const script = `
        import assert from 'node:assert/strict'
        import { writeFileSync } from 'node:fs'
        import { join } from 'node:path'
        import { compileAndImportGenerated } from ${JSON.stringify(loaderUrl)}

        delete process.env.JEST_WORKER_ID
        const [generatedPath, modulesDir, libDir] = process.argv.slice(1)
        const strictPath = join(generatedPath, '..', 'strict.generated.ts')
        const discover = () => compileAndImportGenerated(strictPath, {
          bundleLocalModules: true,
          failOnEntryError: true,
        })
        writeFileSync(strictPath, 'import * as broken from "../../src/modules/broken_compile/ai-tools";\\nexport { broken }')
        await assert.rejects(discover, /broken_compile/)
        writeFileSync(strictPath, 'import * as broken from "../../src/modules/broken_runtime_throw/ai-tools";\\nexport { broken }')
        await assert.rejects(discover, /window is not defined/)

        const load = () => compileAndImportGenerated(generatedPath, { bundleLocalModules: true })

        const first = await load()
        assert.deepEqual(
          first.aiToolConfigEntries.map((e) => e.moduleId),
          ['agent_orchestrator', 'good_app'],
        )
        assert.deepEqual(
          first.allAiTools.map((t) => t.name),
          ['agent_orchestrator.submit_outcome', 'good_app.lookup'],
        )
        assert.equal(first.aiToolConfigEntries[1].tools[0].tag, 'v1')
        assert.deepEqual(first.aiToolOverrideEntries, [
          { moduleId: 'good_app', overrides: { 'good_app.disabled': null } },
        ])

        // Caching: repeated load with unchanged sources returns the exact same ESM module.
        const second = await load()
        assert.strictEqual(second, first)

        // Transitive edit invalidates only the edited local bundle and reloads.
        writeFileSync(join(libDir, 'tag.ts'), 'export const TAG = "v2"\\n')
        const updated = await load()
        assert.notStrictEqual(updated, first)
        assert.equal(updated.aiToolConfigEntries[1].tools[0].tag, 'v2')

        // Fixing a previously broken module picks it up on the next load.
        writeFileSync(
          join(modulesDir, 'broken_compile', 'ai-tools.ts'),
          'export const aiTools = [{ name: "broken_compile.recovered", isMutation: false }]\\n',
        )
        const recovered = await load()
        assert.deepEqual(
          recovered.aiToolConfigEntries.map((e) => e.moduleId),
          ['agent_orchestrator', 'broken_compile', 'good_app'],
        )
      `
      const run = spawnSync(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', script, generatedPath, modulesDir, libDir],
        {
          cwd: path.resolve(__dirname, '../../../../..'),
          env: { ...process.env },
          timeout: 20_000,
          encoding: 'utf8',
        },
      )
      if (run.status !== 0) {
        throw new Error(`Node subprocess failed (${run.status}):\n${run.stderr}\n${run.stdout}`)
      }
      const combinedOutput = `${run.stdout}\n${run.stderr}`
      expect(combinedOutput).toContain('Failed to compile generated registry module entry')
      expect(combinedOutput).toContain('Failed to import generated registry module entry')
      expect(combinedOutput).toContain('broken_compile')
      expect(combinedOutput).toContain('broken_runtime_throw')
    } finally {
      fs.rmSync(appRoot, { recursive: true, force: true })
    }
  })

  it('loads apps/mercato/src/modules/agent_examples/ai-tools.ts and registers read-only tools in toolRegistry', () => {
    const repoRoot = path.resolve(__dirname, '../../../../../../..')
    const exampleToolsTs = path.join(repoRoot, 'apps', 'mercato', 'src', 'modules', 'agent_examples', 'ai-tools.ts')
    if (!fs.existsSync(exampleToolsTs)) {
      throw new Error(`Expected fixture file at ${exampleToolsTs}`)
    }
    const appRoot = makeTempAppRoot()
    try {
      const generatedDir = path.join(appRoot, '.mercato', 'generated')
      const brokenDir = path.join(appRoot, 'src', 'modules', 'broken_neighbor')
      fs.mkdirSync(generatedDir, { recursive: true })
      fs.mkdirSync(brokenDir, { recursive: true })
      fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(appRoot, 'node_modules'), 'dir')

      fs.writeFileSync(path.join(brokenDir, 'ai-tools.ts'), 'export const = invalid syntax\n')
      const relToExample = path
        .relative(generatedDir, exampleToolsTs.replace(/\.ts$/, ''))
        .split(path.sep)
        .join('/')
      const exampleSpecifier = relToExample.startsWith('.') ? relToExample : `./${relToExample}`

      const generatedPath = path.join(generatedDir, 'ai-tools.generated.ts')
      fs.writeFileSync(
        generatedPath,
        [
          'import * as AI_TOOLS_broken from "../../src/modules/broken_neighbor/ai-tools";',
          `import * as AI_TOOLS_agent_examples from ${JSON.stringify(exampleSpecifier)};`,
          'const raw = [',
          '  { moduleId: "broken_neighbor", tools: (AI_TOOLS_broken as Record<string, unknown>).aiTools as unknown[] ?? [] },',
          '  { moduleId: "agent_examples", tools: (AI_TOOLS_agent_examples as Record<string, unknown>).aiTools as unknown[] ?? [] },',
          '];',
          'export const aiToolConfigEntries = raw.filter((e) => Array.isArray(e.tools) && e.tools.length > 0);',
          'export const aiToolOverrideEntries = [];',
        ].join('\n'),
      )

      const loaderUrl = pathToFileURL(path.resolve(__dirname, '../generated-registry-loader.ts')).href
      const toolLoaderUrl = pathToFileURL(path.resolve(__dirname, '../tool-loader.ts')).href
      const toolRegistryUrl = pathToFileURL(path.resolve(__dirname, '../tool-registry.ts')).href
      const script = `
        import assert from 'node:assert/strict'
        import { compileAndImportGenerated } from ${JSON.stringify(loaderUrl)}
        import { registerGeneratedAiToolEntries } from ${JSON.stringify(toolLoaderUrl)}
        import { toolRegistry } from ${JSON.stringify(toolRegistryUrl)}

        delete process.env.JEST_WORKER_ID
        const [generatedPath] = process.argv.slice(1)
        const mod = await compileAndImportGenerated(generatedPath, { bundleLocalModules: true })
        toolRegistry.clear()
        const count = registerGeneratedAiToolEntries(mod.aiToolConfigEntries)
        assert.ok(count >= 1, 'expected at least one agent_examples tool registered')

        const policyTool = toolRegistry.getTool('agent_examples.get_support_policy')
        assert.ok(policyTool, 'expected agent_examples.get_support_policy to be registered')
        assert.equal(policyTool.isMutation, false)
        assert.deepEqual(policyTool.requiredFeatures, ['agent_orchestrator.agents.view'])
        assert.equal(typeof policyTool.handler, 'function')
      `
      execFileSync(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', script, generatedPath],
        {
          cwd: path.resolve(__dirname, '../../../../..'),
          env: { ...process.env },
          timeout: 20_000,
        },
      )
    } finally {
      fs.rmSync(appRoot, { recursive: true, force: true })
    }
  })

  it('uses a Jest-safe CJS artifact instead of an existing ESM .mjs artifact', async () => {
    const appRoot = makeTempAppRoot()
    const generatedDir = path.join(appRoot, '.mercato', 'generated')
    const moduleDir = path.join(appRoot, 'src', 'modules', 'example')
    fs.mkdirSync(generatedDir, { recursive: true })
    fs.mkdirSync(moduleDir, { recursive: true })
    fs.writeFileSync(path.join(moduleDir, 'ai-agents.ts'), 'export const aiAgents = [{ id: "example.agent" }]\n')

    const generatedPath = path.join(generatedDir, 'ai-agents.generated.ts')
    fs.writeFileSync(
      generatedPath,
      [
        'import * as ExampleAgents from "../../src/modules/example/ai-agents"',
        'export const allAiAgents = ExampleAgents.aiAgents',
      ].join('\n'),
    )
    fs.writeFileSync(
      path.join(generatedDir, 'ai-agents.generated.mjs'),
      'import broken from "this-existing-esm-artifact-should-not-be-used";\nexport const allAiAgents = [broken]\n',
    )

    const mod = await compileAndImportGenerated(generatedPath)

    expect(mod.allAiAgents).toEqual([{ id: 'example.agent' }])
    expect(fs.existsSync(path.join(generatedDir, 'ai-agents.generated.jest.cjs'))).toBe(true)
  })

  // Regression for the TC-INT-AI-TOOLS failure on the first @app-local
  // `ai-tools.ts`: the tool-test CLI died with
  //   "Cannot find module '.../src/modules/example/di' imported from
  //    .../src/modules/example/ai-tools.ts"
  // before producing a report, so the whole tool registry failed to load.
  // Pointing Node at the raw `.ts` only works while the module's entire graph
  // stays inside what type stripping accepts — an extensionless relative
  // specifier already breaks it, and the enum below breaks it again even with
  // the extension spelled out.
  it('loads an @app module whose own graph Node cannot import as raw TypeScript', async () => {
    const appRoot = makeTempAppRoot()
    const generatedDir = path.join(appRoot, '.mercato', 'generated')
    const moduleDir = path.join(appRoot, 'src', 'modules', 'example')
    fs.mkdirSync(generatedDir, { recursive: true })
    fs.mkdirSync(moduleDir, { recursive: true })

    fs.writeFileSync(
      path.join(moduleDir, 'di.ts'),
      'export const EXAMPLE_TODO_SUMMARY_SERVICE = "exampleTodoSummaryService"\n',
    )
    fs.writeFileSync(
      path.join(moduleDir, 'entities.ts'),
      'export enum ExampleCustomerPriority { High = "high" }\n',
    )
    fs.writeFileSync(
      path.join(moduleDir, 'ai-tools.ts'),
      [
        `import { EXAMPLE_TODO_SUMMARY_SERVICE } from './di'`,
        `import { ExampleCustomerPriority } from './entities'`,
        'export const aiTools = [{ name: "example.get_todo_summary", service: EXAMPLE_TODO_SUMMARY_SERVICE, priority: ExampleCustomerPriority.High }]',
      ].join('\n'),
    )

    const generatedPath = path.join(generatedDir, 'ai-tools.generated.ts')
    fs.writeFileSync(
      generatedPath,
      [
        'import * as ExampleTools from "../../src/modules/example/ai-tools"',
        'export const aiToolConfigEntries = ExampleTools.aiTools',
      ].join('\n'),
    )

    const mod = await compileAndImportGenerated(generatedPath)

    expect(mod.aiToolConfigEntries).toEqual([
      { name: 'example.get_todo_summary', service: 'exampleTodoSummaryService', priority: 'high' },
    ])
    expect(fs.existsSync(path.join(generatedDir, 'app-modules'))).toBe(true)
  })

  it('falls back to the raw source path when the app module cannot be compiled', async () => {
    // No tsconfig.json, so the root is not a compilable app: the loader must
    // degrade to the previous behavior rather than drop the module's entries.
    const appRoot = makeTempDir()
    const generatedDir = path.join(appRoot, '.mercato', 'generated')
    const moduleDir = path.join(appRoot, 'src', 'modules', 'example')
    fs.mkdirSync(generatedDir, { recursive: true })
    fs.mkdirSync(moduleDir, { recursive: true })
    fs.writeFileSync(path.join(moduleDir, 'ai-tools.ts'), 'export const aiTools = [{ name: "example.raw" }]\n')

    const generatedPath = path.join(generatedDir, 'ai-tools.generated.ts')
    fs.writeFileSync(
      generatedPath,
      [
        'import * as ExampleTools from "../../src/modules/example/ai-tools"',
        'export const aiToolConfigEntries = ExampleTools.aiTools',
      ].join('\n'),
    )

    const mod = await compileAndImportGenerated(generatedPath)

    expect(mod.aiToolConfigEntries).toEqual([{ name: 'example.raw' }])
    expect(fs.existsSync(path.join(generatedDir, 'app-modules'))).toBe(false)
  })
})

describe('ensureApiRouteManifestsRegistered', () => {
  // Regression for "Operation runner manifest unavailable: No API route manifest
  // registered" when calling API-backed module tools over MCP. The standalone
  // MCP servers must register the manifest, but must NOT clobber the in-app
  // agents-framework manifest registered at bootstrap.

  it('is a no-op when a manifest is already registered (does not interfere with bootstrap)', async () => {
    const getSpy = jest
      .spyOn(registry, 'getApiRouteManifests')
      .mockReturnValue([{ id: 'existing' }] as never)
    const registerSpy = jest
      .spyOn(registry, 'registerApiRouteManifests')
      .mockImplementation(() => {})

    const count = await ensureApiRouteManifestsRegistered()

    expect(count).toBe(1)
    expect(registerSpy).not.toHaveBeenCalled()

    getSpy.mockRestore()
    registerSpy.mockRestore()
  })

  it.each([
    { label: 'preserves host manifests registered while the generated registry is loading', publishHost: true },
    { label: 'registers generated routes when no host manifest appears during loading', publishHost: false },
  ])('$label', async ({ publishHost }) => {
    const appRoot = makeTempAppRoot()
    const generatedDir = path.join(appRoot, '.mercato', 'generated')
    fs.mkdirSync(generatedDir, { recursive: true })
    const generatedPath = path.join(generatedDir, 'api-routes.generated.ts')
    fs.writeFileSync(generatedPath, `export const apiRoutes = [
      { moduleId: 'generated', kind: 'route-file', path: '/generated/one', methods: ['GET'], load: async () => ({}) },
      { moduleId: 'generated', kind: 'route-file', path: '/generated/two', methods: ['GET'], load: async () => ({}) },
    ]`)
    const previousCwd = process.cwd()
    const previousRoutes = registry.getApiRouteManifests()
    const hostRoutes: registry.ApiRouteManifestEntry[] = [{
      moduleId: 'host', kind: 'route-file', path: '/host', methods: ['GET'], load: jest.fn(async () => ({})),
    }]
    const existsSync = fs.existsSync.bind(fs)
    const existsSpy = jest.spyOn(fs, 'existsSync').mockImplementation((candidate) => {
      const candidatePath = String(candidate)
      return candidatePath.endsWith('api-routes.generated.ts')
        ? candidatePath === generatedPath
        : existsSync(candidate)
    })
    registry.registerApiRouteManifests([])
    const getRoutes = registry.getApiRouteManifests
    const getSpy = jest.spyOn(registry, 'getApiRouteManifests').mockImplementationOnce(() => {
      if (publishHost) queueMicrotask(() => registry.registerApiRouteManifests(hostRoutes))
      return []
    })
    try {
      process.chdir(appRoot)

      expect(await ensureApiRouteManifestsRegistered()).toBe(publishHost ? 1 : 2)
      if (publishHost) {
        expect(getRoutes()).toEqual(hostRoutes)
      } else {
        expect(getRoutes().map((entry) => entry.path)).toEqual(['/generated/one', '/generated/two'])
      }
    } finally {
      process.chdir(previousCwd)
      getSpy.mockRestore()
      existsSpy.mockRestore()
      registry.registerApiRouteManifests(previousRoutes)
      fs.rmSync(appRoot, { recursive: true, force: true })
    }
  })
})
