import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { watchPackage } from '../../scripts/watch-package.mjs'

await watchPackage(dirname(fileURLToPath(import.meta.url)), {
  name: 'enterprise-rate-limit-google-memorystore',
  entryPoints: 'src/**/*.ts',
})
