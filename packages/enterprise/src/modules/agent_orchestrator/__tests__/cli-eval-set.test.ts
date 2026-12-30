import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import type { EvalGateInput, EvalGateResult } from '../lib/eval/evalGate'
import { manifestFromFile, validateEvalSetFile, type EvalSetFile } from '../lib/eval/evalSetFile'
import { downgradeJudgeGateAssertions, readEvalSetFile } from '../lib/eval/evalSetFileIo'
import { parseEvalSetText, stringifyEvalSetFile } from '../lib/eval/evalSetYaml'
import {
  EVAL_SET_FORMAT,
  EVAL_SET_FORMAT_VERSION,
  EvalSetUnresolvedError,
  type EvalSetManifest,
} from '../lib/eval/manifest'

const mockRunEvalGate = jest.fn<Promise<EvalGateResult>, [unknown, EvalGateInput]>()
const mockResolveSnapshotPin = jest.fn<Promise<{ manifest: EvalSetManifest; version: string }>, unknown[]>()
const mockCommandExecute = jest.fn<Promise<{ result: unknown }>, [string, { input: Record<string, unknown>; ctx: Record<string, unknown> }]>()
const mockCreateRequestContainer = jest.fn(async () => ({
  resolve: (key: string) => {
    if (key === 'em') return { fork: () => ({ forked: true }) }
    if (key === 'commandBus') return { execute: mockCommandExecute }
    return undefined
  },
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: () => mockCreateRequestContainer(),
}))

jest.mock('../lib/eval/evalGate', () => ({
  runEvalGate: (container: unknown, input: EvalGateInput) => mockRunEvalGate(container, input),
}))

jest.mock('../lib/eval/manifest', () => {
  const actual = jest.requireActual('../lib/eval/manifest')
  return { ...actual, resolveSnapshotPin: (...args: unknown[]) => mockResolveSnapshotPin(...args) }
})

jest.mock('../lib/processes/processProjection', () => ({
  recomputeProcessInstance: jest.fn(),
}))

jest.mock('../data/entities', () => ({
  AgentCorrection: class {},
  AgentEvalAssertion: class AgentEvalAssertion {},
  AgentEvalCase: class AgentEvalCase {},
  AgentProposal: class {},
  AgentRun: class {},
  AgentSpan: class {},
  AgentToolCall: class {},
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import cliCommands from '../cli'
import { IMPORT_EVAL_SET_COMMAND_ID } from '../commands/evalSets'

const AGENT = 'content_review.validator'
const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const scopeArgs = ['--agent', AGENT, '--tenant', TENANT_ID, '--org', ORG_ID]

function sampleFile(): EvalSetFile {
  return {
    format: EVAL_SET_FORMAT,
    formatVersion: EVAL_SET_FORMAT_VERSION,
    agentId: AGENT,
    label: 'regression-set',
    assertions: [
      { key: 'schema', scorerKey: 'output_present', type: 'deterministic', severity: 'gate', title: 'Output present', config: {} },
      {
        key: 'rationale',
        scorerKey: 'llm_judge',
        type: 'llm_judge',
        severity: 'warn',
        title: 'Rationale quality',
        config: { rubric: 'Does the rationale cite the evidence?' },
      },
    ],
    cases: [
      { key: 'banned-phrase-01', name: 'Guaranteed returns', input: { content: 'Guaranteed 20% returns' }, assertions: [{ key: 'schema' }] },
      { key: 'clean-01', input: { content: 'Capital at risk.' } },
    ],
  }
}

function dbManifest(judgeSeverity: 'gate' | 'warn'): EvalSetManifest {
  return {
    format: EVAL_SET_FORMAT,
    formatVersion: EVAL_SET_FORMAT_VERSION,
    agentId: AGENT,
    label: null,
    source: 'db',
    assertions: [
      {
        id: '33333333-3333-4333-8333-333333333333',
        key: 'schema',
        scorerKey: 'output_present',
        type: 'deterministic',
        severity: 'gate',
        title: 'Output present',
        config: {},
      },
      {
        id: '44444444-4444-4444-8444-444444444444',
        key: 'tone',
        scorerKey: 'llm_judge',
        type: 'llm_judge',
        severity: judgeSeverity,
        title: 'Tone',
        config: { rubric: 'Is the tone neutral?' },
      },
    ],
    cases: [
      {
        id: '55555555-5555-4555-8555-555555555555',
        key: '55555555-5555-4555-8555-555555555555',
        name: 'Case one',
        input: { content: 'hello' },
        expected: null,
        assertions: null,
      },
    ],
  }
}

function command(name: string): ModuleCli {
  const entry = cliCommands.find((candidate) => candidate.command === name)
  if (!entry) throw new Error(`${name} command missing`)
  return entry
}

async function run(name: string, argv: string[]): Promise<number | undefined> {
  process.exitCode = undefined
  await command(name).run(argv)
  const code = process.exitCode
  process.exitCode = undefined
  return code === undefined ? undefined : Number(code)
}

function gateResult(): EvalGateResult {
  return {
    suiteRunId: 'suite-1',
    passScore: 1,
    safetyRegressions: [],
    outcome: 'passed',
    caseRunCount: 2,
    errorCount: 0,
    baselineSuiteRunId: null,
  }
}

describe('agent_orchestrator eval-set CLI', () => {
  let workDir: string
  let errors: string[]
  let warnings: string[]
  let logs: string[]
  let stdout: string[]
  const originalEnv = { ...process.env }

  beforeEach(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-eval-set-cli-'))
    mockRunEvalGate.mockReset()
    mockResolveSnapshotPin.mockReset()
    mockCreateRequestContainer.mockClear()
    mockCommandExecute.mockReset()
    errors = []
    warnings = []
    logs = []
    stdout = []
    jest.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
      errors.push(parts.map(String).join(' '))
    })
    jest.spyOn(console, 'warn').mockImplementation((...parts: unknown[]) => {
      warnings.push(parts.map(String).join(' '))
    })
    jest.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map(String).join(' '))
    })
    jest.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stdout.push(String(chunk))
      return true
    })
    delete process.env.OM_EVAL_TENANT_ID
    delete process.env.OM_EVAL_ORG_ID
    delete process.env.OM_AGENT_EVAL_SET_MAX_BYTES
    delete process.env.OM_EVAL_USER_ID
  })

  afterEach(() => {
    fs.rmSync(workDir, { recursive: true, force: true })
    jest.restoreAllMocks()
    process.env = { ...originalEnv }
  })

  function writeFile(name: string, content: string): string {
    const filePath = path.join(workDir, name)
    fs.writeFileSync(filePath, content, 'utf8')
    return filePath
  }

  describe('eval --cases', () => {
    it('reads a YAML file and passes it to runEvalGate pinned by its hash', async () => {
      mockRunEvalGate.mockResolvedValue(gateResult())
      const filePath = writeFile('regression.yaml', stringifyEvalSetFile(sampleFile(), 'yaml'))
      const code = await run('eval', [...scopeArgs, '--cases', filePath, '--gate', 'true', '--require-snapshot', 'true'])
      expect(code).toBeUndefined()
      expect(mockRunEvalGate).toHaveBeenCalledTimes(1)
      const input = mockRunEvalGate.mock.calls[0][1]
      expect(input.cases).toEqual(parseEvalSetText(stringifyEvalSetFile(sampleFile(), 'json')))
      expect(input.snapshot).toBeUndefined()
      expect(input.evalSetVersion).toBeUndefined()
    })

    it('resolves a relative path against the working directory', async () => {
      mockRunEvalGate.mockResolvedValue(gateResult())
      writeFile('regression.json', stringifyEvalSetFile(sampleFile(), 'json'))
      jest.spyOn(process, 'cwd').mockReturnValue(workDir)
      const code = await run('eval', [...scopeArgs, '--cases', 'regression.json'])
      expect(code).toBeUndefined()
      expect(mockRunEvalGate.mock.calls[0][1].cases?.agentId).toBe(AGENT)
    })

    it('accepts an eval-set file with a gate-severity llm_judge assertion while keeping allowJudgeGate opt-in', async () => {
      mockRunEvalGate.mockResolvedValue(gateResult())
      const withJudgeGate = {
        ...sampleFile(),
        assertions: [sampleFile().assertions[0], { ...sampleFile().assertions[1], severity: 'gate' as const }],
      }
      const filePath = writeFile('judge-gate.json', JSON.stringify(withJudgeGate))
      const code = await run('eval', [...scopeArgs, '--cases', filePath, '--gate', 'true'])
      expect(code).toBeUndefined()
      expect(mockRunEvalGate).toHaveBeenCalledTimes(1)
      expect(mockRunEvalGate.mock.calls[0][1].cases?.assertions[1].severity).toBe('gate')
      expect(mockRunEvalGate.mock.calls[0][1]).not.toHaveProperty('allowJudgeGate')
    })

    it('exits 2 without running on an invalid file and prints issue codes', async () => {
      const broken = { ...sampleFile(), assertions: [{ ...sampleFile().assertions[0], scorerKey: 'no_such_scorer' }] }
      const filePath = writeFile('broken.json', JSON.stringify(broken))
      const code = await run('eval', [...scopeArgs, '--cases', filePath, '--gate', 'true'])
      expect(code).toBe(2)
      expect(mockRunEvalGate).not.toHaveBeenCalled()
      expect(errors.join('\n')).toContain('[unknown_scorer] assertions.0.scorerKey')
    })

    it('exits 2 for a file of another agent, a missing file, or a pin conflict', async () => {
      const otherAgent = writeFile('other.json', JSON.stringify({ ...sampleFile(), agentId: 'other.agent' }))
      expect(await run('eval', [...scopeArgs, '--cases', otherAgent])).toBe(2)
      expect(await run('eval', [...scopeArgs, '--cases', path.join(workDir, 'missing.json')])).toBe(2)
      const valid = writeFile('valid.json', JSON.stringify(sampleFile()))
      expect(await run('eval', [...scopeArgs, '--cases', valid, '--snapshot', 'latest'])).toBe(2)
      expect(await run('eval', [...scopeArgs, '--cases', valid, '--eval-set-version', 'v1'])).toBe(2)
      expect(mockRunEvalGate).not.toHaveBeenCalled()
    })
  })

  describe('eval-set validate', () => {
    it('exits 0 on a valid file and prints its manifest hash without touching the database', async () => {
      const filePath = writeFile('regression.yml', stringifyEvalSetFile(sampleFile(), 'yaml'))
      const code = await run('eval-set', ['validate', filePath])
      expect(code).toBeUndefined()
      expect(logs.join('\n')).toContain(manifestFromFile(sampleFile()).version)
      expect(mockCreateRequestContainer).not.toHaveBeenCalled()
    })

    it('accepts --file as well as a positional path', async () => {
      const filePath = writeFile('regression.json', JSON.stringify(sampleFile()))
      expect(await run('eval-set', ['validate', '--file', filePath])).toBeUndefined()
    })

    it('exits 2 and lists issue codes and paths on an invalid file', async () => {
      const broken = { ...sampleFile(), cases: [{ key: 'a', input: {}, assertions: [{ key: 'nope' }] }] }
      const filePath = writeFile('broken.json', JSON.stringify(broken))
      const code = await run('eval-set', ['validate', filePath])
      expect(code).toBe(2)
      expect(errors.join('\n')).toContain('[unknown_assertion_ref] cases.0.assertions.0')
      expect(mockCreateRequestContainer).not.toHaveBeenCalled()
    })

    it('exits 2 on unsupported extensions, directories, oversize files and missing paths', async () => {
      expect(await run('eval-set', ['validate', writeFile('cases.txt', JSON.stringify(sampleFile()))])).toBe(2)
      const directory = path.join(workDir, 'dir.json')
      fs.mkdirSync(directory)
      expect(await run('eval-set', ['validate', directory])).toBe(2)
      expect(errors.join('\n')).toContain('not a regular file')
      process.env.OM_AGENT_EVAL_SET_MAX_BYTES = '64'
      expect(await run('eval-set', ['validate', writeFile('big.json', JSON.stringify(sampleFile()))])).toBe(2)
      expect(errors.join('\n')).toContain('[eval_set_too_large]')
      expect(await run('eval-set', ['validate'])).toBe(2)
    })

    it('exits 2 on an unknown subcommand', async () => {
      expect(await run('eval-set', ['frobnicate'])).toBe(2)
    })
  })

  describe('eval-set export', () => {
    it('writes the current DB set to --out in the format of its extension', async () => {
      mockResolveSnapshotPin.mockResolvedValue({ manifest: dbManifest('warn'), version: 'sha256:current' })
      const outPath = path.join(workDir, 'nested', 'export.yaml')
      const code = await run('eval-set', ['export', ...scopeArgs, '--out', outPath])
      expect(code).toBeUndefined()
      expect(mockResolveSnapshotPin.mock.calls[0].slice(1)).toEqual([
        { tenantId: TENANT_ID, organizationId: ORG_ID },
        AGENT,
        'latest',
        undefined,
      ])
      const read = readEvalSetFile(outPath)
      expect(read.ok).toBe(true)
      if (!read.ok) return
      expect(read.format).toBe('yaml')
      expect(read.file.cases.map((entry) => entry.key)).toEqual(['55555555-5555-4555-8555-555555555555'])
    })

    it('exports case versions only when requested', async () => {
      const manifest = dbManifest('warn')
      const updatedAt = '2026-12-01T10:00:00.000Z'
      mockResolveSnapshotPin.mockResolvedValue({
        manifest, version: 'sha256:current', caseVersions: new Map([[manifest.cases[0].key, updatedAt]]),
      })

      expect(await run('eval-set', ['export', ...scopeArgs, '--include-case-versions', 'true'])).toBeUndefined()
      expect(mockResolveSnapshotPin.mock.calls[0][4]).toEqual({ includeCaseVersions: true })
      expect(parseEvalSetText(stdout.join('')).cases[0].updatedAt).toBe(updatedAt)
    })

    it('prints JSON to stdout by default and honours an explicit --format and sha256 snapshot', async () => {
      const snapshot = `sha256:${'a'.repeat(64)}`
      mockResolveSnapshotPin.mockResolvedValue({ manifest: dbManifest('warn'), version: snapshot })
      expect(await run('eval-set', ['export', ...scopeArgs, '--snapshot', snapshot])).toBeUndefined()
      expect(mockResolveSnapshotPin.mock.calls[0][3]).toBe(snapshot)
      expect(validateEvalSetFile(JSON.parse(stdout.join(''))).ok).toBe(true)
      stdout = []
      expect(await run('eval-set', ['export', ...scopeArgs, '--format', 'yaml'])).toBeUndefined()
      expect(parseEvalSetText(stdout.join(''), { format: 'yaml' }).agentId).toBe(AGENT)
    })

    it('preserves gate severity on exported llm_judge assertions without downgrading or warning', async () => {
      mockResolveSnapshotPin.mockResolvedValue({ manifest: dbManifest('gate'), version: 'sha256:current' })
      const outPath = path.join(workDir, 'export.json')
      const code = await run('eval-set', ['export', ...scopeArgs, '--out', outPath])
      expect(code).toBeUndefined()
      expect(errors.join('\n')).not.toMatch(/llm_judge assertions cannot gate/)
      const read = readEvalSetFile(outPath)
      expect(read.ok).toBe(true)
      if (!read.ok) return
      expect(read.file.assertions.find((assertion) => assertion.key === 'tone')?.severity).toBe('gate')
      expect(read.file.assertions.find((assertion) => assertion.key === 'schema')?.severity).toBe('gate')
    })

    it('exits 2 on usage errors and an unknown snapshot, 1 on an unexpected failure', async () => {
      expect(await run('eval-set', ['export', '--agent', AGENT])).toBe(2)
      expect(await run('eval-set', ['export', ...scopeArgs, '--format', 'xml'])).toBe(2)
      expect(await run('eval-set', ['export', ...scopeArgs, '--snapshot', 'v1'])).toBe(2)
      expect(mockResolveSnapshotPin).not.toHaveBeenCalled()
      const snapshot = `sha256:${'b'.repeat(64)}`
      mockResolveSnapshotPin.mockRejectedValueOnce(new EvalSetUnresolvedError(snapshot))
      expect(await run('eval-set', ['export', ...scopeArgs, '--snapshot', snapshot])).toBe(2)
      mockResolveSnapshotPin.mockRejectedValueOnce(new Error('db down'))
      expect(await run('eval-set', ['export', ...scopeArgs])).toBe(1)
    })

    it('falls back to OM_EVAL_TENANT_ID/OM_EVAL_ORG_ID for scope', async () => {
      process.env.OM_EVAL_TENANT_ID = TENANT_ID
      process.env.OM_EVAL_ORG_ID = ORG_ID
      mockResolveSnapshotPin.mockResolvedValue({ manifest: dbManifest('warn'), version: 'sha256:current' })
      expect(await run('eval-set', ['export', '--agent', AGENT])).toBeUndefined()
    })
  })

  describe('eval-set import', () => {
    const USER_ID = '33333333-3333-4333-8333-333333333333'

    function importResult() {
      return {
        version: manifestFromFile(sampleFile()).version,
        agentId: AGENT,
        label: 'regression-set',
        created: { cases: 2, assertions: 1 },
        updated: { cases: 0, assertions: 1 },
        unchanged: { cases: 0, assertions: 0 },
        cases: [],
        assertions: [],
        undo: {},
      }
    }

    it('runs the import command for the org with the parsed file and prints the counts', async () => {
      mockCommandExecute.mockResolvedValue({ result: importResult() })
      const filePath = writeFile('regression.yaml', stringifyEvalSetFile(sampleFile(), 'yaml'))
      const code = await run('eval-set', ['import', filePath, ...scopeArgs])
      expect(code).toBeUndefined()
      expect(mockCommandExecute).toHaveBeenCalledTimes(1)
      const [commandId, { input, ctx }] = mockCommandExecute.mock.calls[0]
      expect(commandId).toBe(IMPORT_EVAL_SET_COMMAND_ID)
      expect(input).toEqual({
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        userId: null,
        file: sampleFile(),
        approve: false,
      })
      expect(ctx).toMatchObject({ auth: null, selectedOrganizationId: ORG_ID, organizationIds: [ORG_ID] })
      const output = logs.join('\n')
      expect(output).toContain('Created:     2 case(s), 1 assertion(s)')
      expect(output).toContain('Updated:     0 case(s), 1 assertion(s)')
      expect(output).toContain('drafts')
      expect(warnings).toEqual([])
    })

    it('prints warnings when imported cases contain file-only fixtures or mocks', async () => {
      mockCommandExecute.mockResolvedValue({
        result: {
          ...importResult(),
          omitted: { fixtures: ['banned-phrase-01'], mocks: ['clean-01'] },
          warnings: [
            { code: 'fixtures_omitted', caseKeys: ['banned-phrase-01'], message: '1 case(s) declare file-only fixtures' },
            { code: 'mocks_omitted', caseKeys: ['clean-01'], message: '1 case(s) declare file-only mocks' },
          ],
        },
      })
      const filePath = writeFile('regression.yaml', stringifyEvalSetFile(sampleFile(), 'yaml'))
      const code = await run('eval-set', ['import', filePath, ...scopeArgs])
      expect(code).toBeUndefined()
      expect(warnings).toEqual([
        'Warning: 1 case(s) declare file-only fixtures',
        'Warning: 1 case(s) declare file-only mocks',
      ])
    })

    it('approves with --approve true and --user, and accepts --file', async () => {
      mockCommandExecute.mockResolvedValue({ result: importResult() })
      const filePath = writeFile('regression.json', JSON.stringify(sampleFile()))
      const code = await run('eval-set', ['import', '--file', filePath, ...scopeArgs, '--approve', 'true', '--user', USER_ID])
      expect(code).toBeUndefined()
      expect(mockCommandExecute.mock.calls[0][1].input).toMatchObject({ approve: true, userId: USER_ID })
    })

    it('exits 2 without touching the database on usage errors, an invalid file or another agent', async () => {
      const valid = writeFile('regression.json', JSON.stringify(sampleFile()))
      expect(await run('eval-set', ['import', valid, '--agent', AGENT])).toBe(2)
      expect(await run('eval-set', ['import', ...scopeArgs])).toBe(2)
      expect(await run('eval-set', ['import', valid, ...scopeArgs, '--approve', 'true'])).toBe(2)
      expect(errors.join('\n')).toContain('--approve true needs --user')
      expect(await run('eval-set', ['import', valid, ...scopeArgs, '--approve', 'maybe'])).toBe(2)
      expect(await run('eval-set', ['import', valid, ...scopeArgs, '--user', 'not-a-uuid'])).toBe(2)
      expect(await run('eval-set', ['import', valid, '--agent', AGENT, '--tenant', 'acme', '--org', ORG_ID])).toBe(2)
      expect(errors.join('\n')).toContain('--tenant and --org (or OM_EVAL_TENANT_ID/OM_EVAL_ORG_ID) must be UUIDs')
      const broken = { ...sampleFile(), cases: [{ key: 'a', input: {}, assertions: [{ key: 'nope' }] }] }
      expect(await run('eval-set', ['import', writeFile('broken.json', JSON.stringify(broken)), ...scopeArgs])).toBe(2)
      expect(errors.join('\n')).toContain('[unknown_assertion_ref] cases.0.assertions.0')
      expect(await run('eval-set', ['import', valid, '--agent', 'other.agent', '--tenant', TENANT_ID, '--org', ORG_ID])).toBe(2)
      expect(errors.join('\n')).toContain('is for agent "content_review.validator", not "other.agent"')
      expect(mockCreateRequestContainer).not.toHaveBeenCalled()
      expect(mockCommandExecute).not.toHaveBeenCalled()
    })

    it('prints the conflicting cases and exits nonzero', async () => {
      const valid = writeFile('regression.json', JSON.stringify(sampleFile()))
      mockCommandExecute.mockRejectedValueOnce(new CrudHttpError(409, {
        code: 'eval_set_cases_conflict', caseKeys: ['case-a', 'case-b'],
      }))
      expect(await run('eval-set', ['import', valid, ...scopeArgs])).toBe(2)
      expect(errors.join('\n')).toContain('Eval cases changed since export: case-a, case-b.')
    })

    it('exits 2 with the issues of a 422 from the command and 1 on an unexpected failure', async () => {
      const valid = writeFile('regression.json', JSON.stringify(sampleFile()))
      mockCommandExecute.mockRejectedValueOnce(
        new CrudHttpError(422, {
          error: 'eval_set_file_invalid',
          code: 'eval_set_file_invalid',
          issues: [{ code: 'schema', path: 'cases.0.name', message: 'too long' }],
        }),
      )
      expect(await run('eval-set', ['import', valid, ...scopeArgs])).toBe(2)
      expect(errors.join('\n')).toContain('[schema] cases.0.name: too long')
      mockCommandExecute.mockRejectedValueOnce(new Error('db down'))
      expect(await run('eval-set', ['import', valid, ...scopeArgs])).toBe(1)
      expect(errors.join('\n')).toContain('Could not import the eval set: db down')
    })

    it('falls back to OM_EVAL_TENANT_ID/OM_EVAL_ORG_ID/OM_EVAL_USER_ID', async () => {
      process.env.OM_EVAL_TENANT_ID = TENANT_ID
      process.env.OM_EVAL_ORG_ID = ORG_ID
      process.env.OM_EVAL_USER_ID = USER_ID
      mockCommandExecute.mockResolvedValue({ result: importResult() })
      const valid = writeFile('regression.json', JSON.stringify(sampleFile()))
      expect(await run('eval-set', ['import', valid, '--agent', AGENT, '--approve', 'true'])).toBeUndefined()
      expect(mockCommandExecute.mock.calls[0][1].input).toMatchObject({ tenantId: TENANT_ID, organizationId: ORG_ID, userId: USER_ID, approve: true })
    })
  })

  describe('downgradeJudgeGateAssertions', () => {
    it('leaves a file without judge gates untouched', () => {
      const file = sampleFile()
      const result = downgradeJudgeGateAssertions(file)
      expect(result.downgradedKeys).toEqual([])
      expect(result.file).toBe(file)
    })
  })
})
