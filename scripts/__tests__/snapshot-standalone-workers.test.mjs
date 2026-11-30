import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { parse } from 'yaml'

const workflow = parse(fs.readFileSync(new URL('../../.github/workflows/snapshot.yml', import.meta.url), 'utf8'))
const integration = Object.values(workflow.jobs).flatMap((job) => job.steps).find((step) => step.name === 'Run integration tests')

test('standalone Playwright processes opt into owned test database fixtures', () => {
  assert.equal(integration.env.OM_TEST_MODE, '1')
  assert.equal(integration.env.OM_INTEGRATION_TEST, 'true')
  assert.equal(integration.env.AUTO_SPAWN_WORKERS, 'false')
})

for (const exitCode of [0, 7]) {
  test(`standalone tests retain exit ${exitCode} and stop their outbox worker`, { timeout: 10000 }, async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'standalone-worker-'))
    let workerPid
    try {
      fs.mkdirSync(path.join(directory, 'scripts'))
      fs.mkdirSync(path.join(directory, 'bin'))
      fs.writeFileSync(path.join(directory, 'scripts/mercato-cli.mjs'), `
        import fs from 'node:fs'
        fs.writeFileSync(process.env.WORKER_PID_FILE, String(process.pid))
        setInterval(() => {}, 1000)
      `)
      fs.writeFileSync(path.join(directory, 'bin/yarn'), `#!/bin/bash
for attempt in $(seq 1 100); do
  if [ -s "$WORKER_PID_FILE" ]; then exit ${exitCode}; fi
  sleep 0.01
done
exit 99
`, { mode: 0o755 })
      const pidFile = path.join(directory, 'worker.pid')
      const child = spawn('bash', ['-e', '-c', integration.run], {
        cwd: directory,
        env: { ...process.env, OM_TEST_APP_ROOT: directory, WORKER_PID_FILE: pidFile, PATH: `${directory}/bin:${process.env.PATH}` },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const status = await new Promise((resolve, reject) => {
        child.once('error', reject)
        child.once('exit', resolve)
      })
      workerPid = Number(fs.readFileSync(pidFile, 'utf8'))
      assert.equal(status, exitCode)
      assert.throws(() => process.kill(workerPid, 0), { code: 'ESRCH' })
    } finally {
      if (workerPid) {
        try { process.kill(workerPid, 'SIGTERM') } catch {}
      }
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
}
