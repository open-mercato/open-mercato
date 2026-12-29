import {
  AiAgentRuntimeOverrideRepository,
  AiAgentRuntimeOverrideValidationError,
} from '../AiAgentRuntimeOverrideRepository'
import { AiAgentRuntimeOverride } from '../../entities'
import { asValue, createContainer } from 'awilix'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

// ---------------------------------------------------------------------------
// Registry mock — only exposes `get` and `list` consumed by the repository.
// ---------------------------------------------------------------------------
jest.mock('@open-mercato/shared/lib/ai/llm-provider-registry', () => ({
  llmProviderRegistry: {
    get: (id: string) => {
      const known: Record<string, { id: string }> = {
        anthropic: { id: 'anthropic' },
        openai: { id: 'openai' },
        google: { id: 'google' },
      }
      return known[id] ?? null
    },
    list: () => [{ id: 'anthropic' }, { id: 'openai' }, { id: 'google' }],
  },
}))

// ---------------------------------------------------------------------------
// In-memory entity manager mock.
// ---------------------------------------------------------------------------
type Row = {
  id: string
  tenantId: string
  organizationId: string | null
  agentId: string | null
  providerId: string | null
  modelId: string | null
  baseUrl: string | null
  updatedByUserId: string | null
  createdAt: Date
  updatedAt: Date
  deletedAt: Date | null
  inputModeration: boolean | null
  loopDisabled: boolean | null
  loopMaxSteps: number | null
  loopMaxToolCalls: number | null
  loopMaxWallClockMs: number | null
  loopMaxTokens: number | null
  loopStopWhenJson: unknown | null
  loopActiveToolsJson: unknown | null
}

let idCounter = 0

function mockEm() {
  const store: Row[] = []

  function matchRow(row: Row, filter: Record<string, unknown>): boolean {
    if ('tenantId' in filter && row.tenantId !== filter.tenantId) return false
    if ('organizationId' in filter) {
      const expected = filter.organizationId ?? null
      if ((row.organizationId ?? null) !== expected) return false
    }
    if ('agentId' in filter) {
      const expected = filter.agentId ?? null
      if ((row.agentId ?? null) !== expected) return false
    }
    if ('deletedAt' in filter) {
      const expected = filter.deletedAt ?? null
      if ((row.deletedAt ?? null) !== expected) return false
    }
    return true
  }

  const em: any = {
    findOne: async (_entity: unknown, where: any) => {
      return store.find((row) => matchRow(row, where)) ?? null
    },
    persist: (row: Row) => {
      em.__pendingPersist = row
      return em
    },
    flush: async () => {
      if (em.__pendingPersist) {
        const existing = store.find((r) => r.id === em.__pendingPersist?.id)
        if (!existing) {
          store.push(em.__pendingPersist as Row)
        } else {
          Object.assign(existing, em.__pendingPersist)
        }
        em.__pendingPersist = null
      }
    },
    create: (_entity: unknown, data: any) => {
      idCounter += 1
      const row: Row = {
        id: `row-${idCounter}`,
        tenantId: data.tenantId,
        organizationId: data.organizationId ?? null,
        agentId: data.agentId ?? null,
        providerId: data.providerId ?? null,
        modelId: data.modelId ?? null,
        baseUrl: data.baseUrl ?? null,
        updatedByUserId: data.updatedByUserId ?? null,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: data.deletedAt ?? null,
        inputModeration: data.inputModeration ?? null,
        loopDisabled: data.loopDisabled ?? null,
        loopMaxSteps: data.loopMaxSteps ?? null,
        loopMaxToolCalls: data.loopMaxToolCalls ?? null,
        loopMaxWallClockMs: data.loopMaxWallClockMs ?? null,
        loopMaxTokens: data.loopMaxTokens ?? null,
        loopStopWhenJson: data.loopStopWhenJson ?? null,
        loopActiveToolsJson: data.loopActiveToolsJson ?? null,
      }
      store.push(row)
      return row
    },
    remove: (row: Row) => {
      em.__pendingRemove = row
      return em
    },
    execute: jest.fn().mockResolvedValue([]),
    transactional: async (fn: (tx: any) => Promise<unknown>) => {
      return fn(em)
    },
    __pendingPersist: null as Row | null,
    __pendingRemove: null as Row | null,
    __store: store,
  }

  return em
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('AiAgentRuntimeOverrideRepository', () => {
  describe('getDefault', () => {
    it('returns null when tenantId is missing', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)
      const result = await repo.getDefault({ tenantId: '' })
      expect(result).toBeNull()
    })

    it('returns null when no rows exist', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)
      const result = await repo.getDefault({ tenantId: 't1' })
      expect(result).toBeNull()
    })

    it('returns agent-specific row over tenant-wide row', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)
      const ctx = { tenantId: 't1', organizationId: null, userId: 'u1' }

      await repo.upsertDefault({ agentId: null, providerId: 'anthropic' }, ctx)
      await repo.upsertDefault({ agentId: 'catalog.assistant', providerId: 'openai' }, ctx)

      const result = await repo.getDefault({ tenantId: 't1', agentId: 'catalog.assistant' })
      expect(result?.providerId).toBe('openai')
    })

    it('falls back to tenant-wide row when no agent-specific row exists', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)
      const ctx = { tenantId: 't1', organizationId: null, userId: 'u1' }

      await repo.upsertDefault({ agentId: null, providerId: 'google' }, ctx)

      const result = await repo.getDefault({ tenantId: 't1', agentId: 'customers.assistant' })
      expect(result?.providerId).toBe('google')
    })

    it('never leaks across tenants (cross-tenant isolation)', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)

      await repo.upsertDefault(
        { agentId: 'catalog.assistant', providerId: 'anthropic' },
        { tenantId: 'tenant-A', organizationId: null, userId: 'u1' },
      )

      const resultA = await repo.getDefault({ tenantId: 'tenant-A', agentId: 'catalog.assistant' })
      expect(resultA?.providerId).toBe('anthropic')

      const resultB = await repo.getDefault({ tenantId: 'tenant-B', agentId: 'catalog.assistant' })
      expect(resultB).toBeNull()
    })

    it('does not return soft-deleted rows', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)
      const ctx = { tenantId: 't1', organizationId: null, userId: 'u1' }

      await repo.upsertDefault({ agentId: 'catalog.assistant', providerId: 'openai' }, ctx)
      await repo.clearDefault({ tenantId: 't1', organizationId: null, agentId: 'catalog.assistant' })

      const result = await repo.getDefault({ tenantId: 't1', agentId: 'catalog.assistant' })
      expect(result).toBeNull()
    })

    describe('org -> tenant fallback', () => {
      it('org with own row wins over tenant-wide (organizationId: null) row', async () => {
        const em = mockEm()
        const repo = new AiAgentRuntimeOverrideRepository(em)

        await repo.upsertDefault(
          { agentId: null, providerId: 'anthropic', modelId: 'claude-haiku' },
          { tenantId: 't1', organizationId: null, userId: 'u1' },
        )
        await repo.upsertDefault(
          { agentId: null, providerId: 'openai', modelId: 'gpt-5-mini' },
          { tenantId: 't1', organizationId: 'org-1', userId: 'u1' },
        )

        const orgResult = await repo.getDefault({ tenantId: 't1', organizationId: 'org-1' })
        expect(orgResult?.organizationId).toBe('org-1')
        expect(orgResult?.providerId).toBe('openai')
        expect(orgResult?.modelId).toBe('gpt-5-mini')

        const tenantResult = await repo.getDefault({ tenantId: 't1', organizationId: null })
        expect(tenantResult?.organizationId).toBeNull()
        expect(tenantResult?.providerId).toBe('anthropic')
        expect(tenantResult?.modelId).toBe('claude-haiku')
      })

      it('org without own row inherits tenant-wide (organizationId: null) row', async () => {
        const em = mockEm()
        const repo = new AiAgentRuntimeOverrideRepository(em)

        await repo.upsertDefault(
          { agentId: null, providerId: 'anthropic', modelId: 'claude-haiku' },
          { tenantId: 't1', organizationId: null, userId: 'u1' },
        )

        const result = await repo.getDefault({ tenantId: 't1', organizationId: 'org-without-row' })
        expect(result?.organizationId).toBeNull()
        expect(result?.providerId).toBe('anthropic')
        expect(result?.modelId).toBe('claude-haiku')

        // getExact remains strictly exact on organizationId
        expect(await repo.getExact({ tenantId: 't1', organizationId: 'org-without-row' })).toBeNull()
        expect((await repo.getExact({ tenantId: 't1', organizationId: null }))?.providerId).toBe('anthropic')
      })

      it('prefers org-scoped rows over tenant-scoped rows and agent-specific over agentId: null', async () => {
        const em = mockEm()
        const repo = new AiAgentRuntimeOverrideRepository(em)

        await repo.upsertDefault(
          { agentId: null, providerId: 'anthropic', modelId: 'tenant-default' },
          { tenantId: 't1', organizationId: null, userId: 'u1' },
        )
        await repo.upsertDefault(
          { agentId: 'catalog.assistant', providerId: 'openai', modelId: 'tenant-agent' },
          { tenantId: 't1', organizationId: null, userId: 'u1' },
        )

        // Org with no rows falls back to tenant-wide agent row before tenant-wide default
        const fromTenantAgent = await repo.getDefault({
          tenantId: 't1',
          organizationId: 'org-1',
          agentId: 'catalog.assistant',
        })
        expect(fromTenantAgent?.providerId).toBe('openai')
        expect(fromTenantAgent?.modelId).toBe('tenant-agent')

        // Adding an org-scoped default beats tenant-wide rows for that org
        await repo.upsertDefault(
          { agentId: null, providerId: 'google', modelId: 'org-default' },
          { tenantId: 't1', organizationId: 'org-1', userId: 'u1' },
        )
        const fromOrgDefault = await repo.getDefault({
          tenantId: 't1',
          organizationId: 'org-1',
          agentId: 'catalog.assistant',
        })
        expect(fromOrgDefault?.organizationId).toBe('org-1')
        expect(fromOrgDefault?.providerId).toBe('google')
        expect(fromOrgDefault?.modelId).toBe('org-default')

        // Adding an org-scoped agent row beats org-scoped default
        await repo.upsertDefault(
          { agentId: 'catalog.assistant', providerId: 'openai', modelId: 'org-agent' },
          { tenantId: 't1', organizationId: 'org-1', userId: 'u1' },
        )
        const fromOrgAgent = await repo.getDefault({
          tenantId: 't1',
          organizationId: 'org-1',
          agentId: 'catalog.assistant',
        })
        expect(fromOrgAgent?.organizationId).toBe('org-1')
        expect(fromOrgAgent?.providerId).toBe('openai')
        expect(fromOrgAgent?.modelId).toBe('org-agent')
      })

      it('clearing org row falls back to tenant-wide row without deleting or mutating it', async () => {
        const em = mockEm()
        const repo = new AiAgentRuntimeOverrideRepository(em)

        await repo.upsertDefault(
          { agentId: null, providerId: 'anthropic', modelId: 'claude-haiku' },
          { tenantId: 't1', organizationId: null, userId: 'u1' },
        )
        await repo.upsertDefault(
          { agentId: null, providerId: 'openai', modelId: 'gpt-5-mini' },
          { tenantId: 't1', organizationId: 'org-1', userId: 'u1' },
        )

        const cleared = await repo.clearDefault({ tenantId: 't1', organizationId: 'org-1' })
        expect(cleared).toBe(true)

        // Org exact row is gone; tenant-wide exact row is intact
        expect(await repo.getExact({ tenantId: 't1', organizationId: 'org-1' })).toBeNull()
        const tenantExact = await repo.getExact({ tenantId: 't1', organizationId: null })
        expect(tenantExact?.providerId).toBe('anthropic')
        expect(tenantExact?.modelId).toBe('claude-haiku')

        // Subsequent clear on org-1 is a no-op and never touches tenant-wide row
        expect(await repo.clearDefault({ tenantId: 't1', organizationId: 'org-1' })).toBe(false)
        expect((await repo.getExact({ tenantId: 't1', organizationId: null }))?.providerId).toBe('anthropic')

        // getDefault for org-1 now inherits the intact tenant-wide row
        const fallback = await repo.getDefault({ tenantId: 't1', organizationId: 'org-1' })
        expect(fallback?.organizationId).toBeNull()
        expect(fallback?.providerId).toBe('anthropic')
        expect(fallback?.modelId).toBe('claude-haiku')
      })

      it('does not mix tenant modelId onto an org row pinned to a different providerId', async () => {
        const em = mockEm()
        const repo = new AiAgentRuntimeOverrideRepository(em)

        await repo.upsertDefault(
          { agentId: null, providerId: 'anthropic', modelId: 'claude-haiku' },
          { tenantId: 't1', organizationId: null, userId: 'u1' },
        )
        await repo.upsertDefault(
          { agentId: null, providerId: 'openai', modelId: null },
          { tenantId: 't1', organizationId: 'org-1', userId: 'u1' },
        )

        const resolved = await repo.getDefault({ tenantId: 't1', organizationId: 'org-1' })
        expect(resolved?.providerId).toBe('openai')
        expect(resolved?.modelId).toBeNull()
      })

      it('preserves strict cross-tenant isolation during org -> tenant fallback', async () => {
        const em = mockEm()
        const repo = new AiAgentRuntimeOverrideRepository(em)

        await repo.upsertDefault(
          { agentId: null, providerId: 'anthropic', modelId: 'claude-haiku' },
          { tenantId: 'tenant-A', organizationId: null, userId: 'u1' },
        )

        expect(await repo.getDefault({ tenantId: 'tenant-B', organizationId: 'org-1' })).toBeNull()
        expect(await repo.getDefault({ tenantId: '', organizationId: 'org-1' })).toBeNull()
      })

      it('inherits tenant-wide inputModeration and loop overrides when org row sets all model axes', async () => {
        const em = mockEm()
        const repo = new AiAgentRuntimeOverrideRepository(em)

        await repo.upsertDefault(
          {
            agentId: null,
            providerId: 'anthropic',
            modelId: 'claude-haiku',
            inputModeration: true,
            loopMaxSteps: 6,
            loopMaxTokens: 4000,
          },
          { tenantId: 't1', organizationId: null, userId: 'u1' },
        )
        await repo.upsertDefault(
          {
            agentId: null,
            providerId: 'openai',
            modelId: 'gpt-5-mini',
            baseURL: 'https://org-proxy.example.invalid/v1',
          },
          { tenantId: 't1', organizationId: 'org-1', userId: 'u1' },
        )

        const resolved = await repo.getDefault({ tenantId: 't1', organizationId: 'org-1' })
        expect(resolved?.providerId).toBe('openai')
        expect(resolved?.modelId).toBe('gpt-5-mini')
        expect(resolved?.baseUrl).toBe('https://org-proxy.example.invalid/v1')
        expect(resolved?.inputModeration).toBe(true)
        expect(resolved?.loopMaxSteps).toBe(6)
        expect(resolved?.loopMaxTokens).toBe(4000)

        // Explicit org-level false overrides tenant-wide true
        await repo.upsertDefault(
          { agentId: null, inputModeration: false, loopMaxSteps: 3 },
          { tenantId: 't1', organizationId: 'org-1', userId: 'u1' },
        )
        const overridden = await repo.getDefault({ tenantId: 't1', organizationId: 'org-1' })
        expect(overridden?.inputModeration).toBe(false)
        expect(overridden?.loopMaxSteps).toBe(3)
        expect(overridden?.loopMaxTokens).toBe(4000)
      })
    })
  })

  describe('upsertDefault', () => {
    it('inserts a new row on first call', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)
      const ctx = { tenantId: 't1', organizationId: null, userId: 'u1' }

      const row = await repo.upsertDefault({ agentId: null, providerId: 'anthropic', modelId: 'claude-haiku' }, ctx)
      expect(row.providerId).toBe('anthropic')
      expect(row.modelId).toBe('claude-haiku')
      expect(row.tenantId).toBe('t1')
    })

    it('updates existing row in place (upsert)', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)
      const ctx = { tenantId: 't1', organizationId: null, userId: 'u1' }

      await repo.upsertDefault({ agentId: null, providerId: 'anthropic' }, ctx)
      const updated = await repo.upsertDefault({ agentId: null, providerId: 'openai', modelId: 'gpt-5-mini' }, ctx)

      expect(updated.providerId).toBe('openai')
      expect(updated.modelId).toBe('gpt-5-mini')
    })

    it('throws for unknown provider id', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)
      const ctx = { tenantId: 't1', organizationId: null, userId: 'u1' }

      await expect(
        repo.upsertDefault({ agentId: null, providerId: 'unknown-provider' }, ctx),
      ).rejects.toThrow(AiAgentRuntimeOverrideValidationError)
    })

    it('accepts null providerId (clear the axis)', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)
      const ctx = { tenantId: 't1', organizationId: null, userId: 'u1' }

      const row = await repo.upsertDefault({ agentId: null, providerId: null, modelId: 'gpt-5-mini' }, ctx)
      expect(row.providerId).toBeNull()
      expect(row.modelId).toBe('gpt-5-mini')
    })

    it('requires tenantId', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)

      await expect(
        repo.upsertDefault({ agentId: null }, { tenantId: '', organizationId: null }),
      ).rejects.toThrow(/tenantId/)
    })
  })

  describe('clearDefault', () => {
    it('returns false when no active row exists', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)
      const cleared = await repo.clearDefault({ tenantId: 't1', organizationId: null })
      expect(cleared).toBe(false)
    })

    it('soft-deletes the row and returns true', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)
      const ctx = { tenantId: 't1', organizationId: null, userId: 'u1' }

      await repo.upsertDefault({ agentId: null, providerId: 'anthropic' }, ctx)

      const cleared = await repo.clearDefault({ tenantId: 't1', organizationId: null })
      expect(cleared).toBe(true)

      const result = await repo.getDefault({ tenantId: 't1' })
      expect(result).toBeNull()
    })

    it('returns false when tenantId is missing', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)
      const cleared = await repo.clearDefault({ tenantId: '' })
      expect(cleared).toBe(false)
    })

    it('only clears the matching (org, agent) row and leaves others untouched', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)
      const ctx = { tenantId: 't1', organizationId: null, userId: 'u1' }

      await repo.upsertDefault({ agentId: null, providerId: 'anthropic' }, ctx)
      await repo.upsertDefault({ agentId: 'catalog.assistant', providerId: 'openai' }, ctx)

      await repo.clearDefault({ tenantId: 't1', organizationId: null, agentId: 'catalog.assistant' })

      const tenantDefault = await repo.getDefault({ tenantId: 't1' })
      expect(tenantDefault?.providerId).toBe('anthropic')

      const agentRow = await repo.getDefault({ tenantId: 't1', agentId: 'catalog.assistant' })
      expect(agentRow?.providerId).toBe('anthropic')
    })
  })

  describe('cross-tenant isolation guarantee', () => {
    it('two distinct tenants share no rows', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)

      await repo.upsertDefault(
        { agentId: null, providerId: 'anthropic', modelId: 'claude-haiku' },
        { tenantId: 'tenant-1', organizationId: null },
      )
      await repo.upsertDefault(
        { agentId: null, providerId: 'openai', modelId: 'gpt-5-mini' },
        { tenantId: 'tenant-2', organizationId: null },
      )

      const r1 = await repo.getDefault({ tenantId: 'tenant-1' })
      const r2 = await repo.getDefault({ tenantId: 'tenant-2' })

      expect(r1?.providerId).toBe('anthropic')
      expect(r2?.providerId).toBe('openai')

      expect(r1?.tenantId).toBe('tenant-1')
      expect(r2?.tenantId).toBe('tenant-2')
    })

    it('clearing for tenant-1 does not affect tenant-2', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)

      await repo.upsertDefault(
        { agentId: null, providerId: 'anthropic' },
        { tenantId: 'tenant-1', organizationId: null },
      )
      await repo.upsertDefault(
        { agentId: null, providerId: 'openai' },
        { tenantId: 'tenant-2', organizationId: null },
      )

      await repo.clearDefault({ tenantId: 'tenant-1', organizationId: null })

      expect(await repo.getDefault({ tenantId: 'tenant-1' })).toBeNull()
      expect((await repo.getDefault({ tenantId: 'tenant-2' }))?.providerId).toBe('openai')
    })
  })

  it('returns the AiAgentRuntimeOverride entity type', async () => {
    // Smoke test that the entity class is importable and the mock returns a
    // shaped object the repository trusts to be an entity instance.
    void AiAgentRuntimeOverride
  })
})

describe('AiAgentRuntimeOverrideRepository — loop override validation (Phase 1782-3)', () => {
  describe('loopStopWhenJson validation', () => {
    it('accepts valid stepCount items', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)
      const ctx = { tenantId: 't1', organizationId: null, userId: 'u1' }

      await expect(
        repo.upsertDefault(
          {
            agentId: 'catalog.assistant',
            loopStopWhenJson: [{ kind: 'stepCount', count: 5 }],
          },
          ctx,
        ),
      ).resolves.toBeDefined()
    })

    it('accepts valid hasToolCall items', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)
      const ctx = { tenantId: 't1', organizationId: null, userId: 'u1' }

      await expect(
        repo.upsertDefault(
          {
            agentId: 'catalog.assistant',
            loopStopWhenJson: [{ kind: 'hasToolCall', toolName: 'catalog.update_product' }],
          },
          ctx,
        ),
      ).resolves.toBeDefined()
    })

    it('rejects kind "custom" with invalid_loop_override', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)
      const ctx = { tenantId: 't1', organizationId: null, userId: 'u1' }

      await expect(
        repo.upsertDefault(
          {
            agentId: 'catalog.assistant',
            loopStopWhenJson: [{ kind: 'custom', stop: () => false } as any],
          },
          ctx,
        ),
      ).rejects.toMatchObject({ name: 'AiAgentRuntimeOverrideValidationError', code: 'invalid_loop_override' })
    })

    it('rejects unknown kind with invalid_loop_override', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)
      const ctx = { tenantId: 't1', organizationId: null, userId: 'u1' }

      await expect(
        repo.upsertDefault(
          {
            agentId: 'catalog.assistant',
            loopStopWhenJson: [{ kind: 'unknownKind' } as any],
          },
          ctx,
        ),
      ).rejects.toMatchObject({ name: 'AiAgentRuntimeOverrideValidationError', code: 'invalid_loop_override' })
    })

    it('rejects stepCount without numeric count', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)
      const ctx = { tenantId: 't1', organizationId: null, userId: 'u1' }

      await expect(
        repo.upsertDefault(
          {
            agentId: 'catalog.assistant',
            loopStopWhenJson: [{ kind: 'stepCount' } as any],
          },
          ctx,
        ),
      ).rejects.toMatchObject({ code: 'invalid_loop_override' })
    })

    it('rejects hasToolCall without string toolName', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)
      const ctx = { tenantId: 't1', organizationId: null, userId: 'u1' }

      await expect(
        repo.upsertDefault(
          {
            agentId: 'catalog.assistant',
            loopStopWhenJson: [{ kind: 'hasToolCall' } as any],
          },
          ctx,
        ),
      ).rejects.toMatchObject({ code: 'invalid_loop_override' })
    })
  })

  describe('loopActiveToolsJson validation', () => {
    it('accepts valid tool names', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)
      const ctx = { tenantId: 't1', organizationId: null, userId: 'u1' }

      await expect(
        repo.upsertDefault(
          {
            agentId: 'catalog.assistant',
            loopActiveToolsJson: ['catalog.list_products', 'search.hybrid_search'],
            agentAllowedTools: ['catalog.list_products', 'search.hybrid_search', 'meta.describe_agent'],
          },
          ctx,
        ),
      ).resolves.toBeDefined()
    })

    it('rejects tools outside the agent allowlist when agentAllowedTools is provided', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)
      const ctx = { tenantId: 't1', organizationId: null, userId: 'u1' }

      await expect(
        repo.upsertDefault(
          {
            agentId: 'catalog.assistant',
            loopActiveToolsJson: ['catalog.list_products', 'admin.delete_all'],
            agentAllowedTools: ['catalog.list_products'],
          },
          ctx,
        ),
      ).rejects.toMatchObject({ code: 'invalid_loop_override' })
    })

    it('accepts without agentAllowedTools (allowlist validation skipped)', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)
      const ctx = { tenantId: 't1', organizationId: null, userId: 'u1' }

      await expect(
        repo.upsertDefault(
          {
            agentId: 'catalog.assistant',
            loopActiveToolsJson: ['any.tool'],
          },
          ctx,
        ),
      ).resolves.toBeDefined()
    })

    it('rejects non-array values', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)
      const ctx = { tenantId: 't1', organizationId: null, userId: 'u1' }

      await expect(
        repo.upsertDefault(
          {
            agentId: 'catalog.assistant',
            loopActiveToolsJson: 'not-an-array' as any,
          },
          ctx,
        ),
      ).rejects.toMatchObject({ code: 'invalid_loop_override' })
    })
  })

  describe('loop columns persisted on upsert', () => {
    it('stores all loop columns on insert', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)
      const ctx = { tenantId: 't1', organizationId: null, userId: 'u1' }

      const row = await repo.upsertDefault(
        {
          agentId: 'catalog.assistant',
          loopDisabled: true,
          loopMaxSteps: 3,
          loopMaxToolCalls: 10,
          loopMaxWallClockMs: 30000,
          loopMaxTokens: 50000,
          loopStopWhenJson: [{ kind: 'stepCount', count: 3 }],
          loopActiveToolsJson: ['catalog.list_products'],
          agentAllowedTools: ['catalog.list_products'],
        },
        ctx,
      )

      expect(row.loopDisabled).toBe(true)
      expect(row.loopMaxSteps).toBe(3)
      expect(row.loopMaxToolCalls).toBe(10)
      expect(row.loopMaxWallClockMs).toBe(30000)
      expect(row.loopMaxTokens).toBe(50000)
      expect(row.loopStopWhenJson).toEqual([{ kind: 'stepCount', count: 3 }])
      expect(row.loopActiveToolsJson).toEqual(['catalog.list_products'])
    })

    it('updates existing loop columns on second upsert', async () => {
      const em = mockEm()
      const repo = new AiAgentRuntimeOverrideRepository(em)
      const ctx = { tenantId: 't1', organizationId: null, userId: 'u1' }

      await repo.upsertDefault({ agentId: 'catalog.assistant', loopDisabled: false }, ctx)
      const updated = await repo.upsertDefault({ agentId: 'catalog.assistant', loopDisabled: true }, ctx)
      expect(updated.loopDisabled).toBe(true)
    })
  })
})


describe('runtime override optimistic versions', () => {
  it('uses the scoped command guard before changing or clearing a locked row', async () => {
    const manager = mockEm()
    const enforce = jest.fn().mockRejectedValue(new CrudHttpError(409, { code: 'record_lock_conflict' }))
    const container = createContainer().register({ commandOptimisticLockGuardService: asValue({ enforce }) })
    const request = new Request('http://localhost/api/ai_assistant/settings')
    const repository = new AiAgentRuntimeOverrideRepository(manager, container, request)
    const scope = { tenantId: 'tenant-1', organizationId: 'org-1', agentId: 'catalog.assistant' }
    const initial = await repository.upsertDefault({ agentId: scope.agentId, modelId: 'original' }, scope)

    await expect(repository.upsertDefault({ agentId: scope.agentId, modelId: 'changed' }, scope))
      .rejects.toMatchObject({ status: 409, body: { code: 'record_lock_conflict' } })
    await expect(repository.clearDefault(scope))
      .rejects.toMatchObject({ status: 409, body: { code: 'record_lock_conflict' } })
    expect(enforce).toHaveBeenCalledTimes(2)
    expect(enforce).toHaveBeenCalledWith({
      resourceKind: 'ai_assistant.agent_runtime_override',
      resourceId: initial.id,
      current: initial.updatedAt,
      request,
      expected: undefined,
    })
    expect((await repository.getExact(scope))?.modelId).toBe('original')
  })

  it('validates merged provider and model before persisting a partial update', async () => {
    const manager = mockEm()
    const repository = new AiAgentRuntimeOverrideRepository(manager)
    const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
    await repository.upsertDefault({ providerId: 'openai', modelId: 'existing' }, scope)
    await repository.upsertDefault({ providerId: 'anthropic', modelId: 'newer' }, scope)
    const validateModelSelection = jest.fn(() => { throw new Error('[internal] selected model does not allow this URL') })

    await expect(repository.upsertDefault({ baseURL: 'https://proxy.example.invalid' }, { ...scope, validateModelSelection }))
      .rejects.toThrow('[internal] selected model does not allow this URL')
    expect(validateModelSelection).toHaveBeenCalledWith({ providerId: 'anthropic', modelId: 'newer' })
    expect((await repository.getExact(scope))?.baseUrl).toBeNull()
  })

  it('preserves a newer model when a stale editor saves or clears', async () => {
    const manager = mockEm()
    const repository = new AiAgentRuntimeOverrideRepository(manager)
    const scope = { tenantId: 'version-tenant', organizationId: 'version-org' }
    const first = await repository.upsertDefault({ providerId: 'openai', modelId: 'gpt-4o-mini' }, scope)
    const expectedUpdatedAt = first.updatedAt.toISOString()
    const second = await repository.upsertDefault({ modelId: 'gpt-4o' }, { ...scope, expectedUpdatedAt })
    expect(second.updatedAt.toISOString()).not.toBe(expectedUpdatedAt)
    await expect(repository.upsertDefault({ modelId: 'gpt-4o-mini', baseURL: 'https://proxy.example.invalid' }, { ...scope, expectedUpdatedAt }))
      .rejects.toMatchObject({ status: 409, body: { code: 'optimistic_lock_conflict' } })
    await expect(repository.clearDefault({ ...scope, expectedUpdatedAt }))
      .rejects.toMatchObject({ status: 409 })
    expect((await repository.getExact(scope))?.modelId).toBe('gpt-4o')
    expect((await repository.getExact(scope))?.baseUrl).toBeNull()
  })
})

it('inherits the tenant model for policy-only rows and keeps independent controls on clear', async () => {
  const repository = new AiAgentRuntimeOverrideRepository(mockEm())
  const scope = { tenantId: 't1', organizationId: 'o1' }
  const agentId = 'catalog.assistant'
  await repository.upsertDefault({ providerId: 'openai', modelId: 'tenant' }, scope)
  await repository.upsertDefault({ agentId, loopDisabled: true, inputModeration: true, modelId: 'custom' }, scope)
  expect((await repository.getDefault({ ...scope, agentId }))?.providerId).toBe('openai')
  await repository.clearDefault({ ...scope, agentId })
  expect(await repository.getExact({ ...scope, agentId })).toMatchObject({
    loopDisabled: true, inputModeration: true, modelId: null, providerId: null,
  })
  expect((await repository.getDefault({ ...scope, agentId }))?.modelId).toBe('tenant')
})
