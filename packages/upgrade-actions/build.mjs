import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildPackage } from '../../scripts/build-package.mjs'

await buildPackage(dirname(fileURLToPath(import.meta.url)), {
  name: 'upgrade-actions',
  clearDist: true,
  copyJson: true,
  watch: process.argv.includes('--watch'),
})
