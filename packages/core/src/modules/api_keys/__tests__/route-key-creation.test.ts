/** @jest-environment node */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

const repoRoot = path.resolve(__dirname, '../../../../../..')
const ignoredDirectories = new Set(['node_modules', 'dist', '__tests__', '__integration__'])
const directKeyCreation = /\bcreateApiKey\s*\(/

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

  it('goes through a command, so that every new key is recorded', () => {
    const offenders = routeFiles
      .filter((file) => directKeyCreation.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(repoRoot, file).split(path.sep).join('/'))
    expect(offenders).toEqual([])
  })
})
