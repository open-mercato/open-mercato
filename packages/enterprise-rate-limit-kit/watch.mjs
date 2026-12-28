import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { watchPackage } from '../../scripts/watch-package.mjs'

const packageDir = dirname(fileURLToPath(import.meta.url))

await watchPackage(packageDir, {
  name: 'enterprise-rate-limit-kit',
  entryPoints: 'src/**/*.ts',
})
