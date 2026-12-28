import type { APIRequestContext } from '@playwright/test';

const statusPath = '/api/onboarding/onboarding/status';

export async function pollOnboardingStatus(request: APIRequestContext, tenantId: string) {
  const { cookies } = await request.storageState();
  const statusCookie = cookies.find(({ name, path }) => name === 'om_onboarding_status' && path === statusPath);
  if (!statusCookie) throw new Error('[internal] Verification did not issue an onboarding status cookie');

  return request.get(`${statusPath}?tenantId=${encodeURIComponent(tenantId)}`, {
    headers: { cookie: `${statusCookie.name}=${statusCookie.value}` },
  });
}
