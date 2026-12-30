import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAgentFilesExtension } from '../lib/generators/extensions/agent-files'
import type { ModuleScanContext } from '../lib/generators/extension'

/**
 * Build a throwaway repo root carrying the `apps` + `packages` sentinels the
 * extension uses to locate the repo, plus a module `agents/` tree under the
 * app base. Returns the paths the extension's fs side effect targets.
 */
function makeRepo(): {
  root: string
  appBase: string
  pkgBase: string
  manifestPath: string
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-files-repo-'))
  fs.mkdirSync(path.join(root, 'apps'), { recursive: true })
  fs.mkdirSync(path.join(root, 'packages'), { recursive: true })
  const appBase = path.join(root, 'apps', 'mercato', 'src', 'modules', 'agent_examples')
  const pkgBase = path.join(root, 'packages', 'core', 'src', 'modules', '__none__')
  fs.mkdirSync(appBase, { recursive: true })
  fs.mkdirSync(pkgBase, { recursive: true })
  return {
    root,
    appBase,
    pkgBase,
    manifestPath: path.join(
      root,
      'packages',
      'enterprise',
      'src',
      'modules',
      'agent_orchestrator',
      'generated',
      'file-agents.generated.ts',
    ),
  }
}

function writeAgent(
  agentDir: string,
  files: { claude: string; outcome: string },
): void {
  fs.mkdirSync(agentDir, { recursive: true })
  fs.writeFileSync(path.join(agentDir, 'AGENT.md'), files.claude, 'utf8')
  fs.writeFileSync(path.join(agentDir, 'OUTCOME.md'), files.outcome, 'utf8')
}

const PRIMARY_CLAUDE = [
  '---',
  'id: deals.health_check',
  'label: Deal health check',
  'description: Assess a deal and propose the next stage.',
  'subAgents: [deals.activity_scan]',
  '---',
  'You assess deal health.',
].join('\n')

const PRIMARY_OUTCOME = [
  '---',
  'kind: proposal',
  '---',
  '```json',
  JSON.stringify({
    type: 'object',
    required: ['rationale'],
    properties: { rationale: { type: 'string', minLength: 1 } },
  }),
  '```',
].join('\n')

const SUB_CLAUDE = [
  '---',
  'id: deals.activity_scan',
  'label: Activity scan',
  'description: Scan recent deal activity.',
  '---',
  'You scan activity.',
].join('\n')

const SUB_OUTCOME = [
  '---',
  'kind: research',
  '---',
  '```json',
  JSON.stringify({
    type: 'object',
    required: ['momentum'],
    properties: { momentum: { type: 'string', minLength: 1 } },
  }),
  '```',
].join('\n')

function makeCtx(repo: ReturnType<typeof makeRepo>, moduleId: string): ModuleScanContext {
  return {
    moduleId,
    roots: { appBase: repo.appBase, pkgBase: repo.pkgBase },
    imps: {} as ModuleScanContext['imps'],
    importIdRef: { value: 0 },
    sharedImports: [],
    resolveModuleFile: (() => null) as unknown as ModuleScanContext['resolveModuleFile'],
    resolveFirstModuleFile: (() => null) as unknown as ModuleScanContext['resolveFirstModuleFile'],
    processStandaloneConfig: () => null,
    sanitizeGeneratedModuleSpecifier: (importPath: string) => importPath,
  }
}

describe('agent-files generator (Phase 4 sub-agents)', () => {
  const created: string[] = []
  afterAll(() => {
    for (const root of created) fs.rmSync(root, { recursive: true, force: true })
  })

  it('nests the sub-agent descriptor in the manifest without writing docker/opencode artifacts', () => {
    const repo = makeRepo()
    created.push(repo.root)
    const agentDir = path.join(repo.appBase, 'agents', 'deals_health_check')
    writeAgent(agentDir, { claude: PRIMARY_CLAUDE, outcome: PRIMARY_OUTCOME })
    writeAgent(path.join(agentDir, 'sub-agents', 'activity_scan'), {
      claude: SUB_CLAUDE,
      outcome: SUB_OUTCOME,
    })

    const extension = createAgentFilesExtension()
    extension.scanModule(makeCtx(repo, 'agent_examples'))
    extension.generateOutput()

    // Manifest carries the sub-agent as a nested descriptor and no OpenCode fields.
    const manifest = fs.readFileSync(repo.manifestPath, 'utf8')
    expect(manifest).toContain('deals.health_check')
    expect(manifest).toContain('subAgentDescriptors')
    expect(manifest).toContain('deals.activity_scan')
    expect(manifest).not.toContain('openCodeAgentName')
    expect(fs.existsSync(path.join(repo.root, 'docker', 'opencode'))).toBe(false)
  })

  it('fails generation when a sub-agent is proposal (only the primary proposes)', () => {
    const repo = makeRepo()
    created.push(repo.root)
    const agentDir = path.join(repo.appBase, 'agents', 'deals_health_check')
    writeAgent(agentDir, { claude: PRIMARY_CLAUDE, outcome: PRIMARY_OUTCOME })
    writeAgent(path.join(agentDir, 'sub-agents', 'bad'), {
      claude: SUB_CLAUDE,
      // proposal sub-agent — must be rejected
      outcome: PRIMARY_OUTCOME,
    })

    const extension = createAgentFilesExtension()
    expect(() => extension.scanModule(makeCtx(repo, 'agent_examples'))).toThrow(/research/i)
  })

  it('fails generation when a sub-agent declares its own subAgents (depth cap = 1)', () => {
    const repo = makeRepo()
    created.push(repo.root)
    const agentDir = path.join(repo.appBase, 'agents', 'deals_health_check')
    writeAgent(agentDir, { claude: PRIMARY_CLAUDE, outcome: PRIMARY_OUTCOME })
    writeAgent(path.join(agentDir, 'sub-agents', 'nested'), {
      claude: [
        '---',
        'id: deals.nested',
        'label: Nested',
        'description: Nested sub-agent.',
        'subAgents: [deals.deeper]',
        '---',
        'body',
      ].join('\n'),
      outcome: SUB_OUTCOME,
    })

    const extension = createAgentFilesExtension()
    expect(() => extension.scanModule(makeCtx(repo, 'agent_examples'))).toThrow(/depth cap/i)
  })

  it('fails generation when a sub-agent declares truthy files', () => {
    const repo = makeRepo()
    created.push(repo.root)
    const agentDir = path.join(repo.appBase, 'agents', 'deals_health_check')
    writeAgent(agentDir, { claude: PRIMARY_CLAUDE, outcome: PRIMARY_OUTCOME })
    writeAgent(path.join(agentDir, 'sub-agents', 'with_files'), {
      claude: [
        '---',
        'id: deals.with_files',
        'label: With files',
        'description: Sub-agent with unsupported files flag.',
        'files: true',
        '---',
        'body',
      ].join('\n'),
      outcome: SUB_OUTCOME,
    })

    const extension = createAgentFilesExtension()
    expect(() => extension.scanModule(makeCtx(repo, 'agent_examples'))).toThrow(/unsupported AGENT\.md.*"files"/i)
  })

  it('fails generation when a sub-agent declares kind: artifact', () => {
    const repo = makeRepo()
    created.push(repo.root)
    const agentDir = path.join(repo.appBase, 'agents', 'deals_health_check')
    writeAgent(agentDir, { claude: PRIMARY_CLAUDE, outcome: PRIMARY_OUTCOME })
    writeAgent(path.join(agentDir, 'sub-agents', 'artifact_sub'), {
      claude: SUB_CLAUDE,
      outcome: ['---', 'kind: artifact', '---', 'Produces files.'].join('\n'),
    })

    const extension = createAgentFilesExtension()
    expect(() => extension.scanModule(makeCtx(repo, 'agent_examples'))).toThrow(/kind: artifact/i)
  })

  it('emits acceptedMediaTypes on FileAgentDescriptor and rejects invalid media types', () => {
    const repo = makeRepo()
    created.push(repo.root)
    const agentDir = path.join(repo.appBase, 'agents', 'docs_reader')
    writeAgent(agentDir, {
      claude: [
        '---',
        'id: docs.reader',
        'label: Docs reader',
        'description: Reads PDFs and text files.',
        'acceptedMediaTypes: [pdf, file, pdf]',
        '---',
        'Analyze attached documents.',
      ].join('\n'),
      outcome: SUB_OUTCOME,
    })

    const extension = createAgentFilesExtension()
    extension.scanModule(makeCtx(repo, 'agent_examples'))
    extension.generateOutput()

    const manifest = fs.readFileSync(repo.manifestPath, 'utf8')
    expect(manifest).toContain('acceptedMediaTypes: ["pdf","file"]')

    const badRepo = makeRepo()
    created.push(badRepo.root)
    writeAgent(path.join(badRepo.appBase, 'agents', 'bad_media'), {
      claude: [
        '---',
        'id: docs.bad_media',
        'label: Bad media',
        'description: Invalid media type.',
        'acceptedMediaTypes: [audio]',
        '---',
        'body',
      ].join('\n'),
      outcome: SUB_OUTCOME,
    })
    const badExt = createAgentFilesExtension()
    expect(() => badExt.scanModule(makeCtx(badRepo, 'agent_examples'))).toThrow(/acceptedMediaTypes/i)
  })

  it('emits validated modelSettings from AGENT.md frontmatter and rejects providerOptions or invalid values', () => {
    const repo = makeRepo()
    created.push(repo.root)
    writeAgent(path.join(repo.appBase, 'agents', 'with_model_settings'), {
      claude: [
        '---',
        'id: deals.tuned',
        'label: Tuned deal check',
        'description: Uses explicit modelSettings.',
        'modelSettings:',
        '  temperature: 0.2',
        '  maxOutputTokens: 4096',
        '  reasoningEffort: medium',
        '  stopSequences: ["Ticket #123", "END, NOW", "DONE"] # trailing YAML comment',
        '---',
        'Assess deal.',
      ].join('\n'),
      outcome: SUB_OUTCOME,
    })

    const extension = createAgentFilesExtension()
    extension.scanModule(makeCtx(repo, 'agent_examples'))
    extension.generateOutput()

    const manifest = fs.readFileSync(repo.manifestPath, 'utf8')
    expect(manifest).toContain(
      'modelSettings: {"temperature":0.2,"maxOutputTokens":4096,"stopSequences":["Ticket #123","END, NOW","DONE"],"reasoningEffort":"medium"}',
    )

    const singleQuotedRepo = makeRepo()
    created.push(singleQuotedRepo.root)
    writeAgent(path.join(singleQuotedRepo.appBase, 'agents', 'single_quoted_hash'), {
      claude: [
        '---',
        'id: deals.hash_single',
        'label: Single quoted hash',
        'description: Uses single-quoted stop sequence with # and trailing comment.',
        'modelSettings:',
        "  stopSequences: ['Ticket #123', 'Ref #456'] # trailing YAML comment",
        '---',
        'Assess deal.',
      ].join('\n'),
      outcome: SUB_OUTCOME,
    })
    const singleQuotedExt = createAgentFilesExtension()
    singleQuotedExt.scanModule(makeCtx(singleQuotedRepo, 'agent_examples'))
    singleQuotedExt.generateOutput()
    expect(fs.readFileSync(singleQuotedRepo.manifestPath, 'utf8')).toContain(
      'modelSettings: {"stopSequences":["Ticket #123","Ref #456"]}',
    )

    const badRepo = makeRepo()
    created.push(badRepo.root)
    writeAgent(path.join(badRepo.appBase, 'agents', 'bad_settings'), {
      claude: [
        '---',
        'id: deals.bad_settings',
        'label: Bad settings',
        'description: Uses forbidden providerOptions.',
        'modelSettings: {"providerOptions": {"openai": {"user": "x"}}}',
        '---',
        'body',
      ].join('\n'),
      outcome: SUB_OUTCOME,
    })
    const badExt = createAgentFilesExtension()
    expect(() => badExt.scanModule(makeCtx(badRepo, 'agent_examples'))).toThrow(/invalid modelSettings/i)

    const emptyStopRepo = makeRepo()
    created.push(emptyStopRepo.root)
    writeAgent(path.join(emptyStopRepo.appBase, 'agents', 'empty_stop'), {
      claude: [
        '---',
        'id: deals.empty_stop',
        'label: Empty stop sequence',
        'description: Uses empty stop sequence.',
        'modelSettings:',
        '  stopSequences: ["END", ""]',
        '---',
        'body',
      ].join('\n'),
      outcome: SUB_OUTCOME,
    })
    const emptyStopExt = createAgentFilesExtension()
    expect(() => emptyStopExt.scanModule(makeCtx(emptyStopRepo, 'agent_examples'))).toThrow(/invalid modelSettings/i)
  })
})
