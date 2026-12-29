import fs from 'node:fs'
import path from 'node:path'

/**
 * A reminder, not a style rule. The generated-view format is internal to the dashboards module. The day
 * something else starts to render or emit it, the format becomes a contract and the decision in
 * `.ai/specs/2026-11-18-agent-generated-ui-format-decision.md` has to be made first.
 */

const REPO_ROOT = path.resolve(__dirname, '../../../../../..')
const OWNER_DIR = path.join('packages', 'core', 'src', 'modules', 'dashboards')
const DECISION_NOTE = '.ai/specs/2026-11-18-agent-generated-ui-format-decision.md'
const SOURCE_ROOTS = ['packages', 'apps']
const SKIPPED_DIRS = new Set(['node_modules', 'dist', '.next', '.mercato', '.turbo', 'coverage', 'template'])
const FORMAT_IMPORT = /from\s+['"](?:@json-render\/[^'"]+|[^'"]*modules\/dashboards\/lib\/generative[^'"]*|@a2ui[^'"]*)['"]/
const UI_FORMAT_PACKAGE = /^(?:@json-render\/|@a2ui)/

function sourceFiles(dir: string, found: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) sourceFiles(path.join(dir, entry.name), found)
    } else if (/\.(?:ts|tsx|mts|mjs)$/.test(entry.name)) {
      found.push(path.join(dir, entry.name))
    }
  }
  return found
}

function workspaceManifests(): string[] {
  return SOURCE_ROOTS.flatMap((root) => {
    const base = path.join(REPO_ROOT, root)
    if (!fs.existsSync(base)) return []
    return fs.readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(base, entry.name, 'package.json'))
      .filter((file) => fs.existsSync(file))
  })
}

const hint = (what: string[]) => [
  'The generated-view format is leaving the dashboards module:',
  ...what.map((item) => `  - ${item}`),
  `Read ${DECISION_NOTE} and decide between freezing our own format as a contract and adopting A2UI`,
  'before going further. Update or remove this test in the same change as that decision.',
].join('\n')

describe('generated-view format stays inside the dashboards module', () => {
  it('is not imported by any other module or package', () => {
    const offenders: string[] = []
    for (const root of SOURCE_ROOTS) {
      const base = path.join(REPO_ROOT, root)
      if (!fs.existsSync(base)) continue
      for (const workspace of fs.readdirSync(base, { withFileTypes: true })) {
        const src = path.join(base, workspace.name, 'src')
        if (!workspace.isDirectory() || !fs.existsSync(src)) continue
        for (const file of sourceFiles(src)) {
          const relative = path.relative(REPO_ROOT, file)
          if (relative.startsWith(OWNER_DIR + path.sep)) continue
          if (FORMAT_IMPORT.test(fs.readFileSync(file, 'utf8'))) offenders.push(relative)
        }
      }
    }
    if (offenders.length > 0) throw new Error(hint(offenders))
  })

  it('is the only place that depends on a generated-interface library', () => {
    const offenders: string[] = []
    for (const manifest of workspaceManifests()) {
      const relative = path.relative(REPO_ROOT, manifest)
      if (relative === path.join('packages', 'core', 'package.json')) continue
      const parsed = JSON.parse(fs.readFileSync(manifest, 'utf8')) as Record<string, Record<string, string> | undefined>
      const names = [...Object.keys(parsed.dependencies ?? {}), ...Object.keys(parsed.devDependencies ?? {}), ...Object.keys(parsed.peerDependencies ?? {})]
      const hits = names.filter((name) => UI_FORMAT_PACKAGE.test(name))
      if (hits.length > 0) offenders.push(`${relative}: ${hits.join(', ')}`)
    }
    if (offenders.length > 0) throw new Error(hint(offenders))
  })
})
