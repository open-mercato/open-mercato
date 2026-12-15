import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer, InjectionMode } from 'awilix'
import { getProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import {
  AI_CHAT_ATTACHMENT_REFERENCES_DI_KEY,
  createAiChatAttachmentReferencesService,
  type AiChatAttachmentReferencesService,
} from '../chat-attachment-references'
import { register } from '../../di'

jest.mock('../tool-registry', () => ({ toolRegistry: {} }))
jest.mock('../moderation', () => ({ createModerationService: jest.fn() }))
jest.mock('../decision-model-service', () => ({ createDecisionModelService: jest.fn() }))
jest.mock('../opencode-client', () => ({ createOpenCodeClient: jest.fn() }))
jest.mock('../../data/entities', () => ({
  AiAgentRun: class {},
  AiAgentRunStep: class {},
  AiAgentRunToolCall: class {},
}))

describe('aiChatAttachmentReferences service', () => {
  it('returns [] immediately without querying when input is empty or whitespace-only', async () => {
    const execute = jest.fn()
    const service = createAiChatAttachmentReferencesService({ execute } as unknown as EntityManager)

    expect(await service.filterUnreferenced([])).toEqual([])
    expect(await service.filterUnreferenced(['', '   '])).toEqual([])
    expect(execute).not.toHaveBeenCalled()
  })

  it('filters out ids referenced in ai_chat_messages (including soft-deleted) or ai_pending_actions', async () => {
    const execute = jest.fn().mockResolvedValueOnce([
      { attachment_id: 'att-live-msg' },
      { attachment_id: 'att-pending-action' },
    ])
    const fork = jest.fn(() => ({ execute }))
    const service = createAiChatAttachmentReferencesService({ fork } as unknown as EntityManager)

    const unreferenced = await service.filterUnreferenced([
      'att-live-msg',
      'att-orphan-1',
      'att-pending-action',
      'att-orphan-1',
      ' att-orphan-2 ',
    ])

    expect(unreferenced).toEqual(['att-orphan-1', 'att-orphan-2'])
    expect(fork).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledTimes(1)
    const [sql, params, method] = execute.mock.calls[0]
    expect(sql).toContain('ai_chat_messages')
    expect(sql).toContain('ai_pending_actions')
    expect(sql).toContain('attachment_ids')
    expect(sql).not.toContain('deleted_at is null')
    expect(sql).toContain('@> jsonb_build_array')
    expect(JSON.parse(params[0] as string)).toEqual([
      'att-live-msg',
      'att-orphan-1',
      'att-pending-action',
      'att-orphan-2',
    ])
    expect(method).toBe('all')
  })

  it('chunks large candidate lists into bounded batches of 500', async () => {
    const ids = Array.from({ length: 1_050 }, (_, idx) => `att-${idx}`)
    const execute = jest
      .fn()
      .mockResolvedValueOnce([{ attachment_id: 'att-0' }])
      .mockResolvedValueOnce([{ attachment_id: 'att-500' }])
      .mockResolvedValueOnce([{ attachment_id: 'att-1000' }])
    const service = createAiChatAttachmentReferencesService({ execute } as unknown as EntityManager)

    const unreferenced = await service.filterUnreferenced(ids)

    expect(execute).toHaveBeenCalledTimes(3)
    expect(unreferenced).toHaveLength(1_047)
    expect(unreferenced).not.toContain('att-0')
    expect(unreferenced).not.toContain('att-500')
    expect(unreferenced).not.toContain('att-1000')
  })

  it('is registered in ai_assistant DI under aiChatAttachmentReferences and binds to each scope EntityManager', async () => {
    const root = createContainer({ injectionMode: InjectionMode.CLASSIC })
    getProcessDiRegistrar(register)!(root)

    const executeFirst = jest.fn().mockResolvedValue([{ attachment_id: 'att-a' }])
    const executeSecond = jest.fn().mockResolvedValue([{ attachment_id: 'att-b' }])
    const first = root.createScope().register({
      em: asValue({ fork: () => ({ execute: executeFirst }) }),
    })
    const second = root.createScope().register({
      em: asValue({ fork: () => ({ execute: executeSecond }) }),
    })

    expect(first.hasRegistration(AI_CHAT_ATTACHMENT_REFERENCES_DI_KEY)).toBe(true)
    const firstService = first.resolve<AiChatAttachmentReferencesService>(
      AI_CHAT_ATTACHMENT_REFERENCES_DI_KEY,
    )
    const secondService = second.resolve<AiChatAttachmentReferencesService>(
      AI_CHAT_ATTACHMENT_REFERENCES_DI_KEY,
    )
    expect(firstService).not.toBe(secondService)

    expect(await secondService.filterUnreferenced(['att-a', 'att-b'])).toEqual(['att-a'])
    expect(await firstService.filterUnreferenced(['att-a', 'att-b'])).toEqual(['att-b'])
    expect(executeFirst).toHaveBeenCalledTimes(1)
    expect(executeSecond).toHaveBeenCalledTimes(1)

    await Promise.all([first.dispose(), second.dispose(), root.dispose()])
  })
})
