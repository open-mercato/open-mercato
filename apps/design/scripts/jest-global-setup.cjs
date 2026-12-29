const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

/**
 * Ensures `src/generated/registry-manifest.json` exists before Jest parses test
 * suites that import it (e.g. when `run-related-unit-tests.mts` invokes Jest
 * directly without running `apps/design`'s npm `test` wrapper script).
 */
module.exports = async function ensureDesignRegistryManifest() {
  const appRoot = path.resolve(__dirname, '..')
  const manifestPath = path.join(appRoot, 'src', 'generated', 'registry-manifest.json')
  if (fs.existsSync(manifestPath)) return
  execFileSync(process.execPath, [path.join(appRoot, 'scripts', 'generate-registry.mjs')], {
    cwd: appRoot,
    stdio: 'inherit',
  })
}
