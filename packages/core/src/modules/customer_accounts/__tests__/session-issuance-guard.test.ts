import fs from 'node:fs'
import path from 'node:path'

const repoRoot = path.resolve(__dirname, '../../../../../..')
const packagesRoot = path.join(repoRoot, 'packages')
const allowedFiles = new Set([
  'packages/core/src/modules/customer_accounts/lib/sessionIssuance.ts',
  'packages/core/src/modules/customer_accounts/services/customerSessionService.ts',
])
const skippedDirectories = new Set(['node_modules', 'dist', '__tests__', '__integration__', '.next', '.turbo'])
const sourceExtension = /\.(ts|tsx)$/
const testFile = /\.(test|spec)\.(ts|tsx)$/
const createSessionCall = /customerSessionService\s*\.\s*createSession\s*\(/

function collectSourceFiles(directory: string, files: string[] = []): string[] {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!skippedDirectories.has(entry.name)) collectSourceFiles(path.join(directory, entry.name), files)
      continue
    }
    if (sourceExtension.test(entry.name) && !testFile.test(entry.name)) files.push(path.join(directory, entry.name))
  }
  return files
}

function collectPackageSources(): string[] {
  return fs
    .readdirSync(packagesRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(packagesRoot, entry.name, 'src'))
    .filter((srcDir) => fs.existsSync(srcDir))
    .flatMap((srcDir) => collectSourceFiles(srcDir))
}

describe('customer session issuance guard', () => {
  it('scans a non-trivial set of source files', () => {
    expect(collectPackageSources().length).toBeGreaterThan(100)
  })

  it('only calls customerSessionService.createSession from the session issuance helper', () => {
    const offenders = collectPackageSources()
      .map((file) => path.relative(repoRoot, file).split(path.sep).join('/'))
      .filter((relative) => !allowedFiles.has(relative))
      .filter((relative) => createSessionCall.test(fs.readFileSync(path.join(repoRoot, relative), 'utf8')))
    expect(offenders).toEqual([])
  })

  it('keeps the helper as a real call site', () => {
    const helper = fs.readFileSync(path.join(repoRoot, 'packages/core/src/modules/customer_accounts/lib/sessionIssuance.ts'), 'utf8')
    expect(createSessionCall.test(helper)).toBe(true)
  })
})
