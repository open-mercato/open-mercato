import { randomBytes } from 'node:crypto';
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { matchFeature } from '@open-mercato/shared/lib/auth/featureMatch';
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from './api';
import { setAuthSessionCookies } from './auth';
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from './authFixtures';
import { getTokenContext, readJsonSafe } from './generalFixtures';

export type ScopedActor = {
  userId: string;
  roleId: string;
  email: string;
  password: string;
  token: string;
  tenantId: string;
  homeOrgId: string;
  otherOrgId: string | null;
  selectedOrgHeaders: Record<string, string>;
  openSession: (page: Page, opts?: { selectedOrgId?: string; locale?: string }) => Promise<void>;
  cleanup: () => Promise<void>;
};

export type CreateMinimalRoleUserInput = {
  features: string[];
  label: string;
  organizations?: 'home' | 'home+other' | 'fresh';
};

export type CreateMultiOrgAdminInput = {
  features: string[];
  label: string;
};

export type CreateFreshOrgActorInput = {
  features: string[];
  label: string;
};

const DEFAULT_SENTINEL_FEATURE = 'directory.organizations.manage';
const FALLBACK_SENTINEL_FEATURE = '__scoped_actor_sentinel__.forbidden';

function sanitizeLabel(label: string): string {
  const normalized = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return normalized || 'actor';
}

function createUniqueSuffix(): string {
  const random = randomBytes(4).toString('hex');
  return `${Date.now()}-${random}`;
}

function pickSentinelFeature(features: string[]): string {
  if (features.some((granted) => matchFeature(FALLBACK_SENTINEL_FEATURE, granted))) {
    throw new Error('createMinimalRoleUser requires explicit scoped features and cannot grant global wildcard "*"');
  }
  if (!features.some((granted) => matchFeature(DEFAULT_SENTINEL_FEATURE, granted))) {
    return DEFAULT_SENTINEL_FEATURE;
  }
  return FALLBACK_SENTINEL_FEATURE;
}

function resolveCookieBaseUrl(): string {
  return process.env.BASE_URL?.trim() || 'http://localhost:3000';
}

/**
 * Creates a non-superadmin user with an explicit Role ACL feature set in one
 * or two sibling organizations of the default tenant.
 */
export async function createMinimalRoleUser(
  request: APIRequestContext,
  input: CreateMinimalRoleUserInput,
): Promise<ScopedActor> {
  const sentinelFeature = pickSentinelFeature(input.features);
  const organizationsMode = input.organizations ?? 'home';
  const safeLabel = sanitizeLabel(input.label);
  const suffix = createUniqueSuffix();
  const email = `qa-${safeLabel}-${suffix}@acme.com`;
  const password = `QaPass!${suffix}`;

  const superadminToken = await getAuthToken(request, 'superadmin');
  const adminToken = await getAuthToken(request, 'admin');
  const adminContext = getTokenContext(adminToken);
  const tenantId = adminContext.tenantId;
  const adminHomeOrgId = adminContext.organizationId;

  expect(tenantId.length > 0, 'Admin token should include tenantId').toBe(true);
  expect(adminHomeOrgId.length > 0, 'Admin token should include organizationId').toBe(true);

  let freshOrgId: string | null = null;
  let otherOrgId: string | null = null;
  let roleId: string | null = null;
  let userId: string | null = null;

  const cleanup = async (): Promise<void> => {
    const currentUserId = userId;
    const currentRoleId = roleId;
    const currentOtherOrgId = otherOrgId;
    const currentFreshOrgId = freshOrgId;
    userId = null;
    roleId = null;
    otherOrgId = null;
    freshOrgId = null;

    await deleteUserIfExists(request, superadminToken, currentUserId);
    await deleteRoleIfExists(request, superadminToken, currentRoleId);
    await deleteOrganizationIfExists(request, superadminToken, currentOtherOrgId);
    await deleteOrganizationIfExists(request, superadminToken, currentFreshOrgId);
  };

  try {
    let homeOrgId = adminHomeOrgId;
    if (organizationsMode === 'fresh') {
      freshOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Fresh Org ${safeLabel} ${suffix}`,
        tenantId,
      });
      homeOrgId = freshOrgId;
    } else if (organizationsMode === 'home+other') {
      otherOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Scoped Org ${safeLabel} ${suffix}`,
        tenantId,
      });
    }

    roleId = await createRoleFixture(request, superadminToken, {
      name: `qa-scoped-${safeLabel}-${suffix}`,
      tenantId,
    });

    const visibleOrganizations = otherOrgId ? [homeOrgId, otherOrgId] : [homeOrgId];
    await setRoleAclFeatures(request, superadminToken, {
      roleId,
      features: input.features,
      organizations: visibleOrganizations,
    });

    userId = await createUserFixture(request, superadminToken, {
      email,
      password,
      organizationId: homeOrgId,
      roles: [roleId],
      name: `QA ${safeLabel}`,
    });

    const token =
      organizationsMode === 'fresh'
        ? await withCredentialIsolatedRequest((isolatedReq) => getAuthToken(isolatedReq, email, password))
        : await getAuthToken(request, email, password);
    const selectedOrgId = otherOrgId ?? homeOrgId;
    const selectedOrgHeaders: Record<string, string> = {
      Cookie: `om_selected_org=${selectedOrgId}`,
    };

    const actorClaims = getTokenContext(token);
    expect(actorClaims.organizationId, 'Actor JWT orgId should equal homeOrgId').toBe(homeOrgId);
    if (otherOrgId) {
      expect(actorClaims.organizationId, 'Actor JWT orgId should differ from otherOrgId').not.toBe(otherOrgId);
    }

    const featureCheckResponse = await apiRequest(request, 'POST', '/api/auth/feature-check', {
      token,
      headers: selectedOrgHeaders,
      data: { features: [sentinelFeature] },
    });
    expect(featureCheckResponse.status(), 'POST /api/auth/feature-check should return 200').toBe(200);
    const featureCheckBody = await readJsonSafe<{ ok?: boolean }>(featureCheckResponse);
    expect(featureCheckBody?.ok, `Scoped actor must not hold ungranted feature ${sentinelFeature}`).toBe(false);

    const openSession = async (
      page: Page,
      opts?: { selectedOrgId?: string; locale?: string },
    ): Promise<void> => {
      const cookieBaseUrl = resolveCookieBaseUrl();
      await setAuthSessionCookies(page, token, { baseUrl: cookieBaseUrl, locale: opts?.locale });
      const targetOrgId = opts?.selectedOrgId ?? selectedOrgId;
      await page.context().addCookies([
        {
          name: 'om_selected_org',
          value: targetOrgId,
          url: cookieBaseUrl,
          sameSite: 'Lax',
        },
      ]);
    };

    return {
      userId,
      roleId,
      email,
      password,
      token,
      tenantId,
      homeOrgId,
      otherOrgId,
      selectedOrgHeaders,
      openSession,
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/**
 * Shorthand for {@link createMinimalRoleUser} with `organizations: 'home+other'`
 * and `selectedOrgHeaders` / `openSession` targeting `otherOrgId`.
 */
export async function createMultiOrgAdmin(
  request: APIRequestContext,
  input: CreateMultiOrgAdminInput,
): Promise<ScopedActor> {
  return createMinimalRoleUser(request, {
    features: input.features,
    label: input.label,
    organizations: 'home+other',
  });
}

/**
 * Shorthand for {@link createMinimalRoleUser} with `organizations: 'fresh'`.
 * Creates a brand-new organization as the actor's home organization so shared
 * integration fixture helpers target an isolated empty org automatically.
 */
export async function createFreshOrgActor(
  request: APIRequestContext,
  input: CreateFreshOrgActorInput,
): Promise<ScopedActor> {
  return createMinimalRoleUser(request, {
    features: input.features,
    label: input.label,
    organizations: 'fresh',
  });
}
