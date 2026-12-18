<<<<<<< HEAD
import { expect, test } from '@playwright/test';
import { getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api';
import { createPersonFixture } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures';
=======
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
>>>>>>> e705e64393 (fix(security): enforce record-lock target read access and sales widget document permissions (#12984))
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
});
