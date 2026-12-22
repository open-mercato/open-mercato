/**
 * Fails when browser code reports errors through `getTelemetryRuntime()?.reportError(...)`.
 * The browser registers no telemetry runtime, so such a call silently drops the error;
 * client code must use `reportTelemetryError` (see
 * `apps/docs/docs/framework/runtime/error-reporting.mdx`).
 *
 * A file counts as browser code when it carries a `'use client'` directive, including one
 * inside a scaffold template string. Helpers without the directive are not detected.
 *
 * Usage: node scripts/check-client-telemetry.mjs [rootDir]
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist', '.next', '.mercato', 'generated', '__tests__', '__mocks__'])
const SOURCE_FILE_PATTERN = /\.tsx?$/
const CLIENT_DIRECTIVE_PATTERN = /^['"]use client['"]|`['"]use client['"]/m
const RUNTIME_REPORT_PATTERN = /getTelemetryRuntime\(\)\s*\??\.\s*reportError\b/g

function listSourceFiles(directory) {
  if (!fs.existsSync(directory)) return []
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name)
    if (entry.isDirectory()) return SKIPPED_DIRECTORIES.has(entry.name) ? [] : listSourceFiles(entryPath)
    return SOURCE_FILE_PATTERN.test(entry.name) ? [entryPath] : []
  })
}

function listSourceRoots(rootDir) {
  const workspaceRoots = ['apps', 'packages'].flatMap((group) => {
    const groupPath = path.join(rootDir, group)
    if (!fs.existsSync(groupPath)) return []
    return fs.readdirSync(groupPath).map((name) => path.join(groupPath, name, 'src'))
  })
  return [...workspaceRoots, path.join(rootDir, 'packages', 'create-app', 'template', 'src')]
}

export function findClientRuntimeReports(rootDir) {
  return listSourceRoots(rootDir)
    .flatMap(listSourceFiles)
    .flatMap((file) => {
      const source = fs.readFileSync(file, 'utf8')
      if (!CLIENT_DIRECTIVE_PATTERN.test(source)) return []
      return Array.from(source.matchAll(RUNTIME_REPORT_PATTERN), (match) => ({
        file: path.relative(rootDir, file).split(path.sep).join('/'),
        line: source.slice(0, match.index).split('\n').length,
      }))
    })
}

function main() {
  const rootDir = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'))
  const findings = findClientRuntimeReports(rootDir)
  if (findings.length === 0) {
    console.log('No client-side getTelemetryRuntime()?.reportError calls found.')
    return
  }
  for (const finding of findings) console.error(`${finding.file}:${finding.line}`)
  console.error(
    `${findings.length} client-side getTelemetryRuntime()?.reportError call(s). They do nothing in the browser — use reportTelemetryError from @open-mercato/shared/lib/telemetry/runtime.`,
  )
  process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
