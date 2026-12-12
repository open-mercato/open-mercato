import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildPackage } from '../../scripts/build-package.mjs'

await buildPackage(dirname(fileURLToPath(import.meta.url)), {
  name: 'enterprise-backup-storage-azure-blob',
  entryPoints: 'src/**/*.ts',
  target: 'node22',
})
