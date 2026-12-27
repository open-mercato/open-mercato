import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const entrypointPath = path.join(repoRoot, 'docker/opencode/entrypoint.sh')

function runEntrypoint(env = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-entrypoint-'))
  const binDir = path.join(tempDir, 'bin')
  const configDir = path.join(tempDir, 'config')
  fs.mkdirSync(binDir, { recursive: true })
  fs.mkdirSync(configDir, { recursive: true })
  fs.writeFileSync(path.join(binDir, 'opencode'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })

  const result = spawnSync('bash', [entrypointPath], {
    env: {
      ...process.env,
      PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
      OPENCODE_CONFIG_DIR: configDir,
      OPENCODE_SERVER_PASSWORD: 'test-only-opencode-password',
      OPENCODE_PASSWORD: '',
      OPENROUTER_BASE_URL: '',
      ...env,
    },
    encoding: 'utf8',
  })

  const configPath = path.join(configDir, 'opencode.jsonc')
  const config = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : null

  fs.rmSync(tempDir, { recursive: true, force: true })

  return { config, result }
}

test('opencode entrypoint writes OpenRouter baseURL option when configured', () => {
  const { config, result } = runEntrypoint({
    OM_AI_PROVIDER: 'openrouter',
    OM_AI_MODEL: 'meta-llama/llama-3.3-70b-instruct',
    OPENROUTER_BASE_URL: 'https://openrouter-proxy.example.com/v1',
  })

  assert.equal(result.status, 0, result.stderr)
  assert.equal(config.model, 'openrouter/meta-llama/llama-3.3-70b-instruct')
  assert.deepEqual(config.provider.openrouter.models, {
    'meta-llama/llama-3.3-70b-instruct': {},
  })
  assert.equal(config.provider.openrouter.options.baseURL, 'https://openrouter-proxy.example.com/v1')
})

test('opencode entrypoint omits OpenRouter baseURL option when unset', () => {
  const { config, result } = runEntrypoint({
    OM_AI_PROVIDER: 'openrouter',
    OM_AI_MODEL: 'openrouter/meta-llama/llama-3.3-70b-instruct',
  })

  assert.equal(result.status, 0, result.stderr)
  assert.equal(config.model, 'openrouter/meta-llama/llama-3.3-70b-instruct')
  assert.deepEqual(config.provider.openrouter.models, {
    'meta-llama/llama-3.3-70b-instruct': {},
  })
  assert.equal(config.provider.openrouter.options, undefined)
})

const nativeEgressAndDelegationTools = ['webfetch', 'websearch', 'codesearch', 'list', 'task']
const fileTools = ['read', 'write', 'edit', 'patch']
const lockedDefaultAgentPermission = {
  read: 'deny',
  edit: 'deny',
  external_directory: 'deny',
  task: 'deny',
  webfetch: 'deny',
  websearch: 'deny',
}

test('OpenCode entrypoint disables native web egress, listing and task delegation', () => {
  const { config, result } = runEntrypoint({ OM_OPENCODE_FILES_ENABLED: '' })

  assert.equal(result.status, 0, result.stderr)
  for (const tool of nativeEgressAndDelegationTools) {
    assert.equal(config.tools[tool], false, `tools.${tool}`)
  }
  for (const tool of fileTools) {
    assert.equal(config.tools[tool], false, `tools.${tool}`)
  }
  assert.equal(config.permission.webfetch, 'deny')
  assert.equal(config.permission.websearch, 'deny')
  assert.deepEqual(config.permission.bash, { '*': 'deny' })
  assert.deepEqual(config.agent.build.permission, lockedDefaultAgentPermission)
})

test('OpenCode entrypoint keeps file tools for file agents but never for the default chat agent', () => {
  const { config, result } = runEntrypoint({ OM_OPENCODE_FILES_ENABLED: 'true' })

  assert.equal(result.status, 0, result.stderr)
  for (const tool of fileTools) {
    assert.equal(config.tools[tool], true, `tools.${tool}`)
  }
  for (const tool of nativeEgressAndDelegationTools) {
    assert.equal(config.tools[tool], false, `tools.${tool}`)
  }
  assert.equal(config.permission.webfetch, 'deny')
  assert.deepEqual(config.agent.build.permission, lockedDefaultAgentPermission)
  assert.deepEqual(Object.keys(config.agent), ['build'])
})

test('OpenCode example config mirrors the generated tool lockdown', () => {
  const example = JSON.parse(fs.readFileSync(path.join(repoRoot, 'docker/opencode/opencode.jsonc.example'), 'utf8'))

  for (const tool of [...nativeEgressAndDelegationTools, ...fileTools]) {
    assert.equal(example.tools[tool], false, `tools.${tool}`)
  }
  assert.equal(example.permission.webfetch, 'deny')
  assert.equal(example.permission.websearch, 'deny')
  assert.deepEqual(example.agent.build.permission, lockedDefaultAgentPermission)
})

test('create-app template ships the same OpenCode entrypoint and example config', () => {
  const templateDir = path.join(repoRoot, 'packages/create-app/template/docker/opencode')
  for (const file of ['entrypoint.sh', 'opencode.jsonc.example']) {
    assert.equal(
      fs.readFileSync(path.join(templateDir, file), 'utf8'),
      fs.readFileSync(path.join(repoRoot, 'docker/opencode', file), 'utf8'),
      file,
    )
  }
})

test('standalone MCP provisions the shared file like the monorepo from the generated app root', () => {
  const script = 'docker/scripts/mcp-entrypoint.sh'
  const repository = fs.readFileSync(path.join(repoRoot, script), 'utf8')
  const standalone = fs.readFileSync(path.join(repoRoot, 'packages/create-app/template', script), 'utf8')

  // Standalone images put package.json and the CLI wrapper directly under /app.
  assert.match(standalone, /^\s*cd \/app \|\|/m)
  assert.equal(standalone, repository.replace('cd /app/apps/mercato ', 'cd /app '))
})

for (const variant of ['fullapp', 'fullapp.dev']) {
  test(variant + ' grants the OpenCode reader the MCP file group in both layouts', () => {
    for (const [prefix, script] of [
      ['starters/docker/compose', 'docker/scripts/mcp-entrypoint.sh'],
      ['packages/create-app/template/docker-compose', 'packages/create-app/template/docker/scripts/mcp-entrypoint.sh'],
    ]) {
      const file = prefix + '.' + variant + '.yml'
      const { mcp, opencode } = parse(fs.readFileSync(path.join(repoRoot, file), 'utf8'), { merge: true }).services
      const writer = fs.readFileSync(path.join(repoRoot, script), 'utf8')
      const group = writer.match(/chgrp (\d+) "\$KEY_FILE"/)?.[1]
      assert.ok(group, script)
      assert.match(writer, /chmod 0640 "\$KEY_FILE"/)
      assert.ok(opencode.group_add?.map(String).includes(group), file)
      assert.ok(opencode.volumes.includes('mcp_shared:/run/mcp-shared:ro'), file)
      assert.ok(mcp.volumes.includes('mcp_shared:/run/mcp-shared'), file)
      assert.equal(mcp.environment.MCP_SERVER_API_KEY_FILE, '/run/mcp-shared/mcp-api-key')
      assert.equal(opencode.environment.MCP_SERVER_API_KEY_FILE, mcp.environment.MCP_SERVER_API_KEY_FILE)
    }
  })
}

test('OpenCode entrypoint rejects empty credentials before configuring or starting the server', () => {
  const { config, result } = runEntrypoint({ OPENCODE_SERVER_PASSWORD: ' ' })

  assert.equal(result.status, 1)
  assert.match(result.stderr, /Set OPENCODE_PASSWORD/)
  assert.equal(config, null)
})
