import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  createFeatureToggleFixture,
  deleteFeatureToggleIfExists,
} from '@open-mercato/core/helpers/integration/featureTogglesFixtures';
import {
  getRecordLockSettings,
  saveRecordLockSettings,
  setFeatureToggleOverride,
  type RecordLockSettings,
} from './helpers/recordLocks';

/**
 * TC-LOCK-FT-override: Phase 6b record-locks coverage for the FEATURE-TOGGLE
 * OVERRIDE surface (`feature_toggles.feature_toggle_override`).
 *
 * Per-tenant toggle overrides are written via `PUT /api/feature_toggles/overrides`,
 * which (after Phase 6b — correcting the spec's earlier "exempt") routes through
 * the async DI-aware seam `enforceCommandOptimisticLockWithGuards` on the
 * existing override row's `updated_at`. The lock only engages once an override
 * row exists (the first set has no prior version). A stale overwrite 409s; a
 * fresh-version overwrite succeeds.
 *
 * Creates its own boolean toggle and deletes it in `finally`, together with its
 * override, then restores the record-lock settings.
 */
test.describe('TC-LOCK-FT-override: optimistic conflict on feature toggle override edit', () => {
  test.describe.configure({ timeout: 120_000 });

  const CONFLICT_CODES = ['optimistic_lock_conflict', 'record_lock_conflict'];

  test('a stale override edit 409s; a fresh-version edit succeeds', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin');
    const identifier = `qa_record_lock_override_${randomUUID()}`;

    let previousSettings: RecordLockSettings | null = null;
    let toggleId: string | null = null;

    const readOverrideUpdatedAt = async () => {
      const response = await apiRequest(request, 'GET',
        `/api/feature_toggles/overrides?identifier=${encodeURIComponent(identifier)}&pageSize=1`,
        { token: superadminToken },
      );
      expect(response.status()).toBe(200);
      const payload = await readJsonSafe<{ items?: Array<{ toggleId: string; updatedAt: string | null }> }>(response);
      return payload?.items?.find((row) => row.toggleId === toggleId)?.updatedAt ?? null;
    };

    try {
      previousSettings = await getRecordLockSettings(request, superadminToken);
      await saveRecordLockSettings(request, superadminToken, {
        ...previousSettings,
        enabled: true,
        strategy: 'optimistic',
        enabledResources: ['feature_toggles.feature_toggle_override'],
      });

      toggleId = await createFeatureToggleFixture(request, superadminToken, {
        identifier,
        name: 'QA record lock override',
        type: 'boolean',
        defaultValue: false,
      });

      // First set — establishes (or refreshes) the override row so a version exists.
      const firstSet = await setFeatureToggleOverride(request, superadminToken, {
        toggleId,
        isOverride: true,
        overrideValue: true,
      });
      expect(firstSet.status).toBeLessThan(300);

      const baseUpdatedAt = await readOverrideUpdatedAt();
      expect(baseUpdatedAt).toBeTruthy();

      // Incoming writer wins and advances the version.
      const incoming = await setFeatureToggleOverride(
        request,
        superadminToken,
        { toggleId, isOverride: true, overrideValue: false },
        baseUpdatedAt,
      );
      expect(incoming.status).toBeLessThan(300);

      // Stale writer replays the now-outdated version → conflict.
      const stale = await setFeatureToggleOverride(
        request,
        superadminToken,
        { toggleId, isOverride: true, overrideValue: true },
        baseUpdatedAt,
      );
      expect(stale.status).toBe(409);
      expect(CONFLICT_CODES).toContain(stale.body?.code as string);

      const freshUpdatedAt = await readOverrideUpdatedAt();
      expect(freshUpdatedAt).toBeTruthy();
      expect(freshUpdatedAt).not.toBe(baseUpdatedAt);

      const resaved = await setFeatureToggleOverride(
        request,
        superadminToken,
        { toggleId, isOverride: true, overrideValue: true },
        freshUpdatedAt,
      );
      expect(resaved.status).toBeLessThan(300);
    } finally {
      try {
        if (toggleId) {
          const cleared = await setFeatureToggleOverride(request, superadminToken, {
            toggleId,
            isOverride: false,
            overrideValue: false,
          });
          expect(cleared.status).toBeLessThan(300);
        }
      } finally {
        await deleteFeatureToggleIfExists(request, superadminToken, toggleId);
        if (previousSettings) {
          await saveRecordLockSettings(request, superadminToken, previousSettings).catch(() => {});
        }
      }
    }
  });
});
