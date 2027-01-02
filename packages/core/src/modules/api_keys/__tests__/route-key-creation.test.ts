/** @jest-environment node */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

const repoRoot = path.resolve(__dirname, '../../../../../..')
const ignoredDirectories = new Set(['node_modules', 'dist', '__tests__', '__integration__'])
const directKeyCreation = /\b(createApiKey|createSessionApiKey)\s*\(/g
const allowedDirectCreation = [
  {
    call: 'packages/ai-assistant/src/modules/ai_assistant/api/session-key/route.ts createSessionApiKey',
    reason: 'The key of one chat session expires after two hours and is never listed or managed as an API key.',
  },
]

function moduleRoots(): string[] {
  const packageRoots = readdirSync(path.join(repoRoot, 'packages'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(repoRoot, 'packages', entry.name, 'src', 'modules'))
  return [...packageRoots, path.join(repoRoot, 'apps', 'mercato', 'src', 'modules')].filter((root) => existsSync(root))
}

function listRouteFiles(directory: string, insideApi: boolean): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      return ignoredDirectories.has(entry.name) ? [] : listRouteFiles(entryPath, insideApi || entry.name === 'api')
    }
    return insideApi && /\.tsx?$/.test(entry.name) ? [entryPath] : []
  })
}

describe('API key creation in route files', () => {
  const routeFiles = moduleRoots().flatMap((root) => listRouteFiles(root, false))

  it('reads the route files of every package', () => {
    const names = routeFiles.map((file) => path.relative(repoRoot, file).split(path.sep).join('/'))
    expect(names).toContain('packages/core/src/modules/api_keys/api/keys/route.ts')
    expect(names).toContain('packages/ai-assistant/src/modules/ai_assistant/api/mcp-key/route.ts')
  })

  it('goes through a command, so that every new key is recorded, except for the named calls', () => {
    const directCalls = routeFiles.flatMap((file) => {
      const name = path.relative(repoRoot, file).split(path.sep).join('/')
      const functions = [...readFileSync(file, 'utf8').matchAll(directKeyCreation)].map((match) => match[1])
      return [...new Set(functions)].map((functionName) => `${name} ${functionName}`)
    })
    expect(directCalls).toEqual(allowedDirectCreation.map(({ call }) => call))
  })
})
