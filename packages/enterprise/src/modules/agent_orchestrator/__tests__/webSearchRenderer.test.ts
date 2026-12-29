import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadFileAgentDir } from '../lib/sdk/defineFileAgent'
import { buildFileAgentAiDefinition } from '../lib/sdk/fileAgentNative'

/**
 * Regression guard for web egress tools on file-defined agents:
 * `web_search` and `web_fetch` ride the declared tool allowlist on the native
 * file-agent definition while keeping the propose-only read-only gate intact.
 */
function makeAgentDir(files: { agentMd: string; outcome: string }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-agent-'))
  fs.writeFileSync(path.join(dir, 'AGENT.md'), files.agentMd, 'utf8')
  fs.writeFileSync(path.join(dir, 'OUTCOME.md'), files.outcome, 'utf8')
  return dir
}

const AGENT_MD = [
  '---',
  'id: deals.web_researcher',
  'label: Deal web researcher',
  'description: Research a company on the public web.',
  'tools: [agent_orchestrator.web_search, agent_orchestrator.web_fetch]',
  '---',
  'You research a company on the public web.',
].join('\n')

const OUTCOME = [
  '---',
  'kind: research',
  '---',
  '```json',
  JSON.stringify({
    type: 'object',
    required: ['summary'],
    properties: { summary: { type: 'string', minLength: 1 } },
  }),
  '```',
].join('\n')

describe('file-agent loader — web egress tools', () => {
  it('loads web_search/web_fetch into the native file-agent allowlist', () => {
    const dir = makeAgentDir({ agentMd: AGENT_MD, outcome: OUTCOME })
    const loaded = loadFileAgentDir(dir)
    expect(loaded).not.toBeNull()
    expect(loaded!.entry.runtime).toBe('native')
    expect(loaded!.entry.tools).toEqual(['agent_orchestrator.web_search', 'agent_orchestrator.web_fetch'])
    const definition = buildFileAgentAiDefinition(loaded!.entry, [])
    expect(definition.allowedTools).toEqual(['agent_orchestrator.web_search', 'agent_orchestrator.web_fetch'])
  })

  it('keeps the propose-only read-only gate intact when web tools are declared', () => {
    const dir = makeAgentDir({ agentMd: AGENT_MD, outcome: OUTCOME })
    const loaded = loadFileAgentDir(dir)!
    const definition = buildFileAgentAiDefinition(loaded.entry, [])
    expect(definition.readOnly).toBe(true)
    expect(definition.mutationPolicy).toBe('read-only')
    expect(definition.executionMode).toBe('object')
  })
})
