import * as esbuild from 'esbuild'
import { glob } from 'glob'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))

const addJsExtension = {
  name: 'add-js-extension',
  setup(build) {
    build.onEnd((result) => {
      if (result.errors.length > 0) return
      const outputFiles = glob.sync('dist/**/*.js', {
        cwd: __dirname,
        absolute: true,
      })
      for (const file of outputFiles) {
        const fileDir = dirname(file)
        let content = readFileSync(file, 'utf-8')
        content = content.replace(
          /from\s+["'](\.[^"']+)["']/g,
          (match, path) => {
            if (path.endsWith('.js') || path.endsWith('.json')) return match
            const resolvedPath = join(fileDir, path)
            if (existsSync(resolvedPath) && existsSync(join(resolvedPath, 'index.js'))) {
              return `from "${path}/index.js"`
            }
            return `from "${path}.js"`
          },
        )
        content = content.replace(
          /import\s*\(\s*["'](\.[^"']+)["']\s*\)/g,
          (match, path) => {
            if (path.endsWith('.js') || path.endsWith('.json')) return match
            const resolvedPath = join(fileDir, path)
            if (existsSync(resolvedPath) && existsSync(join(resolvedPath, 'index.js'))) {
              return `import("${path}/index.js")`
            }
            return `import("${path}.js")`
          },
        )
        writeFileSync(file, content, 'utf-8')
      }
    })
  },
}

async function build() {
  const entryPoints = await glob('src/**/*.{ts,tsx}', {
    cwd: __dirname,
    absolute: true,
    ignore: ['**/__tests__/**', '**/*.test.ts', '**/*.test.tsx', '**/*.spec.ts', '**/__integration__/**'],
  })

  if (entryPoints.length === 0) {
    console.error('[build:enterprise-channel-google-calendar] No entry points found!')
    process.exit(1)
  }

  console.log(`[build:enterprise-channel-google-calendar] found ${entryPoints.length} entry points`)

  await esbuild.build({
    entryPoints,
    outdir: join(__dirname, 'dist'),
    outbase: join(__dirname, 'src'),
    format: 'esm',
    platform: 'node',
    target: 'node18',
    jsx: 'automatic',
    sourcemap: true,
    plugins: [addJsExtension],
  })

  console.log('[build:enterprise-channel-google-calendar] built successfully')
}

build().catch((err) => {
  console.error('[build:enterprise-channel-google-calendar] build failed:', err)
  process.exit(1)
})
