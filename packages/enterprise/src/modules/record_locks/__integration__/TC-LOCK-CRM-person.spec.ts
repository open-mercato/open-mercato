import { expect, test, type Page, type Request } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { createPersonFixture } from '@open-mercato/core/helpers/integration/crmFixtures';
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures';
import {
  acquireRecordLock,
  buildScopeCookieFromToken,
  cleanupPerson,
  forceReleaseRecordLock,
  getPersonDisplayName,
  getRecordLockSettings,
  releaseRecordLock,
  saveRecordLockSettings,
  updatePerson,
  type RecordLockSettings,
} from './helpers/recordLocks';

/**
 * TC-LOCK-CRM-person: Phase 1 record-locks coverage for the CRM v2 person screen.
 *
 * Verifies the `customers.person` resource participates in the full record_locks
 * experience now that people-v2 publishes explicit presence context:
 *   - presence: a second session can acquire/see the lock on a person record;
 *   - pessimistic: a contended lock blocks a second editor's write (423);
 *   - optimistic: a stale save 409s with the record_lock_conflict shape and is
 *     resolvable via accept-incoming / accept-mine;
 *   - admin force-release clears a stale lock.
 *
 * Self-contained: creates its own person via the API in setup, restores settings
 * and deletes the person in `finally`.
 */
test.describe('TC-LOCK-CRM-person: record locks on the CRM v2 person screen', () => {
  test.describe.configure({ timeout: 120_000 });

  for (const strategy of ['optimistic', 'pessimistic'] as const) {
    test(`requires person read access for ${strategy} participation`, async ({ request }) => {
      const superadminToken = await getAuthToken(request, 'superadmin');
      const adminToken = await getAuthToken(request, 'admin');
      const { organizationId } = getTokenContext(adminToken);
      const email = `qa-record-lock-${randomUUID()}@example.test`;
      const password = `Lock!9-${randomUUID()}`;
      const previousSettings = await getRecordLockSettings(request, superadminToken);
      let roleId: string | null = null;
      let userId: string | null = null;
      let personId: string | null = null;
      let editorLockToken: string | null = null;

      try {
        await saveRecordLockSettings(request, superadminToken, {
          ...previousSettings,
          enabled: true,
          strategy,
          enabledResources: ['customers.person'],
        });
        roleId = await createRoleFixture(request, adminToken, { name: email });
        await setRoleAclFeatures(request, adminToken, {
          roleId,
          organizations: [organizationId],
          features: ['record_locks.view'],
        });
        userId = await createUserFixture(request, adminToken, {
          email, password, organizationId, roles: [roleId],
        });
        const restrictedToken = await getAuthToken(request, email, password);
        personId = await createPersonFixture(request, adminToken, {
          firstName: 'QA',
          lastName: `Record lock ${strategy}`,
          displayName: `QA Record lock ${strategy}`,
        });

        const denied = await acquireRecordLock(request, restrictedToken, 'customers.person', personId);
        expect(denied.status).toBe(404);
        expect(denied.body).toMatchObject({ code: 'record_not_found', lock: null });

        const accepted = await acquireRecordLock(request, adminToken, 'customers.person', personId);
        editorLockToken = (accepted.body?.lock as { token?: string | null } | undefined)?.token ?? null;
        expect(accepted.status).toBe(200);
        expect(editorLockToken).toBeTruthy();
      } finally {
        if (personId && editorLockToken) {
          await releaseRecordLock(request, adminToken, 'customers.person', personId, editorLockToken).catch(() => {});
        }
        await cleanupPerson(request, adminToken, personId);
        await deleteUserIfExists(request, adminToken, userId);
        await deleteRoleIfExists(request, adminToken, roleId);
        await saveRecordLockSettings(request, superadminToken, previousSettings);
      }
    });
  }

  test('presence + pessimistic block + force release', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin');
    const adminToken = await getAuthToken(request, 'admin');

    let previousSettings: RecordLockSettings | null = null;
    let personId: string | null = null;
    let ownerLockToken: string | null = null;

    try {
      previousSettings = await getRecordLockSettings(request, superadminToken);
      await saveRecordLockSettings(request, superadminToken, {
        ...previousSettings,
        enabled: true,
        strategy: 'pessimistic',
        enabledResources: ['customers.person'],
        allowForceUnlock: true,
      });

      personId = await createPersonFixture(request, adminToken, {
        firstName: 'QA',
        lastName: `Lock ${Date.now()}`,
        displayName: `QA TC-LOCK-CRM-person ${Date.now()}`,
      });

      // Presence: the owning session acquires the lock (what page-load presence does).
      const ownerAcquire = await acquireRecordLock(request, superadminToken, 'customers.person', personId);
      expect(ownerAcquire.status).toBe(200);
      expect(ownerAcquire.body?.ok).toBe(true);
      ownerLockToken = (ownerAcquire.body?.lock as { token?: string | null } | undefined)?.token ?? null;
      expect(ownerLockToken).toBeTruthy();

      // Pessimistic: a second editor's write is blocked while the lock is active.
      const blocked = await updatePerson(
        request,
        adminToken,
        personId,
        `QA TC-LOCK-CRM-person Blocked ${Date.now()}`,
      );
      expect(blocked.status).toBe(423);
      expect(blocked.body?.code).toBe('record_locked');

      // Admin force-release clears the stale lock and the takeover write succeeds.
      const forceRelease = await forceReleaseRecordLock(
        request,
        adminToken,
        'customers.person',
        personId,
        'qa_tc_lock_crm_person_takeover',
      );
      expect(forceRelease.status).toBe(200);
      expect(forceRelease.body?.released).toBe(true);
      ownerLockToken = null;

      const afterRelease = await updatePerson(
        request,
        adminToken,
        personId,
        `QA TC-LOCK-CRM-person Unblocked ${Date.now()}`,
      );
      expect(afterRelease.status).toBe(200);
      expect(afterRelease.body?.ok).toBe(true);
    } finally {
      if (ownerLockToken && personId) {
        await releaseRecordLock(request, superadminToken, 'customers.person', personId, ownerLockToken).catch(() => {});
      }
      await cleanupPerson(request, adminToken, personId);
      if (previousSettings) {
        await saveRecordLockSettings(request, superadminToken, previousSettings).catch(() => {});
      }
    }
  });

  test('optimistic conflict resolves via accept-incoming', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin');
    const adminToken = await getAuthToken(request, 'admin');
    const superadminScopeCookie = buildScopeCookieFromToken(superadminToken);
    const superadminScopeHeaders = superadminScopeCookie ? { cookie: superadminScopeCookie } : undefined;

    let previousSettings: RecordLockSettings | null = null;
    let personId: string | null = null;
    let ownerLockToken: string | null = null;

    try {
      previousSettings = await getRecordLockSettings(request, superadminToken);
      await saveRecordLockSettings(request, superadminToken, {
        ...previousSettings,
        enabled: true,
        strategy: 'optimistic',
        enabledResources: ['customers.person'],
        notifyOnConflict: true,
      });

      const baseName = `QA TC-LOCK-CRM-person Opt ${Date.now()}`;
      personId = await createPersonFixture(request, adminToken, {
        firstName: 'QA',
        lastName: `Optimistic ${Date.now()}`,
        displayName: baseName,
      });

      const acquire = await acquireRecordLock(
        request,
        superadminToken,
        'customers.person',
        personId,
        superadminScopeHeaders,
      );
      expect(acquire.status).toBe(200);
      ownerLockToken = (acquire.body?.lock as { token?: string | null } | undefined)?.token ?? null;
      const baseLogId = (acquire.body as { latestActionLogId?: string | null } | null)?.latestActionLogId ?? null;
      expect(ownerLockToken).toBeTruthy();
      expect(baseLogId).toBeTruthy();

      const incomingName = `QA TC-LOCK-CRM-person Incoming ${Date.now()}`;
      const incomingUpdate = await updatePerson(request, adminToken, personId, incomingName);
      expect(incomingUpdate.status).toBe(200);

      const mineName = `QA TC-LOCK-CRM-person Mine ${Date.now()}`;
      const staleUpdate = await updatePerson(
        request,
        superadminToken,
        personId,
        mineName,
        { token: ownerLockToken, baseLogId, resolution: 'normal' },
        superadminScopeHeaders,
      );
      expect(staleUpdate.status).toBe(409);
      expect(staleUpdate.body?.code).toBe('record_lock_conflict');
      const conflict = staleUpdate.body?.conflict as { id?: string; changes?: unknown[] } | undefined;
      expect(conflict?.changes).toEqual(expect.arrayContaining([
        expect.objectContaining({
          field: 'entity.displayName',
          baseValue: baseName,
          incomingValue: incomingName,
          mineValue: mineName,
        }),
      ]));
      const conflictId = conflict?.id ?? null;
      expect(conflictId).toBeTruthy();

      const resolution = await releaseRecordLock(
        request,
        superadminToken,
        'customers.person',
        personId,
        ownerLockToken as string,
        'conflict_resolved',
        { conflictId, resolution: 'accept_incoming' },
        superadminScopeHeaders,
      );
      expect(resolution.status).toBe(200);
      expect(resolution.body?.conflictResolved).toBe(true);
      ownerLockToken = null;

      const finalName = await getPersonDisplayName(request, adminToken, personId);
      expect(finalName).toBe(incomingName);
    } finally {
      if (ownerLockToken && personId) {
        await releaseRecordLock(
          request,
          superadminToken,
          'customers.person',
          personId,
          ownerLockToken,
          'cancelled',
          undefined,
          superadminScopeHeaders,
        ).catch(() => {});
      }
      await cleanupPerson(request, adminToken, personId);
      if (previousSettings) {
        await saveRecordLockSettings(request, superadminToken, previousSettings).catch(() => {});
      }
    }
  });

  test('optimistic conflict resolves via accept-mine', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin');
    const adminToken = await getAuthToken(request, 'admin');
    const superadminScopeCookie = buildScopeCookieFromToken(superadminToken);
    const superadminScopeHeaders = superadminScopeCookie ? { cookie: superadminScopeCookie } : undefined;

    let previousSettings: RecordLockSettings | null = null;
    let personId: string | null = null;
    let ownerLockToken: string | null = null;

    try {
      previousSettings = await getRecordLockSettings(request, superadminToken);
      await saveRecordLockSettings(request, superadminToken, {
        ...previousSettings,
        enabled: true,
        strategy: 'optimistic',
        enabledResources: ['customers.person'],
        notifyOnConflict: true,
      });

      personId = await createPersonFixture(request, adminToken, {
        firstName: 'QA',
        lastName: `AcceptMine ${Date.now()}`,
        displayName: `QA TC-LOCK-CRM-person AM ${Date.now()}`,
      });

      const acquire = await acquireRecordLock(
        request,
        superadminToken,
        'customers.person',
        personId,
        superadminScopeHeaders,
      );
      expect(acquire.status).toBe(200);
      ownerLockToken = (acquire.body?.lock as { token?: string | null } | undefined)?.token ?? null;
      const baseLogId = (acquire.body as { latestActionLogId?: string | null } | null)?.latestActionLogId ?? null;
      expect(ownerLockToken).toBeTruthy();
      expect(baseLogId).toBeTruthy();

      const incomingName = `QA TC-LOCK-CRM-person AM Incoming ${Date.now()}`;
      const incomingUpdate = await updatePerson(request, adminToken, personId, incomingName);
      expect(incomingUpdate.status).toBe(200);

      const conflictAttempt = await updatePerson(
        request,
        superadminToken,
        personId,
        `QA TC-LOCK-CRM-person AM Mine ${Date.now()}`,
        { token: ownerLockToken, baseLogId, resolution: 'normal' },
        superadminScopeHeaders,
      );
      expect(conflictAttempt.status).toBe(409);
      const conflictId = (conflictAttempt.body?.conflict as { id?: string } | undefined)?.id ?? null;
      expect(conflictId).toBeTruthy();

      const mineName = `QA TC-LOCK-CRM-person AM Keep Mine ${Date.now()}`;
      const resolveAttempt = await updatePerson(
        request,
        superadminToken,
        personId,
        mineName,
        { token: ownerLockToken, baseLogId, resolution: 'accept_mine', conflictId },
        superadminScopeHeaders,
      );
      expect(resolveAttempt.status).toBe(200);
      ownerLockToken = null;

      const finalName = await getPersonDisplayName(request, adminToken, personId);
      expect(finalName).toBe(mineName);
    } finally {
      if (ownerLockToken && personId) {
        await releaseRecordLock(
          request,
          superadminToken,
          'customers.person',
          personId,
          ownerLockToken,
          'cancelled',
          undefined,
          superadminScopeHeaders,
        ).catch(() => {});
      }
      await cleanupPerson(request, adminToken, personId);
      if (previousSettings) {
        await saveRecordLockSettings(request, superadminToken, previousSettings).catch(() => {});
      }
    }
  });

  test('keeps the active conflict and draft through responsive panel changes', async ({ baseURL, browser, page, request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin');
    const previousSettings = await getRecordLockSettings(request, superadminToken);
    const features = ['customers.people.view', 'customers.people.manage', 'record_locks.view'];
    const personApi = '/api/customers/people';
    let editor: ScopedActor | undefined;
    let incomingEditor: ScopedActor | undefined;
    let personId: string | null = null;
    let incomingPage: Page | undefined;

    const isRecordLockRequest = (candidate: Request, action: string) =>
      candidate.method() === 'POST'
      && new URL(candidate.url()).pathname === `/api/record_locks/${action}`
      && candidate.postDataJSON()?.resourceId === personId;

    const savePerson = async (target: Page) => {
      const [response] = await Promise.all([
        target.waitForResponse((response) => response.request().method() === 'PUT'
          && new URL(response.url()).pathname === personApi
          && response.request().postDataJSON()?.id === personId),
        target.getByRole('button', { name: 'Save', exact: true }).click(),
      ]);
      expect(response.status()).toBe(200);
    };

    try {
      await saveRecordLockSettings(request, superadminToken, {
        ...previousSettings,
        enabled: true,
        strategy: 'optimistic',
        enabledResources: ['customers.person'],
        notifyOnConflict: false,
      });
      editor = await createMinimalRoleUser(request, { features, label: 'person-resize-editor' });
      incomingEditor = await createMinimalRoleUser(request, { features, label: 'person-resize-incoming' });
      const displayName = `QA panel resize ${Date.now()}`;
      personId = await createPersonFixture(request, editor.token, {
        firstName: 'Lena', lastName: 'Panel', displayName,
      });
      const detailPath = `/backend/customers/people-v2/${personId}`;
      const wideViewport = { width: 1850, height: 950 };
      await page.setViewportSize(wideViewport);
      incomingPage = await browser.newPage({ baseURL, viewport: wideViewport });

      for (const [actor, target] of [[editor, page], [incomingEditor, incomingPage]] as const) {
        target.setDefaultTimeout(20_000);
        await actor.openSession(target, { locale: 'en' });
        const [acquire] = await Promise.all([
          target.waitForResponse((response) => isRecordLockRequest(response.request(), 'acquire')),
          target.goto(detailPath, { waitUntil: 'domcontentloaded' }),
        ]);
        expect(acquire.status()).toBe(200);
        expect(await acquire.json()).toMatchObject({ currentUserId: actor.userId, lock: { token: expect.any(String) } });
        await expect(target.locator('[data-zone-layout-mode="side-by-side"][data-persistence-hydrated="true"]')).toBeVisible();
      }

      const incomingToken = incomingEditor.token;
      const readPerson = async () => {
        const response = await apiRequest(request, 'GET', `${personApi}/${personId}`, { token: incomingToken });
        expect(response.status()).toBe(200);
        const { person, profile, customFields } = await response.json();
        return { person, profile, customFields };
      };
      const draftField = page.getByLabel(/^first name/i).first();
      const form = draftField.locator('xpath=ancestor::form');
      const formId = (await form.getAttribute('id')) ?? '';
      expect(formId).toBeTruthy();
      const draft = 'Lena QA draft';
      const incomingEmail = `qa-resize-${personId}@example.test`;
      await draftField.fill(draft);
      await incomingPage.getByRole('textbox', { name: /e-?mail/i }).first().fill(incomingEmail);
      await savePerson(incomingPage);
      const incoming = await readPerson();
      expect(incoming).toMatchObject({ person: { primaryEmail: incomingEmail }, profile: { firstName: 'Lena' } });

      const saveButton = page.getByRole('button', { name: 'Save', exact: true });
      const [blocked] = await Promise.all([
        page.waitForResponse((response) => isRecordLockRequest(response.request(), 'validate')),
        saveButton.click(),
      ]);
      expect(await blocked.json()).toMatchObject({ ok: false, code: 'record_lock_conflict' });
      const conflict = page.getByRole('dialog', { name: 'Conflict detected', exact: true });
      await expect(conflict.getByText(incomingEmail, { exact: true })).toBeVisible();

      const releases: string[] = [];
      page.on('request', (candidate) => {
        if (isRecordLockRequest(candidate, 'release')) releases.push(candidate.postDataJSON().reason);
      });
      await page.setViewportSize({ width: 1130, height: 950 });
      await expect(page.locator('[data-zone-layout-mode="collapsed"]')).toBeVisible();
      await expect(conflict).toBeVisible();
      await expect(form).toHaveAttribute('id', formId);
      await expect(draftField).toHaveValue(draft);
      await page.setViewportSize({ width: 980, height: 950 });
      await expect(page.locator('[data-zone-layout-mode="stacked"]')).toBeVisible();
      await expect(conflict).toBeVisible();
      await page.setViewportSize(wideViewport);
      await expect(page.locator('[data-zone-layout-mode="side-by-side"]')).toBeVisible();
      await expect(conflict).toBeVisible();
      await expect(form).toHaveAttribute('id', formId);
      expect(releases).toEqual([]);

      await conflict.getByRole('button', { name: 'Keep editing' }).click();
      await expect(draftField).toHaveValue(draft);
      await saveButton.click();
      await expect(conflict).toBeVisible();
      expect(await readPerson()).toEqual(incoming);

      await conflict.getByRole('button', { name: 'Accept incoming' }).click();
      await expect(draftField).toHaveValue('Lena');
      await expect(page.getByRole('textbox', { name: /e-?mail/i }).first()).toHaveValue(incomingEmail);
      await draftField.fill(draft);
      await savePerson(page);
      const saved = await readPerson();
      expect(saved).toMatchObject({
        person: { displayName, primaryEmail: incomingEmail },
        profile: { firstName: draft, lastName: 'Panel' },
      });

      await draftField.fill('Discard this draft');
      await page.getByRole('complementary').getByRole('link', { name: 'People', exact: true }).click();
      const discard = page.getByRole('alertdialog', { name: 'Discard unsaved changes?' });
      const [release] = await Promise.all([
        page.waitForResponse((response) => isRecordLockRequest(response.request(), 'release')
          && response.request().postDataJSON()?.reason === 'unmount'),
        discard.getByRole('button', { name: 'Discard changes', exact: true }).click(),
      ]);
      expect(release.status()).toBe(200);
      await expect(page).toHaveURL(/\/backend\/customers\/people(?:\?.*)?$/);
      await expect(conflict).toHaveCount(0);
      expect(await readPerson()).toEqual(saved);
    } finally {
      await Promise.allSettled([page.close(), incomingPage?.close()]);
      await cleanupPerson(request, editor?.token ?? superadminToken, personId);
      await Promise.all([
        incomingEditor?.cleanup(),
        editor?.cleanup(),
        saveRecordLockSettings(request, superadminToken, previousSettings),
      ]);
    }
  });
});
