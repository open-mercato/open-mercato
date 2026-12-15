import { buildPackage } from '../../scripts/build-package.mjs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
await buildPackage(__dirname, { packageName: 'kms-driver-openbao' })
