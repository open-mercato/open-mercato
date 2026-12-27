import { expect, test as base, type APIRequestContext, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot';
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime';
import { createCompanyFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import type { AiAgentDefinition } from '../../lib/ai-agent-definition';
import type { AiToolDefinition } from '../../lib/types';
import {
  deletePendingActionInDb,
  readPendingActionStateInDb,
  seedPendingActionInDb,
} from './helpers/aiAssistantFixtures';
import { openPlaygroundApproval } from './helpers/playgroundApproval';

export const integrationMeta = { dependsOnModules: ['customers'] };

const AGENT_ID = 'customers.account_assistant';
const TOOL_NAME = 'customers.manage_record_comment';
const PENDING_ACTIONS_PAGE = '/backend/config/ai-assistant/pending-actions';

async function loadApprovalRuntime() {
  const { installNextSubpathResolveHook } = await importFromAppRuntime<
    typeof import('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook')
  >('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook');
  installNextSubpathResolveHook();
  const { bootstrapFromAppRoot } = await importFromAppRuntime<
    typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')
  >('@open-mercato/shared/lib/bootstrap/dynamicLoader');
  await bootstrapFromAppRoot(resolveAppRoot());

  const [{ createRequestContainer }, prepareMod, agents, tools, toolLoader] = await Promise.all([
    importFromAppRuntime<typeof import('@open-mercato/shared/lib/di/container')>(
      '@open-mercato/shared/lib/di/container',
    ),
    importFromAppRuntime<typeof import('../../lib/prepare-mutation')>(
      '@open-mercato/ai-assistant/modules/ai_assistant/lib/prepare-mutation',
    ),
    importFromAppRuntime<typeof import('../../lib/agent-registry')>(
      '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-registry',
    ),
    importFromAppRuntime<typeof import('../../lib/tool-registry')>(
      '@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-registry',
    ),
    importFromAppRuntime<typeof import('../../lib/tool-loader')>(
      '@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-loader',
    ),
  ]);
  await toolLoader.loadAllModuleTools();
  await agents.loadAgentRegistry();
  return {
    createRequestContainer,
    prepareMutation: prepareMod.prepareMutation,
    agents,
    tools,
  };
}

type Runtime = Awaited<ReturnType<typeof loadApprovalRuntime>>;

const test = base.extend<object, { runtime: Runtime }>({
  runtime: [
    async ({}, use) => {
      await use(await loadApprovalRuntime());
    },
    { scope: 'worker', timeout: 60_000 },
  ],
});

async function createCommentFixture(
  request: APIRequestContext,
  token: string,
  entityId: string,
  body: string,
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/customers/comments', {
    token,
    data: { entityId, body },
  });
  expect(response.ok(), `POST /api/customers/comments failed: ${response.status()}`).toBe(true);
  const payload = await readJsonSafe<{ id?: string }>(response);
  expect(payload?.id).toBeTruthy();
  return payload!.id!;
}

async function listCommentsForEntity(
  request: APIRequestContext,
  token: string,
  entityId: string,
): Promise<Array<{ id: string; body: string }>> {
  const response = await apiRequest(
    request,
    'GET',
    `/api/customers/comments?entityId=${encodeURIComponent(entityId)}`,
    { token },
  );
  expect(response.ok(), `GET /api/customers/comments failed: ${response.status()}`).toBe(true);
  const payload = await readJsonSafe<{ items?: Array<{ id: string; body: string }> }>(response);
  return payload?.items ?? [];
}

async function loginWithToken(page: Page, token: string, baseURL: string): Promise<void> {
  const scope = getTokenScope(token);
  await page.context().addCookies([
    { name: 'auth_token', value: token, url: baseURL, sameSite: 'Lax' },
    { name: 'om_selected_tenant', value: scope.tenantId, url: baseURL, sameSite: 'Lax' },
    { name: 'om_selected_org', value: scope.organizationId, url: baseURL, sameSite: 'Lax' },
    { name: 'locale', value: 'en', url: baseURL },
    { name: 'om_demo_notice_ack', value: 'ack', url: baseURL },
    { name: 'om_cookie_notice_ack', value: 'ack', url: baseURL },
    { name: 'om_feedback_suppress', value: '1', url: baseURL },
  ]);
  await page.route('**/api/ai_assistant/ai/agents', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        agents: [
          {
            id: AGENT_ID,
            moduleId: 'customers',
            label: 'Account assistant',
            description: 'Manages customer records and comments.',
            executionMode: 'chat',
            mutationPolicy: 'confirm-required',
            allowedTools: [TOOL_NAME],
            requiredFeatures: ['customers.people.view', 'customers.companies.view', 'customers.deals.view'],
            acceptedMediaTypes: [],
            hasOutputSchema: false,
          },
        ],
        total: 1,
      }),
    });
  });
}

async function openMutationCard(page: Page, pendingActionId: string) {
  await openPlaygroundApproval(page, {
    id: pendingActionId,
    agentId: AGENT_ID,
    toolName: TOOL_NAME,
  });
  const card = page.locator('[data-ai-message-ui-parts]').last().locator('[data-ai-mutation-preview]');
  await expect(card).toBeVisible({ timeout: 30_000 });
  return card;
}

test.describe('TC-AI-ACTIONS-DELETE-PREVIEW-016: delete approval previews, empty-preview refusal, and create/update controls (#13894)', () => {
  test('delete approval shows tool, operation, target record, and removed values on card and detail page, then deletes on confirm', async ({
    page,
    request,
    runtime,
    baseURL,
  }) => {
    test.slow();
    if (!baseURL) throw new Error('[internal] Browser integration needs a base URL');
    const token = await getAuthToken(request, 'admin');
    const scope = getTokenScope(token);
    const stamp = randomUUID().slice(0, 8);
    const commentBody = `IT delete preview comment ${stamp}`;
    let companyId: string | null = null;
    let commentId: string | null = null;
    let pendingActionId: string | null = null;

    try {
      companyId = await createCompanyFixture(request, token, `IT Delete Preview Co ${stamp}`);
      commentId = await createCommentFixture(request, token, companyId, commentBody);

      const agent = runtime.agents.getAgent(AGENT_ID);
      const tool = runtime.tools.getToolRegistry().getTool(TOOL_NAME);
      expect(agent, `agent ${AGENT_ID} should be registered`).toBeTruthy();
      expect(tool, `tool ${TOOL_NAME} should be registered`).toBeTruthy();

      const container = await runtime.createRequestContainer();
      try {
        const prepared = await runtime.prepareMutation(
          {
            agent: agent!,
            tool: tool!,
            toolCallArgs: { operation: 'delete', commentId },
          },
          {
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            userId: scope.userId,
            features: ['*'],
            isSuperAdmin: true,
            container,
          },
        );
        pendingActionId = prepared.pendingAction.id;
        expect(prepared.uiPart.props.toolName).toBe(TOOL_NAME);
        expect(prepared.uiPart.props.operation).toBe('delete');
        expect(prepared.uiPart.props.targetEntityType).toBe('customers.customer_comment');
        expect(prepared.uiPart.props.targetRecordId).toBe(commentId);
        expect(prepared.pendingAction.fieldDiff).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ field: 'body', before: commentBody, after: null }),
          ]),
        );
      } finally {
        await container.dispose();
      }

      await loginWithToken(page, token, baseURL);

      // 1) Verify Pending Actions detail page (separate approver surface)
      await page.goto(`${PENDING_ACTIONS_PAGE}/${pendingActionId}`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('[data-pending-action-operation]')).toContainText('Delete', { timeout: 30_000 });
      await expect(page.getByText(TOOL_NAME).first()).toBeVisible();
      await expect(page.getByText('customers.customer_comment').first()).toBeVisible();
      await expect(page.getByText(commentBody)).toBeVisible();
      expect(await page.locator('[data-ai-field-diff-removed="true"]').count()).toBeGreaterThanOrEqual(1);
      await expect(page.getByText('No field changes for this record.')).toHaveCount(0);

      // 2) Verify MutationPreviewCard in chat playground and confirm deletion
      const card = await openMutationCard(page, pendingActionId!);
      await expect(card).toHaveAttribute('data-ai-mutation-preview-operation', 'delete');
      await expect(card.getByText('Review proposed deletion')).toBeVisible();
      await expect(card.locator('[data-ai-mutation-preview-meta-operation]')).toContainText('Delete');
      await expect(card.locator('[data-ai-mutation-preview-meta-tool]')).toContainText(TOOL_NAME);
      await expect(card.locator('[data-ai-mutation-preview-meta-target]')).toContainText('customers.customer_comment');
      await expect(card.locator('[data-ai-mutation-preview-meta-target]')).toContainText(commentId);
      await expect(card.getByText(commentBody)).toBeVisible();
      expect(await card.locator('[data-ai-field-diff-removed="true"]').count()).toBeGreaterThanOrEqual(1);
      await expect(card.getByText('No field changes for this record.')).toHaveCount(0);

      const confirmResponse = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          response.url().includes(`/api/ai_assistant/ai/actions/${pendingActionId}/confirm`),
      );
      await card.locator('[data-ai-mutation-preview-confirm]').click();
      expect((await confirmResponse).status()).toBe(200);
      await expect(page.locator('[data-ai-mutation-result="success"]')).toBeVisible({ timeout: 20_000 });

      expect((await readPendingActionStateInDb(pendingActionId!))?.status).toBe('confirmed');
      const remaining = await listCommentsForEntity(request, token, companyId);
      expect(remaining.some((item) => item.id === commentId)).toBe(false);
      commentId = null;
    } finally {
      if (pendingActionId) await deletePendingActionInDb(pendingActionId).catch(() => undefined);
      if (commentId) await deleteEntityIfExists(request, token, '/api/customers/comments', commentId);
      if (companyId) await deleteEntityIfExists(request, token, '/api/customers/companies', companyId);
    }
  });

  test('empty previews are refused at prepare time and refused with 412 schema_drift at confirm time', async ({
    request,
    runtime,
  }) => {
    const token = await getAuthToken(request, 'admin');
    const scope = getTokenScope(token);
    const stamp = randomUUID().slice(0, 8);
    const commentBody = `IT empty preview guard ${stamp}`;
    let companyId: string | null = null;
    let commentId: string | null = null;
    let seededEmptyId: string | null = null;

    try {
      companyId = await createCompanyFixture(request, token, `IT Empty Preview Co ${stamp}`);
      commentId = await createCommentFixture(request, token, companyId, commentBody);

      const agent = runtime.agents.getAgent(AGENT_ID)!;
      const tool = runtime.tools.getToolRegistry().getTool(TOOL_NAME)!;
      const container = await runtime.createRequestContainer();
      try {
        // No-op update (identical body) produces empty diff -> refused with empty_preview
        await expect(
          runtime.prepareMutation(
            {
              agent,
              tool,
              toolCallArgs: { operation: 'update', commentId, body: commentBody },
            },
            {
              tenantId: scope.tenantId,
              organizationId: scope.organizationId,
              userId: scope.userId,
              features: ['*'],
              isSuperAdmin: true,
              container,
            },
          ),
        ).rejects.toMatchObject({ code: 'empty_preview' });

        // Mutation tool without loadBeforeRecord -> refused with empty_preview
        const noResolverTool: AiToolDefinition = {
          name: `it.no_resolver_${stamp}`,
          description: 'No resolver fixture',
          inputSchema: z.object({ id: z.string() }),
          isMutation: true,
          handler: async () => ({ ok: true }),
        };
        const syntheticAgent: AiAgentDefinition = {
          ...agent,
          allowedTools: [noResolverTool.name],
        };
        await expect(
          runtime.prepareMutation(
            {
              agent: syntheticAgent,
              tool: noResolverTool,
              toolCallArgs: { id: commentId },
            },
            {
              tenantId: scope.tenantId,
              organizationId: scope.organizationId,
              userId: scope.userId,
              features: ['*'],
              isSuperAdmin: true,
              container,
            },
          ),
        ).rejects.toMatchObject({ code: 'empty_preview' });
      } finally {
        await container.dispose();
      }

      // Direct DB-seeded empty preview row with a FRESH recordVersion must ALSO be refused at confirm time (412 schema_drift)
      const commentRecordVersion = await withClient(async (client) => {
        const result = await client.query<{ updated_at: Date }>(
          'select updated_at from customer_comments where id = $1 and tenant_id = $2',
          [commentId, scope.tenantId],
        );
        expect(result.rows).toHaveLength(1);
        return new Date(result.rows[0].updated_at).toISOString();
      });
      const seeded = await seedPendingActionInDb({
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        createdByUserId: scope.userId,
        agentId: AGENT_ID,
        toolName: TOOL_NAME,
        targetEntityType: 'customers.customer_comment',
        targetRecordId: commentId,
        recordVersion: commentRecordVersion,
        normalizedInput: { operation: 'delete', commentId },
        fieldDiff: [],
      });
      seededEmptyId = seeded.id;

      const confirm = await apiRequest(request, 'POST', `/api/ai_assistant/ai/actions/${seeded.id}/confirm`, {
        token,
        data: {},
      });
      expect(confirm.status()).toBe(412);
      const body = await readJsonSafe<{ code?: string }>(confirm);
      expect(body?.code).toBe('schema_drift');
      expect((await readPendingActionStateInDb(seeded.id))?.status).toBe('pending');

      // Record must remain intact after refused confirmation
      const comments = await listCommentsForEntity(request, token, companyId);
      expect(comments.some((item) => item.id === commentId && item.body === commentBody)).toBe(true);
    } finally {
      if (seededEmptyId) await deletePendingActionInDb(seededEmptyId).catch(() => undefined);
      if (commentId) await deleteEntityIfExists(request, token, '/api/customers/comments', commentId);
      if (companyId) await deleteEntityIfExists(request, token, '/api/customers/companies', companyId);
    }
  });

  test('create and update control proposals render tool, operation, target record, and field diffs, then apply cleanly', async ({
    page,
    request,
    runtime,
    baseURL,
  }) => {
    test.slow();
    if (!baseURL) throw new Error('[internal] Browser integration needs a base URL');
    const token = await getAuthToken(request, 'admin');
    const scope = getTokenScope(token);
    const stamp = randomUUID().slice(0, 8);
    const createdBody = `IT created comment ${stamp}`;
    const updatedBody = `IT updated comment ${stamp}`;
    let companyId: string | null = null;
    let commentId: string | null = null;
    const pendingActionIds: string[] = [];

    try {
      companyId = await createCompanyFixture(request, token, `IT Create Update Control Co ${stamp}`);
      const agent = runtime.agents.getAgent(AGENT_ID)!;
      const tool = runtime.tools.getToolRegistry().getTool(TOOL_NAME)!;

      // 1) CREATE control
      let createPendingId: string;
      const container1 = await runtime.createRequestContainer();
      try {
        const prepared = await runtime.prepareMutation(
          {
            agent,
            tool,
            toolCallArgs: { operation: 'create', companyId, body: createdBody },
          },
          {
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            userId: scope.userId,
            features: ['*'],
            isSuperAdmin: true,
            container: container1,
          },
        );
        createPendingId = prepared.pendingAction.id;
        pendingActionIds.push(createPendingId);
        expect(prepared.uiPart.props.operation).toBe('create');
      } finally {
        await container1.dispose();
      }

      await loginWithToken(page, token, baseURL);
      const createCard = await openMutationCard(page, createPendingId);
      await expect(createCard).toHaveAttribute('data-ai-mutation-preview-operation', 'create');
      await expect(createCard.getByText('Review proposed changes')).toBeVisible();
      await expect(createCard.locator('[data-ai-mutation-preview-meta-operation]')).toContainText('Create');
      await expect(createCard.locator('[data-ai-mutation-preview-meta-tool]')).toContainText(TOOL_NAME);
      await expect(createCard.locator('[data-ai-mutation-preview-meta-target]')).toContainText('customers.company');
      await expect(createCard.locator('[data-ai-mutation-preview-meta-target]')).toContainText(companyId);
      await expect(createCard.getByText(createdBody)).toBeVisible();

      const createConfirm = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          response.url().includes(`/api/ai_assistant/ai/actions/${createPendingId}/confirm`),
      );
      await createCard.locator('[data-ai-mutation-preview-confirm]').click();
      expect((await createConfirm).status()).toBe(200);
      await expect(page.locator('[data-ai-mutation-result="success"]')).toBeVisible({ timeout: 20_000 });

      const afterCreate = await listCommentsForEntity(request, token, companyId);
      const createdRow = afterCreate.find((item) => item.body === createdBody);
      expect(createdRow, 'created comment should exist').toBeTruthy();
      commentId = createdRow!.id;

      // 2) UPDATE control
      let updatePendingId: string;
      const container2 = await runtime.createRequestContainer();
      try {
        const prepared = await runtime.prepareMutation(
          {
            agent,
            tool,
            toolCallArgs: { operation: 'update', commentId, body: updatedBody },
          },
          {
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            userId: scope.userId,
            features: ['*'],
            isSuperAdmin: true,
            container: container2,
          },
        );
        updatePendingId = prepared.pendingAction.id;
        pendingActionIds.push(updatePendingId);
        expect(prepared.uiPart.props.operation).toBe('update');
      } finally {
        await container2.dispose();
      }

      const updateCard = await openMutationCard(page, updatePendingId);
      await expect(updateCard).toHaveAttribute('data-ai-mutation-preview-operation', 'update');
      await expect(updateCard.getByText('Review proposed changes')).toBeVisible();
      await expect(updateCard.locator('[data-ai-mutation-preview-meta-operation]')).toContainText('Update');
      await expect(updateCard.locator('[data-ai-mutation-preview-meta-tool]')).toContainText(TOOL_NAME);
      await expect(updateCard.locator('[data-ai-mutation-preview-meta-target]')).toContainText(
        'customers.customer_comment',
      );
      await expect(updateCard.locator('[data-ai-mutation-preview-meta-target]')).toContainText(commentId);
      await expect(updateCard.getByText(createdBody)).toBeVisible();
      await expect(updateCard.getByText(updatedBody)).toBeVisible();

      const updateConfirm = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          response.url().includes(`/api/ai_assistant/ai/actions/${updatePendingId}/confirm`),
      );
      await updateCard.locator('[data-ai-mutation-preview-confirm]').click();
      expect((await updateConfirm).status()).toBe(200);
      await expect(
        page.locator('[data-ai-message-ui-parts]').last().locator('[data-ai-mutation-result="success"]'),
      ).toBeVisible({ timeout: 20_000 });

      const afterUpdate = await listCommentsForEntity(request, token, companyId);
      expect(afterUpdate.some((item) => item.id === commentId && item.body === updatedBody)).toBe(true);
    } finally {
      for (const id of pendingActionIds) {
        await deletePendingActionInDb(id).catch(() => undefined);
      }
      if (commentId) await deleteEntityIfExists(request, token, '/api/customers/comments', commentId);
      if (companyId) await deleteEntityIfExists(request, token, '/api/customers/companies', companyId);
    }
  });
});
