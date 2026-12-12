import { copyFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildPackage } from '../../scripts/build-package.mjs'

await buildPackage(dirname(fileURLToPath(import.meta.url)), {
  name: 'upgrade-actions',
  clearDist: true,
  extraIgnore: ['**/__integration__/**'],
  copyJsonIgnore: ['**/__integration__/**'],
  copyJson: true,
  async afterBuild({ packageDir, outdir }) {
    const moduleMigrations = 'modules/upgrade_actions/migrations'
    const snapshot = '.snapshot-open-mercato.json'
    const target = join(outdir, moduleMigrations)
    await mkdir(target, { recursive: true })
    await copyFile(join(packageDir, 'src', moduleMigrations, snapshot), join(target, snapshot))
  },
  watch: process.argv.includes('--watch'),
})
