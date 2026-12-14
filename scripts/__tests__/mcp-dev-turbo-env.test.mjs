import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

test('Turbo forwards the MCP dev key only through task-local passthrough', () => {
  const { globalEnv, globalPassThroughEnv, tasks } = JSON.parse(
    readFileSync(new URL('../../turbo.json', import.meta.url), 'utf8'),
  )
  const key = 'OPEN_MERCATO_API_KEY'
  assert.deepEqual(tasks['mcp:dev'].passThroughEnv, [key])
  assert.ok(!globalEnv?.includes(key))
  assert.ok(!globalPassThroughEnv?.includes(key))

  for (const [name, task] of Object.entries(tasks)) {
    assert.ok(!task.env?.includes(key), `${name} must exclude the API key from its hash`)
    if (name !== 'mcp:dev') {
      assert.ok(!task.passThroughEnv?.includes(key), `${name} must exclude the MCP dev API key`)
    }
  }
})
