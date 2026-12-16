import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'
import { buildPackage } from '../../scripts/build-package.mjs'

const packageDir = dirname(fileURLToPath(import.meta.url))

await buildPackage(packageDir, {
  name: 'enterprise-rate-limit-cloudflare-durable-objects',
  entryPoints: 'src/**/*.ts',
})

// Pre-bundle the self-contained Cloudflare Companion Worker ESM artifact
await esbuild.build({
  entryPoints: [join(packageDir, 'worker/index.ts')],
  outfile: join(packageDir, 'dist/worker/index.js'),
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  mainFields: ['module', 'main'],
  conditions: ['worker', 'workerd', 'browser', 'module'],
  sourcemap: true,
})
console.log('[build:enterprise-rate-limit-cloudflare-durable-objects] bundled dist/worker/index.js')
