import type { APIRequestContext, APIResponse, Page } from '@playwright/test';
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '../api';
import { setAuthSessionCookies } from '../auth';
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '../authFixtures';
import { getTokenContext, readJsonSafe } from '../generalFixtures';
import { createFreshOrgActor, createMinimalRoleUser, createMultiOrgAdmin } from '../scopedActorFixtures';

jest.mock('../api', () => ({
  apiRequest: jest.fn(),
  getAuthToken: jest.fn(),
  withCredentialIsolatedRequest: jest.fn(),
}));
jest.mock('../auth', () => ({
  setAuthSessionCookies: jest.fn(),
}));
jest.mock('../authFixtures', () => ({
  createOrganizationFixture: jest.fn(),
  createRoleFixture: jest.fn(),
  createUserFixture: jest.fn(),
  deleteOrganizationIfExists: jest.fn(),
  deleteRoleIfExists: jest.fn(),
  deleteUserIfExists: jest.fn(),
  setRoleAclFeatures: jest.fn(),
}));
jest.mock('../generalFixtures', () => ({
  getTokenContext: jest.fn(),
  readJsonSafe: jest.fn(),
}));

const mockedApiRequest = jest.mocked(apiRequest);
const mockedGetAuthToken = jest.mocked(getAuthToken);
const mockedWithCredentialIsolatedRequest = jest.mocked(withCredentialIsolatedRequest);
const mockedSetAuthSessionCookies = jest.mocked(setAuthSessionCookies);
const mockedCreateOrganizationFixture = jest.mocked(createOrganizationFixture);
const mockedCreateRoleFixture = jest.mocked(createRoleFixture);
const mockedCreateUserFixture = jest.mocked(createUserFixture);
const mockedDeleteOrganizationIfExists = jest.mocked(deleteOrganizationIfExists);
const mockedDeleteRoleIfExists = jest.mocked(deleteRoleIfExists);
const mockedDeleteUserIfExists = jest.mocked(deleteUserIfExists);
const mockedSetRoleAclFeatures = jest.mocked(setRoleAclFeatures);
const mockedGetTokenContext = jest.mocked(getTokenContext);
const mockedReadJsonSafe = jest.mocked(readJsonSafe);

const request = {} as APIRequestContext;

function makeResponse(status: number, body: unknown): APIResponse {
  return {
    ok: () => status < 400,
    status: () => status,
    text: async () => JSON.stringify(body),
  } as APIResponse;
}

describe('scopedActorFixtures', () => {
  const callOrder: string[] = [];

  beforeEach(() => {
    jest.clearAllMocks();
    callOrder.length = 0;

    mockedGetAuthToken.mockImplementation(async (_req, roleOrEmail) => {
      callOrder.push(`getAuthToken:${String(roleOrEmail)}`);
      if (roleOrEmail === 'superadmin') return 'superadmin-token';
      if (roleOrEmail === 'admin') return 'admin-token';
      return 'actor-token';
    });

    mockedWithCredentialIsolatedRequest.mockImplementation(async (provideFixture) => {
      callOrder.push('withCredentialIsolatedRequest');
      return provideFixture(request);
    });

    mockedGetTokenContext.mockImplementation((token) => {
      if (token === 'admin-token') {
        return { tenantId: 'tenant-1', organizationId: 'home-org-1' };
      }
      return { tenantId: 'tenant-1', organizationId: 'home-org-1' };
    });

    mockedCreateOrganizationFixture.mockImplementation(async () => {
      callOrder.push('createOrganizationFixture');
      return 'other-org-2';
    });

    mockedCreateRoleFixture.mockImplementation(async () => {
      callOrder.push('createRoleFixture');
      return 'role-1';
    });

    mockedSetRoleAclFeatures.mockImplementation(async () => {
      callOrder.push('setRoleAclFeatures');
    });

    mockedCreateUserFixture.mockImplementation(async () => {
      callOrder.push('createUserFixture');
      return 'user-1';
    });

    mockedApiRequest.mockImplementation(async () => {
      callOrder.push('featureCheck');
      return makeResponse(200, { ok: false, granted: [], userId: 'user-1' });
    });

    mockedReadJsonSafe.mockResolvedValue({ ok: false, granted: [], userId: 'user-1' });

    mockedDeleteUserIfExists.mockImplementation(async () => {
      callOrder.push('deleteUserIfExists');
    });
    mockedDeleteRoleIfExists.mockImplementation(async () => {
      callOrder.push('deleteRoleIfExists');
    });
    mockedDeleteOrganizationIfExists.mockImplementation(async () => {
      callOrder.push('deleteOrganizationIfExists');
    });
  });

  it('creates multi-org actor via Role ACL in expected order and sets otherOrgId headers', async () => {
    const actor = await createMultiOrgAdmin(request, {
      features: ['customers.companies.view', 'customers.companies.manage'],
      label: 'crm-scope',
    });

    expect(callOrder).toEqual([
      'getAuthToken:superadmin',
      'getAuthToken:admin',
      'createOrganizationFixture',
      'createRoleFixture',
      'setRoleAclFeatures',
      'createUserFixture',
      `getAuthToken:${actor.email}`,
      'featureCheck',
    ]);

    expect(mockedCreateOrganizationFixture).toHaveBeenCalledWith(
      request,
      'superadmin-token',
      expect.objectContaining({ tenantId: 'tenant-1' }),
    );
    expect(mockedCreateOrganizationFixture.mock.calls[0]?.[2]).not.toHaveProperty('parentId');

    expect(mockedSetRoleAclFeatures).toHaveBeenCalledWith(
      request,
      'superadmin-token',
      {
        roleId: 'role-1',
        features: ['customers.companies.view', 'customers.companies.manage'],
        organizations: ['home-org-1', 'other-org-2'],
      },
    );

    expect(mockedCreateUserFixture).toHaveBeenCalledWith(
      request,
      'superadmin-token',
      expect.objectContaining({
        organizationId: 'home-org-1',
        roles: ['role-1'],
      }),
    );

    expect(actor.homeOrgId).toBe('home-org-1');
    expect(actor.otherOrgId).toBe('other-org-2');
    expect(actor.selectedOrgHeaders).toEqual({
      Cookie: 'om_selected_org=other-org-2',
    });

    expect(mockedApiRequest).toHaveBeenCalledWith(
      request,
      'POST',
      '/api/auth/feature-check',
      expect.objectContaining({
        token: 'actor-token',
        headers: { Cookie: 'om_selected_org=other-org-2' },
        data: { features: ['directory.organizations.manage'] },
      }),
    );

    const addCookies = jest.fn().mockResolvedValue(undefined);
    const page = { context: () => ({ addCookies }) } as unknown as Page;
    await actor.openSession(page, { locale: 'en' });

    expect(mockedSetAuthSessionCookies).toHaveBeenCalledWith(
      page,
      'actor-token',
      expect.objectContaining({ baseUrl: expect.any(String), locale: 'en' }),
    );
    expect(addCookies).toHaveBeenCalledWith([
      expect.objectContaining({
        name: 'om_selected_org',
        value: 'other-org-2',
      }),
    ]);

    callOrder.length = 0;
    await actor.cleanup();
    await actor.cleanup();

    expect(callOrder).toEqual([
      'deleteUserIfExists',
      'deleteRoleIfExists',
      'deleteOrganizationIfExists',
      'deleteUserIfExists',
      'deleteRoleIfExists',
      'deleteOrganizationIfExists',
    ]);
    expect(mockedDeleteUserIfExists).toHaveBeenNthCalledWith(1, request, 'superadmin-token', 'user-1');
    expect(mockedDeleteRoleIfExists).toHaveBeenNthCalledWith(1, request, 'superadmin-token', 'role-1');
    expect(mockedDeleteOrganizationIfExists).toHaveBeenNthCalledWith(1, request, 'superadmin-token', 'other-org-2');
    expect(mockedDeleteUserIfExists).toHaveBeenNthCalledWith(2, request, 'superadmin-token', null);
    expect(mockedDeleteRoleIfExists).toHaveBeenNthCalledWith(2, request, 'superadmin-token', null);
    expect(mockedDeleteOrganizationIfExists).toHaveBeenNthCalledWith(2, request, 'superadmin-token', null);
  });

  it('creates single-org minimal role user with homeOrgId selected', async () => {
    const actor = await createMinimalRoleUser(request, {
      features: ['customers.people.view'],
      label: 'minimal',
    });

    expect(mockedCreateOrganizationFixture).not.toHaveBeenCalled();
    expect(mockedSetRoleAclFeatures).toHaveBeenCalledWith(
      request,
      'superadmin-token',
      {
        roleId: 'role-1',
        features: ['customers.people.view'],
        organizations: ['home-org-1'],
      },
    );
    expect(actor.otherOrgId).toBeNull();
    expect(actor.selectedOrgHeaders).toEqual({
      Cookie: 'om_selected_org=home-org-1',
    });
  });

  it('cleans up partial resources when setup fails mid-way', async () => {
    mockedCreateUserFixture.mockRejectedValueOnce(new Error('user creation failed'));

    await expect(
      createMultiOrgAdmin(request, {
        features: ['customers.companies.view'],
        label: 'partial-fail',
      }),
    ).rejects.toThrow('user creation failed');

    expect(mockedDeleteUserIfExists).toHaveBeenCalledWith(request, 'superadmin-token', null);
    expect(mockedDeleteRoleIfExists).toHaveBeenCalledWith(request, 'superadmin-token', 'role-1');
    expect(mockedDeleteOrganizationIfExists).toHaveBeenCalledWith(request, 'superadmin-token', 'other-org-2');
  });

  it('uses fallback sentinel when a prefix wildcard matches the default sentinel feature', async () => {
    await createMinimalRoleUser(request, {
      features: ['directory.organizations.*'],
      label: 'dir-wildcard',
    });

    expect(mockedApiRequest).toHaveBeenCalledWith(
      request,
      'POST',
      '/api/auth/feature-check',
      expect.objectContaining({
        data: { features: ['__scoped_actor_sentinel__.forbidden'] },
      }),
    );
  });

  it('rejects global wildcard "*" before creating any fixtures', async () => {
    await expect(
      createMultiOrgAdmin(request, {
        features: ['*'],
        label: 'global-wildcard',
      }),
    ).rejects.toThrow('cannot grant global wildcard "*"');

    expect(mockedGetAuthToken).not.toHaveBeenCalled();
    expect(mockedCreateOrganizationFixture).not.toHaveBeenCalled();
    expect(mockedCreateRoleFixture).not.toHaveBeenCalled();
    expect(mockedCreateUserFixture).not.toHaveBeenCalled();
  });

  it('creates fresh-org actor via isolated login and cleans up its fresh organization once', async () => {
    mockedCreateOrganizationFixture.mockImplementationOnce(async () => {
      callOrder.push('createOrganizationFixture');
      return 'fresh-org-3';
    });
    mockedGetTokenContext.mockImplementation((token) => {
      if (token === 'admin-token') {
        return { tenantId: 'tenant-1', organizationId: 'home-org-1' };
      }
      return { tenantId: 'tenant-1', organizationId: 'fresh-org-3' };
    });

    const actor = await createFreshOrgActor(request, {
      features: ['customers.companies.view'],
      label: 'fresh-scope',
    });

    expect(callOrder).toEqual([
      'getAuthToken:superadmin',
      'getAuthToken:admin',
      'createOrganizationFixture',
      'createRoleFixture',
      'setRoleAclFeatures',
      'createUserFixture',
      'withCredentialIsolatedRequest',
      `getAuthToken:${actor.email}`,
      'featureCheck',
    ]);
    expect(actor.homeOrgId).toBe('fresh-org-3');
    expect(actor.otherOrgId).toBeNull();
    expect(actor.selectedOrgHeaders).toEqual({
      Cookie: 'om_selected_org=fresh-org-3',
    });

    callOrder.length = 0;
    await actor.cleanup();
    await actor.cleanup();

    expect(callOrder).toEqual([
      'deleteUserIfExists',
      'deleteRoleIfExists',
      'deleteOrganizationIfExists',
      'deleteUserIfExists',
      'deleteRoleIfExists',
      'deleteOrganizationIfExists',
    ]);
    expect(mockedDeleteOrganizationIfExists).toHaveBeenNthCalledWith(1, request, 'superadmin-token', 'fresh-org-3');
    expect(mockedDeleteOrganizationIfExists).toHaveBeenNthCalledWith(2, request, 'superadmin-token', null);
  });
});
