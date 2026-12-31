import { z } from 'zod'
import { AgentRuntimeService } from '../lib/runtime/agentRuntime'
import { agentRunErrorResponse } from '../lib/runtime/agentRunHttp'
import { AgentRuntimeUnsupportedError, isAgentRuntimeUnsupportedError } from '../lib/runtime/errors'
import { runErrorStateFromBody } from '../components/playgroundRunError'
import {
  defineAgent,
  getAgentEntry,
  registerFileAgent,
  type AgentRegistryEntry,
} from '../lib/sdk/defineAgent'

describe('native fail-closed guards for artifact and file plane', () => {
  it('throws synchronously from defineAgent() for native result.kind "artifact"', () => {
    expect(() =>
      defineAgent({
        id: 'test.native_artifact_blocked',
        moduleId: 'test',
        label: 'Native Artifact',
        description: 'Should fail closed',
        instructions: 'Test',
        result: { kind: 'artifact', schema: z.object({}) },
      }),
    ).toThrow(/artifact/i)
    expect(getAgentEntry('test.native_artifact_blocked')).toBeUndefined()
  })

  it('still accepts runtime "external" with result.kind "artifact" in defineAgent()', () => {
    defineAgent({
      id: 'test.external_artifact_allowed',
      moduleId: 'test',
      label: 'External Artifact',
      description: 'External artifact agent',
      instructions: 'Test',
      runtime: 'external',
      externalRunner: 'elevenlabs',
      result: { kind: 'artifact', schema: z.object({}) },
    })
    const entry = getAgentEntry('test.external_artifact_allowed')
    expect(entry).toBeDefined()
    expect(entry?.runtime).toBe('external')
    expect(entry?.resultKind).toBe('artifact')
  })

  it('throws synchronously from registerFileAgent() for native artifact or files.enabled', () => {
    const baseEntry: AgentRegistryEntry = {
      id: 'test.file_artifact_blocked',
      moduleId: 'test',
      resultKind: 'artifact',
      schema: z.object({}),
      tools: [],
      skills: [],
      subAgents: [],
      label: 'Artifact File Agent',
      description: 'Blocked',
      instructions: 'Test',
      runtime: 'native',
      definitionSource: 'file',
    }
    expect(() => registerFileAgent(baseEntry)).toThrow(/artifact/i)
    expect(getAgentEntry('test.file_artifact_blocked')).toBeUndefined()

    expect(() =>
      registerFileAgent({
        ...baseEntry,
        id: 'test.file_plane_blocked',
        resultKind: 'research',
        files: { enabled: true },
      }),
    ).toThrow(/files\.enabled/i)
    expect(getAgentEntry('test.file_plane_blocked')).toBeUndefined()
    expect(() =>
      registerFileAgent({
        ...baseEntry,
        id: 'test.file_unsupported_runtime_blocked',
        resultKind: 'research',
        runtime: 'opencode' as unknown as AgentRegistryEntry['runtime'],
      }),
    ).toThrow(/unsupported runtime/i)
    expect(getAgentEntry('test.file_unsupported_runtime_blocked')).toBeUndefined()
  })

  it('rejects native artifact, files.enabled, and unsupported runtime entries fail-closed in agentRuntime.run() with AgentRuntimeUnsupportedError', async () => {
    const entryArtifact: AgentRegistryEntry = {
      id: 'test.runtime_artifact_guard',
      moduleId: 'test',
      resultKind: 'research',
      schema: z.object({}),
      tools: [],
      skills: [],
      subAgents: [],
      label: 'Runtime Guard Artifact',
      description: 'Test',
      instructions: 'Test',
      runtime: 'native',
      definitionSource: 'file',
    }
    registerFileAgent(entryArtifact)
    // Simulate a mutated or bypassed entry reaching agentRuntime.run()
    entryArtifact.resultKind = 'artifact'

    const entryFiles: AgentRegistryEntry = {
      ...entryArtifact,
      id: 'test.runtime_files_guard',
      resultKind: 'research',
    }
    registerFileAgent(entryFiles)
    entryFiles.files = { enabled: true }

    const entryUnsupportedRuntime: AgentRegistryEntry = {
      ...entryArtifact,
      id: 'test.runtime_unknown_guard',
      resultKind: 'research',
      files: undefined,
    }
    registerFileAgent(entryUnsupportedRuntime)
    entryUnsupportedRuntime.runtime = 'opencode' as unknown as AgentRegistryEntry['runtime']

    const commandBus = { execute: jest.fn() }
    const runtime = new AgentRuntimeService({
      container: { resolve: jest.fn() } as never,
      commandBus: commandBus as never,
    })

    const ctx = { tenantId: 't-1', organizationId: 'o-1', userId: 'u-1' }

    const artifactErr = await runtime.run('test.runtime_artifact_guard', {}, ctx).catch((err) => err)
    expect(artifactErr).toBeInstanceOf(AgentRuntimeUnsupportedError)
    expect(isAgentRuntimeUnsupportedError(artifactErr)).toBe(true)
    expect(artifactErr.code).toBe('agent_runtime_unsupported')

    const filesErr = await runtime.run('test.runtime_files_guard', {}, ctx).catch((err) => err)
    expect(filesErr).toBeInstanceOf(AgentRuntimeUnsupportedError)
    expect(isAgentRuntimeUnsupportedError(filesErr)).toBe(true)
    expect(filesErr.code).toBe('agent_runtime_unsupported')

    const runtimeErr = await runtime.run('test.runtime_unknown_guard', {}, ctx).catch((err) => err)
    expect(runtimeErr).toBeInstanceOf(AgentRuntimeUnsupportedError)
    expect(isAgentRuntimeUnsupportedError(runtimeErr)).toBe(true)
    expect(runtimeErr.code).toBe('agent_runtime_unsupported')
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('maps AgentRuntimeUnsupportedError to 422 agent_runtime_unsupported in HTTP and playground error state', async () => {
    const err = new AgentRuntimeUnsupportedError('test.runtime_artifact_guard', 'artifact outcomes are unsupported')
    const response = await agentRunErrorResponse(err, 'test.runtime_artifact_guard', null)
    expect(response.status).toBe(422)
    const body = await response.json()
    expect(body).toEqual({
      error: 'This agent cannot run on the native runtime',
      code: 'agent_runtime_unsupported',
    })
    expect(runErrorStateFromBody(body)).toEqual({
      kind: 'generic',
      messageKey: 'agent_orchestrator.errors.runtime_unsupported',
      message: null,
    })
  })
})

describe('loadFileAgents() fail-closed guards', () => {
  it('skips manifest descriptors with resultKind "artifact"', async () => {
    const registerAgentSkills = jest.fn()
    await jest.isolateModulesAsync(async () => {
      jest.doMock('@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-registry', () => ({
        loadAgentRegistry: jest.fn(async () => {}),
        registerRuntimeAiAgents: jest.fn(async (defs: Array<{ id: string }>) => defs.map((d) => d.id)),
      }))
      jest.doMock('@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-loader', () => ({
        loadAllModuleTools: jest.fn(async () => {}),
      }))
      jest.doMock('@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-registry', () => ({
        getToolRegistry: () => ({ getTool: () => undefined }),
      }))
      jest.doMock('../lib/runtime/fileAgentSkills', () => ({
        registerAgentSkills,
        listAgentSkillIds: jest.fn(() => []),
      }))
      jest.doMock('../generated/file-agents.generated', () => ({
        fileAgentDescriptors: [
          {
            id: 'manifest.artifact_agent',
            moduleId: 'agent_examples',
            resultKind: 'artifact',
            tools: [],
            skills: [],
            subAgents: [],
            label: 'Artifact',
            description: 'Artifact',
            instructions: 'Test',
            skillsContent: [],
            subAgentDescriptors: [],
          },
        ],
      }))
      const mod = await import('../lib/sdk/defineAgent')
      await mod.ensureAgentsLoaded()
      expect(mod.getAgentEntry('manifest.artifact_agent')).toBeUndefined()
      expect(registerAgentSkills).not.toHaveBeenCalled()
    })
  })

  it('keeps code-defined agent metadata available without registering file agents when fileAgentNative import fails', async () => {
    const registerAgentSkills = jest.fn()
    const registerAgentRubrics = jest.fn()
    await jest.isolateModulesAsync(async () => {
      jest.doMock('@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-registry', () => ({
        loadAgentRegistry: jest.fn(async () => {}),
        registerRuntimeAiAgents: jest.fn(async () => []),
      }))
      jest.doMock('../lib/sdk/fileAgentNative', () => {
        throw new Error('simulated native helper load failure')
      })
      jest.doMock('../lib/runtime/fileAgentSkills', () => ({
        registerAgentSkills,
        listAgentSkillIds: jest.fn(() => []),
      }))
      jest.doMock('../lib/eval/rubrics', () => ({
        parseAgentEvalRubrics: jest.fn(() => undefined),
        registerAgentRubrics,
      }))
      jest.doMock('../generated/file-agents.generated', () => ({
        fileAgentDescriptors: [
          {
            id: 'manifest.native_import_fail',
            moduleId: 'agent_examples',
            resultKind: 'research',
            outcomeSchema: { type: 'object', properties: { note: { type: 'string' } } },
            tools: [],
            skills: [],
            subAgents: [],
            label: 'Fail',
            description: 'Fail',
            instructions: 'Test',
            skillsContent: [],
            subAgentDescriptors: [],
          },
        ],
      }))
      const mod = await import('../lib/sdk/defineAgent')
      await mod.ensureAgentsLoaded()
      expect(mod.getAgentEntry('deals.health_check')).toBeDefined()
      expect(mod.getAgentEntry('manifest.native_import_fail')).toBeUndefined()
      expect(registerAgentSkills).not.toHaveBeenCalled()
      expect(registerAgentRubrics).not.toHaveBeenCalledWith('manifest.native_import_fail', expect.anything())
    })
  })

  it('skips registration, rubrics, and skills when buildFileAgentAiDefinition throws', async () => {
    const registerAgentSkills = jest.fn()
    const registerAgentRubrics = jest.fn()
    await jest.isolateModulesAsync(async () => {
      jest.doMock('@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-registry', () => ({
        loadAgentRegistry: jest.fn(async () => {}),
        registerRuntimeAiAgents: jest.fn(async (defs: Array<{ id: string }>) => defs.map((d) => d.id)),
      }))
      jest.doMock('@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-loader', () => ({
        loadAllModuleTools: jest.fn(async () => {}),
      }))
      jest.doMock('@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-registry', () => ({
        getToolRegistry: () => ({ getTool: () => undefined }),
      }))
      jest.doMock('../lib/sdk/fileAgentNative', () => ({
        attachStrictModelSchema: jest.fn(),
        buildFileAgentAiDefinition: jest.fn(() => {
          throw new Error('simulated build failure')
        }),
      }))
      jest.doMock('../lib/runtime/fileAgentSkills', () => ({
        registerAgentSkills,
        listAgentSkillIds: jest.fn(() => []),
      }))
      jest.doMock('../lib/eval/rubrics', () => ({
        parseAgentEvalRubrics: jest.fn(() => undefined),
        registerAgentRubrics,
      }))
      jest.doMock('../generated/file-agents.generated', () => ({
        fileAgentDescriptors: [
          {
            id: 'manifest.build_fail',
            moduleId: 'agent_examples',
            resultKind: 'research',
            outcomeSchema: { type: 'object', properties: { note: { type: 'string' } } },
            tools: [],
            skills: [],
            subAgents: [],
            label: 'Build Fail',
            description: 'Build Fail',
            instructions: 'Test',
            skillsContent: [],
            subAgentDescriptors: [],
          },
        ],
      }))
      const mod = await import('../lib/sdk/defineAgent')
      await mod.ensureAgentsLoaded()
      expect(mod.getAgentEntry('manifest.build_fail')).toBeUndefined()
      expect(registerAgentSkills).not.toHaveBeenCalled()
      expect(registerAgentRubrics).not.toHaveBeenCalledWith('manifest.build_fail', expect.anything())
    })
  })

  it('evicts colliding file agents when registerRuntimeAiAgents rejects them', async () => {
    const registerAgentSkills = jest.fn()
    const registerAgentRubrics = jest.fn()
    jest.dontMock('../lib/sdk/fileAgentNative')
    await jest.isolateModulesAsync(async () => {
      jest.doMock('@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-registry', () => ({
        loadAgentRegistry: jest.fn(async () => {}),
        registerRuntimeAiAgents: jest.fn(async () => []),
      }))
      jest.doMock('@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-loader', () => ({
        loadAllModuleTools: jest.fn(async () => {}),
      }))
      jest.doMock('@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-registry', () => ({
        getToolRegistry: () => ({ getTool: () => undefined }),
      }))
      jest.doMock('../lib/runtime/fileAgentSkills', () => ({
        registerAgentSkills,
        listAgentSkillIds: jest.fn(() => []),
      }))
      jest.doMock('../lib/eval/rubrics', () => ({
        parseAgentEvalRubrics: jest.fn(() => undefined),
        registerAgentRubrics,
      }))
      jest.doMock('../generated/file-agents.generated', () => ({
        fileAgentDescriptors: [
          {
            id: 'manifest.collision_evicted',
            moduleId: 'agent_examples',
            resultKind: 'research',
            outcomeSchema: { type: 'object', properties: { note: { type: 'string' } } },
            tools: [],
            skills: [],
            subAgents: [],
            label: 'Collision',
            description: 'Collision',
            instructions: 'Test',
            skillsContent: [{ id: 's1', instructions: 'hi', examples: [], tools: [], scripts: [] }],
            subAgentDescriptors: [],
          },
        ],
      }))
      const mod = await import('../lib/sdk/defineAgent')
      await mod.ensureAgentsLoaded()
      expect(mod.getAgentEntry('manifest.collision_evicted')).toBeUndefined()
      expect(registerAgentSkills).toHaveBeenLastCalledWith('manifest.collision_evicted', [])
      expect(registerAgentRubrics).toHaveBeenLastCalledWith('manifest.collision_evicted', undefined)
    })
  })
})
