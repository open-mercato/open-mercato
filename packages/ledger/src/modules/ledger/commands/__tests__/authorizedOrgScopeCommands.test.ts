export {}

import { LedgerAccount, LedgerAccountType } from '../../data/entities'
import { buildFakeCtx, buildFakeEm } from './support/fakeEntityManager'

const registerCommand = jest.fn()

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/commands/runCrudCommandWrite', () => ({
  runCrudCommandWrite: jest.fn(async ({ phases }: { phases: Array<() => unknown> }) => {
    for (const phase of phases) await phase()
  }),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const TYPE_A_ID = '44444444-4444-4444-8444-444444444444'
const ACCOUNT_A_ID = '55555555-5555-4555-8555-555555555555'

type RegisteredCommand = {
  id: string
  execute: (input: unknown, ctx: unknown) => Promise<unknown>
  buildLog?: (args: { input: unknown; result: unknown; ctx: unknown }) => Promise<{ organizationId?: string | null; tenantId?: string | null } | null>
}

function loadCommands(modulePath: '../ledgerAccounts' | '../ledgerAccountTypes'): Map<string, RegisteredCommand> {
  const commands = new Map<string, RegisteredCommand>()
  registerCommand.mockClear()
  jest.isolateModules(() => {
    require(modulePath)
    for (const [cmd] of registerCommand.mock.calls as Array<[RegisteredCommand]>) {
      commands.set(cmd.id, cmd)
    }
  })
  return commands
}

describe('ledger account & account-type commands — strict target organization enforcement', () => {
  it('refuses updating or deleting an Org A account when scoped to Org B even if both orgs are allowed', async () => {
    const em = buildFakeEm()
    em.seed(LedgerAccountType, {
      id: TYPE_A_ID,
      organizationId: ORG_A,
      tenantId: TENANT,
      number: '101',
      name: 'Cash',
      normalBalance: 'DEBIT',
      accountGroupId: null,
      deletedAt: null,
    })
    em.seed(LedgerAccount, {
      id: ACCOUNT_A_ID,
      organizationId: ORG_A,
      tenantId: TENANT,
      number: '101-1',
      accountTypeId: TYPE_A_ID,
      description: 'Org A account',
      deletedAt: null,
    })
    const { ctx } = buildFakeCtx(em, { organizationId: ORG_B, tenantId: TENANT })
    ctx.organizationScope = {
      selectedId: ORG_B,
      tenantId: TENANT,
      filterIds: [ORG_B],
      allowedIds: [ORG_A, ORG_B],
    }

    const commands = loadCommands('../ledgerAccounts')

    await expect(
      commands.get('ledger.updateLedgerAccount')!.execute(
        { id: ACCOUNT_A_ID, organizationId: ORG_B, tenantId: TENANT, description: 'Tampered' },
        ctx,
      ),
    ).rejects.toMatchObject({ status: 404 })

    await expect(
      commands.get('ledger.deleteLedgerAccount')!.execute(
        { id: ACCOUNT_A_ID, organizationId: ORG_B, tenantId: TENANT },
        ctx,
      ),
    ).rejects.toMatchObject({ status: 404 })

    // Also when organizationId/tenantId are omitted from direct command input
    await expect(
      commands.get('ledger.updateLedgerAccount')!.execute(
        { id: ACCOUNT_A_ID, description: 'Tampered omitted scope' },
        ctx,
      ),
    ).rejects.toMatchObject({ status: 404 })

    await expect(
      commands.get('ledger.deleteLedgerAccount')!.execute(
        { id: ACCOUNT_A_ID },
        ctx,
      ),
    ).rejects.toMatchObject({ status: 404 })
  })

  it('refuses updating or deleting an Org A account type when scoped to Org B even if both orgs are allowed', async () => {
    const em = buildFakeEm()
    em.seed(LedgerAccountType, {
      id: TYPE_A_ID,
      organizationId: ORG_A,
      tenantId: TENANT,
      number: '101',
      name: 'Cash',
      normalBalance: 'DEBIT',
      accountGroupId: null,
      deletedAt: null,
    })
    const { ctx } = buildFakeCtx(em, { organizationId: ORG_B, tenantId: TENANT })
    ctx.organizationScope = {
      selectedId: ORG_B,
      tenantId: TENANT,
      filterIds: [ORG_B],
      allowedIds: [ORG_A, ORG_B],
    }

    const commands = loadCommands('../ledgerAccountTypes')

    await expect(
      commands.get('ledger.updateLedgerAccountType')!.execute(
        { id: TYPE_A_ID, organizationId: ORG_B, tenantId: TENANT, name: 'Tampered' },
        ctx,
      ),
    ).rejects.toMatchObject({ status: 404 })

    await expect(
      commands.get('ledger.deleteLedgerAccountType')!.execute(
        { id: TYPE_A_ID, organizationId: ORG_B, tenantId: TENANT },
        ctx,
      ),
    ).rejects.toMatchObject({ status: 404 })
  })

  it('buildLog never falls back to raw auth.orgId when selectedOrganizationId is null', async () => {
    const em = buildFakeEm()
    const { ctx } = buildFakeCtx(em, { organizationId: ORG_A, tenantId: TENANT })
    ctx.selectedOrganizationId = null
    ctx.organizationScope = { selectedId: null, tenantId: TENANT, filterIds: null, allowedIds: null }

    const accountCommands = loadCommands('../ledgerAccounts')
    const log = await accountCommands.get('ledger.deleteLedgerAccount')!.buildLog!({
      input: { id: ACCOUNT_A_ID },
      result: { ledgerAccountId: ACCOUNT_A_ID },
      ctx,
    })
    expect(log?.organizationId).toBeNull()
  })
})
