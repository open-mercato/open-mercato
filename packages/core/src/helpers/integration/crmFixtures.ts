import { expect, type APIRequestContext } from '@playwright/test';
import { apiRequest } from './api';
import { importFromAppRuntime } from './appRuntime';
import { readJsonSafe } from './generalFixtures';

type JsonRecord = Record<string, unknown>;

const ERROR_BODY_MAX_LENGTH = 1000;

export { readJsonSafe } from './generalFixtures';

export async function loadCustomerMessageObjectTypes() {
  const { messageObjectTypes } = await importFromAppRuntime<
    typeof import('../../modules/customers/message-objects')
  >('@open-mercato/core/modules/customers/message-objects');
  return messageObjectTypes;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null;
}

function findStringByKeys(value: unknown, keys: readonly string[]): string | null {
  if (!isRecord(value)) return null;

  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }

  for (const nested of Object.values(value)) {
    if (Array.isArray(nested)) continue;
    const found = findStringByKeys(nested, keys);
    if (found) return found;
  }

  return null;
}

async function createEntity(
  request: APIRequestContext,
  token: string,
  path: string,
  data: Record<string, unknown>,
  idKeys: readonly string[],
): Promise<string> {
  const response = await apiRequest(request, 'POST', path, { token, data });
  const payload = await readJsonSafe(response);
  const body = JSON.stringify(payload).slice(0, ERROR_BODY_MAX_LENGTH);
  expect(response.ok(), `Failed POST ${path}: ${response.status()} ${body}`).toBeTruthy();
  const id = findStringByKeys(payload, idKeys);
  expect(id, `No id in ${path} response`).toBeTruthy();
  return id as string;
}

export async function createCompanyFixture(
  request: APIRequestContext,
  token: string,
  displayName: string,
): Promise<string> {
  return createEntity(request, token, '/api/customers/companies', { displayName }, ['id', 'entityId', 'companyId']);
}

export async function createPersonFixture(
  request: APIRequestContext,
  token: string,
  input: {
    firstName: string;
    lastName: string;
    displayName: string;
    companyEntityId?: string;
    primaryEmail?: string;
    nextInteractionName?: string;
  },
): Promise<string> {
  const data: Record<string, unknown> = {
    firstName: input.firstName,
    lastName: input.lastName,
    displayName: input.displayName,
  };
  if (input.companyEntityId) {
    data.companyEntityId = input.companyEntityId;
  }
  if (input.primaryEmail) {
    data.primaryEmail = input.primaryEmail;
  }
  if (input.nextInteractionName !== undefined) {
    data.nextInteraction = { name: input.nextInteractionName, at: new Date().toISOString() };
  }
  return createEntity(request, token, '/api/customers/people', data, ['id', 'entityId', 'personId']);
}

export async function createDealFixture(
  request: APIRequestContext,
  token: string,
  input: {
    title: string;
    description?: string;
    dealType?: string | null;
    companyIds?: string[];
    personIds?: string[];
    pipelineId?: string;
    pipelineStageId?: string;
    valueAmount?: number | string;
    valueCurrency?: string;
    // Optional deal lifecycle fields — all valid on `dealCreateSchema`. Forwarded so KPI/summary
    // tests can seed won/lost/overdue/owned deals across quarters (see TC-CRM-082). `status` is a
    // free-form dictionary value (e.g. 'open', 'in_progress', 'win', 'lost'); `expectedCloseAt`
    // accepts an ISO string (the schema coerces it to a Date); `closureOutcome` is 'won' | 'lost'.
    status?: string;
    expectedCloseAt?: string;
    ownerUserId?: string;
    closureOutcome?: 'won' | 'lost';
  },
): Promise<string> {
  const data: Record<string, unknown> = { title: input.title };
  if (input.dealType !== undefined) data.dealType = input.dealType;
  if (input.description !== undefined) data.description = input.description;
  if (input.companyIds?.length) data.companyIds = input.companyIds;
  if (input.personIds?.length) data.personIds = input.personIds;
  if (input.pipelineId) data.pipelineId = input.pipelineId;
  if (input.pipelineStageId) data.pipelineStageId = input.pipelineStageId;
  if (input.valueAmount !== undefined) data.valueAmount = input.valueAmount;
  if (input.valueCurrency) data.valueCurrency = input.valueCurrency;
  if (input.status) data.status = input.status;
  if (input.expectedCloseAt) data.expectedCloseAt = input.expectedCloseAt;
  if (input.ownerUserId) data.ownerUserId = input.ownerUserId;
  if (input.closureOutcome) data.closureOutcome = input.closureOutcome;
  return createEntity(request, token, '/api/customers/deals', data, ['dealId', 'id', 'entityId']);
}

export async function createPipelineFixture(
  request: APIRequestContext,
  token: string,
  input: { name: string; isDefault?: boolean },
): Promise<string> {
  const data: Record<string, unknown> = { name: input.name };
  if (input.isDefault !== undefined) data.isDefault = input.isDefault;
  return createEntity(request, token, '/api/customers/pipelines', data, ['id', 'pipelineId']);
}

export async function createPipelineStageFixture(
  request: APIRequestContext,
  token: string,
  input: { pipelineId: string; label: string; order?: number },
): Promise<string> {
  const data: Record<string, unknown> = { pipelineId: input.pipelineId, label: input.label };
  if (input.order !== undefined) data.order = input.order;
  return createEntity(request, token, '/api/customers/pipeline-stages', data, ['id', 'stageId']);
}

export async function deleteEntityByBody(
  request: APIRequestContext,
  token: string | null,
  path: string,
  id: string | null,
): Promise<void> {
  if (!token || !id) return;
  try {
    await apiRequest(request, 'DELETE', path, { token, data: { id } });
  } catch {
    return;
  }
}

export async function deleteEntityIfExists(
  request: APIRequestContext,
  token: string | null,
  path: string,
  id: string | null,
): Promise<void> {
  if (!token || !id) return;
  try {
    await apiRequest(request, 'DELETE', `${path}?id=${encodeURIComponent(id)}`, { token });
  } catch {
    return;
  }
}

export async function deletePersonIfExists(
  request: APIRequestContext,
  token: string | null,
  personId: string | null,
): Promise<void> {
  await deleteEntityIfExists(request, token, '/api/customers/people', personId);
}
