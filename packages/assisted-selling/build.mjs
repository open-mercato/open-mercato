import { glob } from 'glob'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildPackage } from '../../scripts/build-package.mjs'

const packageDir = dirname(fileURLToPath(import.meta.url))
const distDir = join(packageDir, 'dist')
const watch = process.argv.includes('--watch')

function resolveGeneratedImport(importPath, fileDir) {
  const targetPath = importPath.startsWith('entities/')
    ? join(distDir, 'generated', importPath, 'index.js')
    : join(distDir, 'generated', importPath + '.js')
  const rel = relative(fileDir, targetPath).replace(/\\/g, '/')
  return rel.startsWith('.') ? rel : './' + rel
}

const rewriteOptions = { resolveGeneratedImport }

await buildPackage(packageDir, {
  name: 'assisted-selling',
  clearDist: true,
  copyJson: true,
  copyJsonIgnore: ['**/i18n/**'],
  rewriteOptions,
  watch,
})

if (!watch) {
  const generatedEntryPoints = await glob('generated/**/*.{ts,tsx}', {
    cwd: packageDir,
    ignore: ['**/__tests__/**', '**/*.test.ts', '**/*.test.tsx'],
    absolute: true,
  })
  if (generatedEntryPoints.length > 0) {
    await buildPackage(packageDir, {
      name: 'assisted-selling:generated',
      entryPoints: generatedEntryPoints,
      outbase: 'generated',
      outdir: 'dist/generated',
      clearDist: true,
      rewriteOptions,
    })
  }
}
