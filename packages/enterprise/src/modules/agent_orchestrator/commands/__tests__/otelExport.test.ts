/** @jest-environment node */
import type { CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import {
  OTEL_EXPORT_CONTENT_ERRORS,
  updateOtelExportSettingsCommand,
} from '../otelExport'
import { fakeOrganizationsConnection, fakeResolveFeatureOrganizationAccess } from '../../__tests__/support/tenantWideRbac'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '66666666-6666-4666-8666-666666666666'
const USER = '33333333-3333-4333-8333-333333333333'
const CONTENT_FEATURES = ['agent_orchestrator.agents.manage', 'agent_orchestrator.trace.view_content']

function makeCtx(): CommandRuntimeContext {
  const resolveFeatureOrganizationAccess = fakeResolveFeatureOrganizationAccess({
    features: CONTENT_FEATURES,
    organizationIds: null,
  })
  const em = {
    fork: () => em,
    getConnection: () => fakeOrganizationsConnection([ORG_A, ORG_B]),
  }
  return {
    container: {
      resolve: (token: string) => {
        if (token === 'em') return em
        if (token === 'rbacService') return { resolveFeatureOrganizationAccess }
        throw new Error(`Unexpected token: ${token}`)
      },
    } as never,
    auth: { sub: USER, tenantId: TENANT, orgId: ORG_A } as CommandRuntimeContext['auth'],
    organizationScope: null,
    selectedOrganizationId: ORG_A,
    organizationIds: [ORG_A],
  }
}

describe('updateOtelExportSettingsCommand.authorizeReplay content deployment policy', () => {
  const savedContentEnv = process.env.OM_AGENT_OTEL_EXPORT_CONTENT

  afterEach(() => {
    if (savedContentEnv === undefined) {
      delete process.env.OM_AGENT_OTEL_EXPORT_CONTENT
    } else {
      process.env.OM_AGENT_OTEL_EXPORT_CONTENT = savedContentEnv
    }
  })

  it('rejects undo restoring content: full with 422 content_export_not_allowed when OM_AGENT_OTEL_EXPORT_CONTENT is disabled', async () => {
    delete process.env.OM_AGENT_OTEL_EXPORT_CONTENT
    const fullBefore = {
      enabled: true,
      destination: 'deployment' as const,
      content: 'full' as const,
      sampleRate: 1,
    }
    const metadataAfter = {
      enabled: true,
      destination: 'deployment' as const,
      content: 'metadata' as const,
      sampleRate: 1,
    }
    const logEntry = {
      tenantId: TENANT,
      organizationId: ORG_A,
      snapshotBefore: fullBefore,
      snapshotAfter: metadataAfter,
      commandPayload: {
        undo: {
          tenantId: TENANT,
          before: fullBefore,
          after: metadataAfter,
        },
      },
    } as unknown as CommandUndoLogEntry

    await expect(
      updateOtelExportSettingsCommand.authorizeReplay!({
        operation: 'undo',
        input: undefined as never,
        ctx: makeCtx(),
        logEntry,
      }),
    ).rejects.toMatchObject({
      status: 422,
      body: { error: OTEL_EXPORT_CONTENT_ERRORS.notAllowed },
    })

    process.env.OM_AGENT_OTEL_EXPORT_CONTENT = 'deny'
    await expect(
      updateOtelExportSettingsCommand.authorizeReplay!({
        operation: 'undo',
        input: undefined as never,
        ctx: makeCtx(),
        logEntry,
      }),
    ).rejects.toMatchObject({
      status: 422,
      body: { error: OTEL_EXPORT_CONTENT_ERRORS.notAllowed },
    })

    process.env.OM_AGENT_OTEL_EXPORT_CONTENT = 'allow'
    await expect(
      updateOtelExportSettingsCommand.authorizeReplay!({
        operation: 'undo',
        input: undefined as never,
        ctx: makeCtx(),
        logEntry,
      }),
    ).resolves.toBeUndefined()
  })
})
