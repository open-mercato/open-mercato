import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

const repoRoot = join(__dirname, '..', '..', '..', '..', '..')
const budgetScript = join(repoRoot, 'scripts', 'check-storefront-ui-budget.mjs')

describe('storefront-ui size budget (storefront-ui spec §5)', () => {
  it('keeps the gzipped package code within 45 kB and imports only the fixed dependency list', () => {
    const output = execFileSync(process.execPath, [budgetScript], { cwd: repoRoot, encoding: 'utf8', stdio: 'pipe' })
    expect(output).toMatch(/storefront-ui own code: .* gzipped \(budget 45\.0 kB\)/)
  })
})
