import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildPackage } from '../../scripts/build-package.mjs'

const packageDir = dirname(fileURLToPath(import.meta.url))

await buildPackage(packageDir, {
  name: 'cache-provider-ignite',
  entryPoints: 'src/**/*.ts',
  extraIgnore: ['src/**/*.d.ts'],
})
