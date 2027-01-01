export { }

import { FeatureToggle } from '../../data/entities'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'

async function transactional<Result>(this: { flush?: () => Promise<void> }, work: (manager: unknown) => Promise<Result>) {
    const result = await work(this)
    await this.flush?.()
    return result
}

const registerCommand = jest.fn()
const invalidateIsEnabledCacheByIdentifierTag = jest.fn().mockResolvedValue(undefined)
const isFeatureToggleCacheDisabled = jest.fn().mockReturnValue(false)

jest.mock('@open-mercato/shared/lib/commands', () => ({
    registerCommand,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
    resolveTranslations: jest.fn().mockResolvedValue({
        translate: (_key: string, fallback?: string) => fallback ?? _key,
    }),
}))

jest.mock('../../lib/feature-flag-check', () => {
    return {
        invalidateIsEnabledCacheByIdentifierTag,
        isFeatureToggleCacheDisabled,
    }
})

jest.mock('@open-mercato/shared/lib/commands/undo', () => ({
    extractUndoPayload: jest.fn((logEntry) => logEntry?.payload?.undo),
}))



describe('feature_toggles.global commands', () => {
    beforeEach(() => {
        jest.clearAllMocks()
        isFeatureToggleCacheDisabled.mockReturnValue(false)
        jest.resetModules()
    })

    describe('createToggleCommand', () => {
        it('creates a feature toggle successfully', async () => {
            let createCommand: any
            jest.isolateModules(() => {
                require('../global')
                createCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'feature_toggles.global.create')?.[0]
            })
            expect(createCommand).toBeDefined()

            const em = {
                fork: jest.fn().mockReturnThis(),
                create: jest.fn((_ctor, data) => ({ ...data, id: 'new-toggle-id' })),
                persist: jest.fn(),
                flush: jest.fn().mockResolvedValue(undefined),
                findOne: jest.fn(),
            }
            const dataEngine = {
                markOrmEntityChange: jest.fn(),
            }

            const container = {
                resolve: jest.fn((token: string) => {
                    if (token === 'em') return em
                    if (token === 'dataEngine') return dataEngine
                    if (token === 'featureTogglesService') return { invalidateIsEnabledCacheByIdentifierTag }
                    return undefined
                }),
            }

            const ctx: any = {
                container,
                auth: { isSuperAdmin: true, tenantId: 'actor-tenant-id' },
            }

            const input = {
                identifier: 'test_feature',
                name: 'Test Feature',
                description: 'A test feature toggle',
                category: 'testing',
                defaultValue: true,

                type: 'boolean',
            }

            const result = await createCommand.execute(input, ctx)

            expect(result).toEqual({ toggleId: 'new-toggle-id' })
            expect(em.create).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({
                identifier: 'test_feature',
                name: 'Test Feature',
                defaultValue: true,

                type: 'boolean'
            }))
            expect(em.persist).toHaveBeenCalled()
            expect(em.flush).toHaveBeenCalled()
            expect(dataEngine.markOrmEntityChange).toHaveBeenCalledWith(expect.objectContaining({
                action: 'created',
                entity: expect.objectContaining({ id: 'new-toggle-id' }),
                identifiers: expect.objectContaining({ id: 'new-toggle-id', organizationId: null, tenantId: null }),
                indexer: expect.objectContaining({ entityType: 'feature_toggles:feature_toggle' }),
            }))
        })

        it('rejects a non-super-admin caller with 403 and never writes (issue #2266)', async () => {
            let createCommand: any
            let updateCommand: any
            let deleteCommand: any
            jest.isolateModules(() => {
                require('../global')
                createCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'feature_toggles.global.create')?.[0]
                updateCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'feature_toggles.global.update')?.[0]
                deleteCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'feature_toggles.global.delete')?.[0]
            })

            const em = {
                fork: jest.fn().mockReturnThis(),
                create: jest.fn(),
                persist: jest.fn(),
                remove: jest.fn(),
                flush: jest.fn().mockResolvedValue(undefined),
                findOne: jest.fn(),
                find: jest.fn(),
            }
            const container = { resolve: jest.fn(() => em) }
            // Tenant admin (not super-admin) — the cross-tenant escalation vector.
            const ctx: any = { container, auth: { isSuperAdmin: false, tenantId: 'tenant-a' } }

            await expect(
                createCommand.execute({ identifier: 'x', name: 'X', type: 'boolean', defaultValue: true }, ctx),
            ).rejects.toMatchObject({ status: 403 })

            await expect(
                updateCommand.execute({ id: '123e4567-e89b-12d3-a456-426614174000' }, ctx),
            ).rejects.toMatchObject({ status: 403 })

            await expect(
                deleteCommand.execute({ id: '123e4567-e89b-12d3-a456-426614174000' }, ctx),
            ).rejects.toMatchObject({ status: 403 })

            // The guard must short-circuit before any persistence work.
            expect(em.flush).not.toHaveBeenCalled()
            expect(em.persist).not.toHaveBeenCalled()
            expect(em.remove).not.toHaveBeenCalled()
        })

        it('allows a trusted system actor (no auth) to create global toggles for seeding (issue #2278)', async () => {
            let createCommand: any
            jest.isolateModules(() => {
                require('../global')
                createCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'feature_toggles.global.create')?.[0]
            })

            const em = {
                fork: jest.fn().mockReturnThis(),
                create: jest.fn((_ctor, data) => ({ ...data, id: 'seeded-toggle-id' })),
                persist: jest.fn(),
                flush: jest.fn().mockResolvedValue(undefined),
                findOne: jest.fn(),
            }
            const dataEngine = {
                markOrmEntityChange: jest.fn(),
            }
            const container = {
                resolve: jest.fn((token: string) => {
                    if (token === 'em') return em
                    if (token === 'dataEngine') return dataEngine
                    if (token === 'featureTogglesService') return { invalidateIsEnabledCacheByIdentifierTag }
                    return undefined
                }),
            }
            // CLI seeding context: no authenticated actor, explicit systemActor flag.
            const ctx: any = { container, auth: null, systemActor: true }

            const result = await createCommand.execute(
                { identifier: 'seeded_feature', name: 'Seeded Feature', type: 'boolean', defaultValue: true },
                ctx,
            )

            expect(result).toEqual({ toggleId: 'seeded-toggle-id' })
            expect(em.persist).toHaveBeenCalled()
            expect(em.flush).toHaveBeenCalled()
            expect(dataEngine.markOrmEntityChange).toHaveBeenCalledWith(expect.objectContaining({
                action: 'created',
                entity: expect.objectContaining({ id: 'seeded-toggle-id' }),
                identifiers: expect.objectContaining({ id: 'seeded-toggle-id', organizationId: null, tenantId: null }),
                indexer: expect.objectContaining({ entityType: 'feature_toggles:feature_toggle' }),
            }))
        })

        it('soft-deletes creation and redoes the retained row without removing overrides', async () => {
            let createCommand!: CommandHandler<unknown, { toggleId: string }>
            jest.isolateModules(() => {
                require('../global')
                createCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'feature_toggles.global.create')?.[0]
            })

            const toggleId = 'new-toggle-id'
            const existingToggle = {
                id: toggleId,
                identifier: 'test_feature',
                name: 'Test Feature',
                description: 'Original description',
                category: 'testing',
                type: 'json',
                defaultValue: { enabled: false, limit: 0 },
                createdAt: new Date('2026-01-01T00:00:00Z'),
                deletedAt: null as Date | null,
            }
            const snapshot = { ...existingToggle }
            const potentialOverrides = [{ id: 'o1', toggle: existingToggle, tenantId: 'tenant-1', value: false }]

            const em = {
                transactional,
                fork: jest.fn().mockReturnThis(),
                findOne: jest.fn().mockResolvedValue(existingToggle),
                find: jest.fn().mockResolvedValue(potentialOverrides),
                remove: jest.fn(),
                create: jest.fn(),
                persist: jest.fn(),
                flush: jest.fn().mockResolvedValue(undefined),
                resolve: jest.fn()
            }
            const dataEngine = {
                markOrmEntityChange: jest.fn(),
            }

            const container = {
                resolve: jest.fn((token: string) => {
                    if (token === 'em') return em
                    if (token === 'dataEngine') return dataEngine
                    if (token === 'featureTogglesService') return { invalidateIsEnabledCacheByIdentifierTag }
                    return undefined
                }),
            }

            const ctx = { container, auth: { isSuperAdmin: true, tenantId: 'actor-tenant-id' } } as unknown as CommandRuntimeContext
            const logEntry = { resourceId: toggleId, snapshotAfter: snapshot }

            await createCommand.undo!({ input: {}, logEntry, ctx })

            expect(existingToggle.deletedAt).toBeInstanceOf(Date)
            expect(em.remove).not.toHaveBeenCalled()
            expect(em.flush).toHaveBeenCalled()
            expect(dataEngine.markOrmEntityChange).toHaveBeenCalledWith(expect.objectContaining({
                action: 'deleted',
                entity: existingToggle,
                identifiers: expect.objectContaining({ id: toggleId, organizationId: null, tenantId: null }),
                indexer: expect.objectContaining({ entityType: 'feature_toggles:feature_toggle' }),
            }))
            expect(invalidateIsEnabledCacheByIdentifierTag).toHaveBeenCalledWith('test_feature')

            existingToggle.name = 'Changed after creation'
            existingToggle.defaultValue = { enabled: true, limit: 5 }
            const result = await createCommand.redo!({ input: {}, logEntry, ctx })

            expect(result).toEqual({ toggleId })
            expect(existingToggle).toEqual(snapshot)
            expect(em.create).not.toHaveBeenCalled()
            expect(em.persist).not.toHaveBeenCalled()
            expect(em.remove).not.toHaveBeenCalled()
            expect(dataEngine.markOrmEntityChange).toHaveBeenLastCalledWith(expect.objectContaining({
                action: 'created',
                entity: existingToggle,
                identifiers: expect.objectContaining({ id: toggleId, organizationId: null, tenantId: null }),
                indexer: expect.objectContaining({ entityType: 'feature_toggles:feature_toggle' }),
            }))
            expect(invalidateIsEnabledCacheByIdentifierTag).toHaveBeenCalledTimes(2)

            await createCommand.undo!({ input: {}, logEntry, ctx })
            expect(existingToggle.deletedAt).toBeInstanceOf(Date)
            expect(em.remove).not.toHaveBeenCalled()
            expect(em.flush).toHaveBeenCalledTimes(3)
        })

        it('redo emits created side effects for restored toggles', async () => {
            let createCommand: any
            jest.isolateModules(() => {
                require('../global')
                createCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'feature_toggles.global.create')?.[0]
            })

            const em = {
                fork: jest.fn().mockReturnThis(),
                transactional,
                findOne: jest.fn().mockResolvedValue(null),
                create: jest.fn((_ctor, data) => ({ ...data })),
                persist: jest.fn(),
                flush: jest.fn().mockResolvedValue(undefined),
            }
            const dataEngine = {
                markOrmEntityChange: jest.fn(),
            }
            const container = {
                resolve: jest.fn((token: string) => {
                    if (token === 'em') return em
                    if (token === 'dataEngine') return dataEngine
                    if (token === 'featureTogglesService') return { invalidateIsEnabledCacheByIdentifierTag }
                    return undefined
                }),
            }
            const ctx: any = { container, auth: { isSuperAdmin: true, tenantId: 'tenant-1' } }
            const snapshot = {
                id: 'toggle-id',
                identifier: 'qa.redo',
                name: 'QA Redo',
                description: null,
                category: 'qa',
                type: 'boolean',
                defaultValue: true,
            }

            const result = await createCommand.redo({ logEntry: { snapshotAfter: snapshot }, ctx })

            expect(result).toEqual({ toggleId: 'toggle-id' })
            expect(dataEngine.markOrmEntityChange).toHaveBeenCalledWith(expect.objectContaining({
                action: 'created',
                entity: expect.objectContaining({ id: 'toggle-id', identifier: 'qa.redo' }),
                identifiers: expect.objectContaining({ id: 'toggle-id', organizationId: null, tenantId: null }),
                indexer: expect.objectContaining({ entityType: 'feature_toggles:feature_toggle' }),
            }))
            expect(invalidateIsEnabledCacheByIdentifierTag).toHaveBeenCalledWith('qa.redo')
        })

        it('redo skips feature toggle service resolution when the cache is disabled', async () => {
            isFeatureToggleCacheDisabled.mockReturnValue(true)
            let createCommand: any
            jest.isolateModules(() => {
                require('../global')
                createCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'feature_toggles.global.create')?.[0]
            })

            const em = {
                fork: jest.fn().mockReturnThis(),
                transactional,
                findOne: jest.fn().mockResolvedValue(null),
                create: jest.fn((_ctor, data) => ({ ...data })),
                persist: jest.fn(),
                flush: jest.fn().mockResolvedValue(undefined),
            }
            const dataEngine = {
                markOrmEntityChange: jest.fn(),
            }
            const container = {
                resolve: jest.fn((token: string) => {
                    if (token === 'em') return em
                    if (token === 'dataEngine') return dataEngine
                    if (token === 'featureTogglesService') throw new Error('cache service unavailable')
                    return undefined
                }),
            }
            const ctx: any = { container, auth: { isSuperAdmin: true, tenantId: 'tenant-1' } }
            const snapshot = {
                id: 'toggle-id',
                identifier: 'qa.redo',
                name: 'QA Redo',
                description: null,
                category: 'qa',
                type: 'boolean',
                defaultValue: true,
            }

            await expect(createCommand.redo({ logEntry: { snapshotAfter: snapshot }, ctx }))
                .resolves.toEqual({ toggleId: 'toggle-id' })
            expect(container.resolve).not.toHaveBeenCalledWith('featureTogglesService')
        })
    })

    describe('updateToggleCommand', () => {
        it('updates a feature toggle successfully', async () => {
            let updateCommand: any
            jest.isolateModules(() => {
                require('../global')
                updateCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'feature_toggles.global.update')?.[0]
            })
            expect(updateCommand).toBeDefined()

            const existingToggle: any = {
                id: '123e4567-e89b-12d3-a456-426614174000',
                identifier: 'test_feature',
                name: 'Old Name',
                type: 'boolean',
                defaultValue: false,
            }

            const em = {
                transactional,
                fork: jest.fn().mockReturnThis(),
                findOne: jest.fn().mockResolvedValue(existingToggle),
                flush: jest.fn().mockResolvedValue(undefined),
                resolve: jest.fn()
            }
            const dataEngine = {
                markOrmEntityChange: jest.fn(),
            }

            const container = {
                resolve: jest.fn((token: string) => {
                    if (token === 'em') return em
                    if (token === 'dataEngine') return dataEngine
                    if (token === 'featureTogglesService') return { invalidateIsEnabledCacheByIdentifierTag }
                    return undefined
                }),
            }

            const ctx: any = { container, auth: { isSuperAdmin: true, tenantId: 'actor-tenant-id' } }

            const input = {
                id: '123e4567-e89b-12d3-a456-426614174000',
                name: 'New Name',
                defaultValue: true
            }

            const result = await updateCommand.execute(input, ctx)

            expect(result).toEqual({ toggleId: '123e4567-e89b-12d3-a456-426614174000' })
            expect(em.findOne).toHaveBeenCalledWith(expect.any(Function), { id: '123e4567-e89b-12d3-a456-426614174000', deletedAt: null }, expect.objectContaining({ refresh: true }))
            expect(existingToggle.name).toBe('New Name')
            expect(existingToggle.defaultValue).toBe(true)
            expect(em.flush).toHaveBeenCalled()
            expect(dataEngine.markOrmEntityChange).toHaveBeenCalledWith(expect.objectContaining({
                action: 'updated',
                entity: existingToggle,
                identifiers: expect.objectContaining({ id: existingToggle.id, organizationId: null, tenantId: null }),
                indexer: expect.objectContaining({ entityType: 'feature_toggles:feature_toggle' }),
            }))
            expect(invalidateIsEnabledCacheByIdentifierTag).toHaveBeenCalledWith('test_feature')
        })

        it('keeps update undo side effects global for a super-admin with a selected tenant', async () => {
            let updateCommand: any
            jest.isolateModules(() => {
                require('../global')
                updateCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'feature_toggles.global.update')?.[0]
            })

            const existingToggle = {
                id: '123e4567-e89b-12d3-a456-426614174000',
                identifier: 'test_feature', type: 'boolean',
            }
            const em = {
                fork: jest.fn().mockReturnThis(),
                transactional,
                findOne: jest.fn().mockResolvedValue(existingToggle),
                flush: jest.fn().mockResolvedValue(undefined),
            }
            const dataEngine = { markOrmEntityChange: jest.fn() }
            const container = {
                resolve: jest.fn((token: string) => {
                    if (token === 'em') return em
                    if (token === 'dataEngine') return dataEngine
                    if (token === 'featureTogglesService') return { invalidateIsEnabledCacheByIdentifierTag }
                    return undefined
                }),
            }
            const ctx: any = { container, auth: { isSuperAdmin: true, tenantId: 'actor-tenant-id' } }

            await updateCommand.undo({
                logEntry: {
                    payload: {
                        undo: {
                            before: {
                                id: existingToggle.id,
                                identifier: existingToggle.identifier,
                                name: 'Test Feature',
                                description: null,
                                category: null,
                                type: 'boolean',
                                defaultValue: true,
                            },
                        },
                    },
                },
                ctx,
            })

            expect(dataEngine.markOrmEntityChange).toHaveBeenCalledWith(expect.objectContaining({
                action: 'updated',
                entity: existingToggle,
                identifiers: expect.objectContaining({ id: existingToggle.id, organizationId: null, tenantId: null }),
                indexer: expect.objectContaining({ entityType: 'feature_toggles:feature_toggle' }),
            }))
        })

        it('throws error when toggle not found', async () => {
            let updateCommand: any
            jest.isolateModules(() => {
                require('../global')
                updateCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'feature_toggles.global.update')?.[0]
            })

            const em = {
                transactional,
                fork: jest.fn().mockReturnThis(),
                findOne: jest.fn().mockResolvedValue(null),
            }

            const container = {
                resolve: jest.fn((token: string) => {
                    if (token === 'em') return em
                    return undefined
                }),
            }

            const ctx: any = { container, auth: { isSuperAdmin: true, tenantId: 'actor-tenant-id' } }

            await expect(updateCommand.execute({ id: '123e4567-e89b-12d3-a456-426614174000' }, ctx)).rejects.toThrow('Toggle not found')
        })

        const runUpdate = async (input: Record<string, unknown>, incompatible = 0) => {
            let updateCommand!: CommandHandler<unknown, { toggleId: string }>
            jest.isolateModules(() => {
                require('../global')
                updateCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'feature_toggles.global.update')?.[0]
            })
            const existingToggle = {
                id: '123e4567-e89b-12d3-a456-426614174000',
                identifier: 'test_feature',
                name: 'Test Feature',
                description: 'Stale description' as string | null,
                category: 'stale-category' as string | null,
                type: 'boolean',
                defaultValue: true,
            }
            const em = {
                transactional,
                count: jest.fn().mockResolvedValue(incompatible),
                fork: jest.fn().mockReturnThis(),
                findOne: jest.fn().mockResolvedValue(existingToggle),
                flush: jest.fn().mockResolvedValue(undefined),
            }
            const dataEngine = { markOrmEntityChange: jest.fn() }
            const container = {
                resolve: jest.fn((token: string) => {
                    if (token === 'em') return em
                    if (token === 'dataEngine') return dataEngine
                    if (token === 'featureTogglesService') return { invalidateIsEnabledCacheByIdentifierTag }
                    return undefined
                }),
            }
            const ctx = { container, auth: { isSuperAdmin: true, tenantId: 'actor-tenant-id' } } as unknown as CommandRuntimeContext
            await updateCommand.execute({ id: existingToggle.id, ...input }, ctx)
            return existingToggle
        }

        it('validates retained defaults and all overrides before changing types', async () => {
            await expect(runUpdate({ type: 'number' })).rejects.toMatchObject({ status: 400 })
            await expect(runUpdate({ defaultValue: 'false' })).rejects.toMatchObject({ status: 400 })
            await expect(runUpdate({ type: 'number', defaultValue: 1 }, 1)).rejects.toMatchObject({ status: 400 })
            expect(invalidateIsEnabledCacheByIdentifierTag).not.toHaveBeenCalled()
            await expect(runUpdate({ type: 'number', defaultValue: 0 })).resolves.toMatchObject({ type: 'number', defaultValue: 0 })
        })

        it('clears description and category when the caller sends null', async () => {
            const toggle = await runUpdate({ description: null, category: null })

            expect(toggle.description).toBeNull()
            expect(toggle.category).toBeNull()
            expect(toggle.defaultValue).toBe(true)
        })

        it('clears only the field set to null when the other nullable field is omitted', async () => {
            const descriptionCleared = await runUpdate({ description: null })
            expect(descriptionCleared.description).toBeNull()
            expect(descriptionCleared.category).toBe('stale-category')

            const categoryCleared = await runUpdate({ category: null })
            expect(categoryCleared.description).toBe('Stale description')
            expect(categoryCleared.category).toBeNull()
        })

        it('keeps description and category when the caller omits them', async () => {
            const toggle = await runUpdate({ name: 'Renamed' })

            expect(toggle.name).toBe('Renamed')
            expect(toggle.description).toBe('Stale description')
            expect(toggle.category).toBe('stale-category')
        })
    })

    describe('deleteToggleCommand', () => {
        it('soft deletes a feature toggle while preserving overrides', async () => {
            let deleteCommand: any
            jest.isolateModules(() => {
                require('../global')
                deleteCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'feature_toggles.global.delete')?.[0]
            })
            expect(deleteCommand).toBeDefined()

            const existingToggle = {
                id: '123e4567-e89b-12d3-a456-426614174000',
                identifier: 'test_feature',
            }

            const existingOverrides = [
                { id: 'override-1', toggle: existingToggle, tenantId: 'tenant-1', value: 'enabled' },
                { id: 'override-2', toggle: existingToggle, tenantId: 'tenant-2', value: 'disabled' },
            ]

            const em = {
                fork: jest.fn().mockReturnThis(),
                transactional,
                findOne: jest.fn().mockResolvedValue(existingToggle),
                find: jest.fn().mockResolvedValue(existingOverrides),
                remove: jest.fn(),
                flush: jest.fn().mockResolvedValue(undefined),
                create: jest.fn((_ctor, data) => data),
                persist: jest.fn(),
            }
            const dataEngine = {
                markOrmEntityChange: jest.fn(),
            }
            const mockCommandBus = {
                execute: jest.fn(),
                dispatch: jest.fn(),
            }
            const mockFeatureTogglesService = {
                invalidateIsEnabledCacheByIdentifierTag,
            }
            const container = {
                resolve: jest.fn((key: string) => {
                    if (key === 'em') return em
                    if (key === 'dataEngine') return dataEngine
                    if (key === 'commandBus') return mockCommandBus
                    if (key === 'featureTogglesService') return mockFeatureTogglesService
                    return null
                })
            }

            const ctx: any = { container, auth: { isSuperAdmin: true } }

            const result = await deleteCommand.execute({ id: '123e4567-e89b-12d3-a456-426614174000' }, ctx)

            expect(result).toEqual({ toggleId: '123e4567-e89b-12d3-a456-426614174000' })
            expect(em.findOne).toHaveBeenCalledWith(expect.anything(), {
                id: '123e4567-e89b-12d3-a456-426614174000',
                deletedAt: null,
            })
            expect(existingToggle).toEqual(expect.objectContaining({ deletedAt: expect.any(Date) }))
            expect(em.remove).not.toHaveBeenCalled()
            expect(em.flush).toHaveBeenCalled()
            expect(dataEngine.markOrmEntityChange).toHaveBeenCalledWith(expect.objectContaining({
                action: 'deleted',
                entity: existingToggle,
                identifiers: expect.objectContaining({ id: existingToggle.id, organizationId: null, tenantId: null }),
                indexer: expect.objectContaining({ entityType: 'feature_toggles:feature_toggle' }),
            }))
            expect(invalidateIsEnabledCacheByIdentifierTag).toHaveBeenCalledWith('test_feature')

            const prepareResult = await deleteCommand.prepare({ id: '123e4567-e89b-12d3-a456-426614174000' }, ctx)

            expect(prepareResult).toEqual({
                before: expect.objectContaining({ id: '123e4567-e89b-12d3-a456-426614174000' }),
                overrides: [
                    { id: 'override-1', toggleId: '123e4567-e89b-12d3-a456-426614174000', tenantId: 'tenant-1', value: 'enabled' },
                    { id: 'override-2', toggleId: '123e4567-e89b-12d3-a456-426614174000', tenantId: 'tenant-2', value: 'disabled' },
                ]
            })

            const logEntry = {
                payload: {
                    undo: {
                        before: {
                            id: '123e4567-e89b-12d3-a456-426614174000',
                            identifier: 'test_feature',
                            name: 'Test Feature',
                            type: 'boolean',
                            defaultValue: false,
                        },
                        overrides: [
                            { id: 'override-1', toggleId: '123e4567-e89b-12d3-a456-426614174000', tenantId: 'tenant-1', value: true },
                        ]
                    }
                }
            }

            em.findOne.mockResolvedValue(null)
            em.create.mockImplementation((entity: any, data: any) => ({ ...data }))
            em.persist.mockClear()
            em.flush.mockClear()

            const invalid = structuredClone(logEntry)
            Object.assign(invalid.payload.undo.overrides[0], { value: 'false' })
            await expect(deleteCommand.undo({ logEntry: invalid, ctx })).rejects.toMatchObject({ status: 400 })
            expect(em.persist).not.toHaveBeenCalled()

            await deleteCommand.undo({ logEntry, ctx })

            expect(em.create).toHaveBeenCalledTimes(2)
            expect(em.persist).toHaveBeenCalledTimes(2)
            expect(em.flush).toHaveBeenCalled()
            expect(dataEngine.markOrmEntityChange).toHaveBeenLastCalledWith(expect.objectContaining({
                action: 'updated',
                identifiers: expect.objectContaining({ id: existingToggle.id, organizationId: null, tenantId: null }),
                indexer: expect.objectContaining({ entityType: 'feature_toggles:feature_toggle' }),
            }))
        })

        it('throws error when toggle not found', async () => {
            let deleteCommand: any
            jest.isolateModules(() => {
                require('../global')
                deleteCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'feature_toggles.global.delete')?.[0]
            })

            const em = {
                fork: jest.fn().mockReturnThis(),
                findOne: jest.fn().mockResolvedValue(null),
            }

            const container = {
                resolve: jest.fn((token: string) => {
                    if (token === 'em') return em
                    return undefined
                }),
            }

            const ctx: any = { container, auth: { isSuperAdmin: true } }

            await expect(deleteCommand.execute({ id: '123e4567-e89b-12d3-a456-426614174000' }, ctx)).rejects.toThrow('Feature toggle not found')
        })

        it('refuses a stale delete with a 409 optimistic-lock conflict (issue #3239)', async () => {
            let deleteCommand: any
            jest.isolateModules(() => {
                require('../global')
                deleteCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'feature_toggles.global.delete')?.[0]
            })
            expect(deleteCommand).toBeDefined()

            const currentUpdatedAt = new Date('2026-06-01T10:00:00.000Z')
            const existingToggle = {
                id: '123e4567-e89b-12d3-a456-426614174000',
                identifier: 'test_feature',
                updatedAt: currentUpdatedAt,
            }
            const em = {
                fork: jest.fn().mockReturnThis(),
                findOne: jest.fn().mockResolvedValue(existingToggle),
                flush: jest.fn().mockResolvedValue(undefined),
            }
            const container = {
                resolve: jest.fn((token: string) => {
                    if (token === 'em') return em
                    return undefined
                }),
            }
            const staleUpdatedAt = '2026-05-01T08:00:00.000Z'
            const ctx: any = {
                container,
                auth: { isSuperAdmin: true },
                request: new Request('http://localhost/api/feature_toggles/global', {
                    method: 'DELETE',
                    headers: { 'x-om-ext-optimistic-lock-expected-updated-at': staleUpdatedAt },
                }),
            }

            await expect(
                deleteCommand.execute({ id: '123e4567-e89b-12d3-a456-426614174000' }, ctx),
            ).rejects.toMatchObject({ status: 409, body: { code: 'optimistic_lock_conflict' } })
            expect(em.flush).not.toHaveBeenCalled()
        })

        it('allows a delete whose lock header matches the current version (issue #3239)', async () => {
            let deleteCommand: any
            jest.isolateModules(() => {
                require('../global')
                deleteCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'feature_toggles.global.delete')?.[0]
            })
            expect(deleteCommand).toBeDefined()

            const currentUpdatedAt = new Date('2026-06-01T10:00:00.000Z')
            const existingToggle = {
                id: '123e4567-e89b-12d3-a456-426614174000',
                identifier: 'test_feature',
                updatedAt: currentUpdatedAt,
            }
            const em = {
                fork: jest.fn().mockReturnThis(),
                findOne: jest.fn().mockResolvedValue(existingToggle),
                find: jest.fn().mockResolvedValue([]),
                remove: jest.fn(),
                flush: jest.fn().mockResolvedValue(undefined),
            }
            const dataEngine = { markOrmEntityChange: jest.fn() }
            const container = {
                resolve: jest.fn((token: string) => {
                    if (token === 'em') return em
                    if (token === 'dataEngine') return dataEngine
                    if (token === 'featureTogglesService') return { invalidateIsEnabledCacheByIdentifierTag }
                    return undefined
                }),
            }
            const ctx: any = {
                container,
                auth: { isSuperAdmin: true },
                request: new Request('http://localhost/api/feature_toggles/global', {
                    method: 'DELETE',
                    headers: { 'x-om-ext-optimistic-lock-expected-updated-at': currentUpdatedAt.toISOString() },
                }),
            }

            const result = await deleteCommand.execute({ id: '123e4567-e89b-12d3-a456-426614174000' }, ctx)
            expect(result).toEqual({ toggleId: '123e4567-e89b-12d3-a456-426614174000' })
            expect(em.flush).toHaveBeenCalled()
        })
    })

    describe('replay authorization (issue #13903)', () => {
        const commandCases = [
            { id: 'feature_toggles.global.create', hasDirectRedo: true },
            { id: 'feature_toggles.global.update', hasDirectRedo: false },
            { id: 'feature_toggles.global.delete', hasDirectRedo: false },
        ] as const

        it.each(commandCases)('$id rejects non-super-admin on undo and redo via authorizeReplay and direct handlers', async ({ id, hasDirectRedo }) => {
            let cmd: CommandHandler<unknown, unknown> | undefined
            jest.isolateModules(() => {
                require('../global')
                cmd = registerCommand.mock.calls.find(([registered]) => registered.id === id)?.[0]
            })
            expect(cmd).toBeDefined()
            expect(cmd?.authorizeReplay).toBeDefined()
            const command = cmd as CommandHandler<unknown, unknown>

            const toggleId = '123e4567-e89b-12d3-a456-426614174000'
            const snapshot = {
                id: toggleId,
                identifier: 'global_flag',
                name: 'Global Flag',
                description: null,
                category: null,
                type: 'boolean',
                defaultValue: true,
            }
            const logEntry = {
                resourceId: toggleId,
                tenantId: 'tenant-a',
                organizationId: 'org-a',
                snapshotBefore: snapshot,
                snapshotAfter: snapshot,
                payload: { undo: { before: snapshot, after: snapshot } },
            }
            const em = {
                fork: jest.fn().mockReturnThis(),
                findOne: jest.fn().mockResolvedValue({ ...snapshot }),
                create: jest.fn(),
                persist: jest.fn(),
                remove: jest.fn(),
                flush: jest.fn().mockResolvedValue(undefined),
            }
            const container = { resolve: jest.fn(() => em) }
            const tenantAdminCtx = {
                container,
                auth: { isSuperAdmin: false, tenantId: 'tenant-a', orgId: 'org-a', roles: ['superadmin'] },
            } as unknown as CommandRuntimeContext

            await expect(
                Promise.resolve().then(() => command.authorizeReplay!({ operation: 'undo', input: {}, ctx: tenantAdminCtx, logEntry })),
            ).rejects.toMatchObject({ status: 403 })
            await expect(
                Promise.resolve().then(() => command.authorizeReplay!({ operation: 'redo', input: {}, ctx: tenantAdminCtx, logEntry })),
            ).rejects.toMatchObject({ status: 403 })
            await expect(command.undo!({ input: {}, ctx: tenantAdminCtx, logEntry })).rejects.toMatchObject({ status: 403 })
            if (hasDirectRedo) {
                await expect(command.redo!({ input: {}, ctx: tenantAdminCtx, logEntry })).rejects.toMatchObject({ status: 403 })
            }

            expect(em.flush).not.toHaveBeenCalled()
            expect(em.persist).not.toHaveBeenCalled()
            expect(em.remove).not.toHaveBeenCalled()

            const superAdminCtx = {
                container,
                auth: { isSuperAdmin: true, tenantId: 'tenant-a', orgId: 'org-a' },
            } as unknown as CommandRuntimeContext
            expect(() => command.authorizeReplay!({ operation: 'undo', input: {}, ctx: superAdminCtx, logEntry })).not.toThrow()
            expect(() => command.authorizeReplay!({ operation: 'redo', input: {}, ctx: superAdminCtx, logEntry })).not.toThrow()

            const systemActorCtx = { container, auth: null, systemActor: true } as unknown as CommandRuntimeContext
            expect(() => command.authorizeReplay!({ operation: 'undo', input: {}, ctx: systemActorCtx, logEntry })).not.toThrow()
            expect(() => command.authorizeReplay!({ operation: 'redo', input: {}, ctx: systemActorCtx, logEntry })).not.toThrow()
        })
    })
})
