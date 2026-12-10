import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildPackage } from '../../scripts/build-package.mjs'

const packageDir = dirname(fileURLToPath(import.meta.url))

await buildPackage(packageDir, {
  name: 'search-token-provider-postgres',
  entryPoints: 'src/**/*.ts',
  target: 'node22',
  clearDist: true,
})
