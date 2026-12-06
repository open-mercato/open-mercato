import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../check-client-telemetry.mjs', import.meta.url))
const brokenCall = "getTelemetryRuntime()?.reportError(error, { module: 'ui' })\n"

function runOn(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'client-telemetry-'))
  try {
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
      fs.writeFileSync(path.join(root, file), content)
    }
    return spawnSync(process.execPath, [script, root], { encoding: 'utf8' })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

test('fails on a client file, a scaffold template and the create-app template', () => {
  const result = runOn({
    'packages/ui/src/Widget.tsx': `"use client"\n${brokenCall}`,
    'packages/cli/src/templates/page.ts': `export const page = \`'use client'\n${brokenCall}\`\n`,
    'packages/create-app/template/src/Bootstrap.tsx': `// banner\n'use client'\n${brokenCall}`,
  })

  assert.equal(result.status, 1)
  assert.match(result.stderr, /packages\/ui\/src\/Widget\.tsx:2/)
  assert.match(result.stderr, /packages\/cli\/src\/templates\/page\.ts:2/)
  assert.match(result.stderr, /packages\/create-app\/template\/src\/Bootstrap\.tsx:3/)
})

test('passes server calls, tests and client files that use reportTelemetryError', () => {
  const result = runOn({
    'packages/core/src/service.ts': brokenCall,
    'packages/core/src/__tests__/widget.test.tsx': `'use client'\n${brokenCall}`,
    'apps/mercato/src/Widget.tsx': "'use client'\nreportTelemetryError(error)\n",
  })

  assert.equal(result.status, 0, result.stderr)
})
