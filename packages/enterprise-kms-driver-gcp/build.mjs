import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildPackage } from '../../scripts/build-package.mjs'

await buildPackage(dirname(fileURLToPath(import.meta.url)), {
  name: 'enterprise-kms-driver-gcp',
  entryPoints: 'src/**/*.ts',
  target: 'node22',
})
