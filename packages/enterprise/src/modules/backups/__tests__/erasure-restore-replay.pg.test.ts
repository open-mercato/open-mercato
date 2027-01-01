/** @jest-environment node */
import { runIsolatedBackupRestoreErasureReplayVerification } from '../__integration__/helpers/erasureRestoreReplayFixture'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('isolated backup-restore GDPR erasure replay verification', () => {
  it(
    'restores a pre-erasure encrypted backup into an isolated database, replays post-backup Data Exit erasures before reopening, removes restored PII, preserves permissible retention evidence, and leaves independent tenant controls intact',
    async () => {
      const evidence = await runIsolatedBackupRestoreErasureReplayVerification()

      // 1. Real encrypted backup & isolated quarantined restore guarantees
      expect(evidence.backup.encryption).toBe('age-v1')
      expect(evidence.backup.archiveContainsPlaintextPii).toBe(false)
      expect(evidence.backup.verifyExitCode).toBe(0)
      expect(evidence.backup.sourceDatabaseName).not.toBe(evidence.backup.restoreDatabaseName)
      expect(evidence.backup.sourceDatabaseOid).not.toBe(evidence.backup.restoreDatabaseOid)
      expect(['BACKUP_TARGET_NOT_EMPTY', 'BACKUP_TARGET_IS_SOURCE']).toContain(
        evidence.backup.sameDatabaseRefusalCode,
      )
      expect(evidence.backup.restoreQuarantined).toBe(true)
      expect(evidence.backup.restorePromotionReady).toBe(true)

      // 2. External off-database erasure register selects strictly post-backup entries (finishedAt > T)
      expect(evidence.register.totalEntries).toBe(3)
      expect(evidence.register.selectedPostBackupCount).toBe(2)
      expect(evidence.register.selectedEntryIds).toEqual([
        'post-backup-hard-delete',
        'post-backup-anonymize',
      ])
      expect(evidence.register.selectedEntryIds).not.toContain(evidence.register.skippedPreBackupEntryId)

      // 3. Anti-vacuous proof: pre-erasure values WERE resurrected in isolated restore DB before replay
      expect(evidence.preReplayResurrection).toEqual({
        deletePersonPresent: true,
        restoredContactPointCount: 2,
        deleteUserPresent: true,
        deletePortalUserPresent: true,
        deleteConsentIpIntact: true,
        deleteActionLogUnstripped: true,
        deleteIndexPresent: true,
        deleteCustomFieldsCount: 2,
        priorSubjectExportActive: true,
        anonymizePersonPreErasureIntact: true,
        sourceErasureRunsAbsentFromRestore: true,
      })

      // 4. Both source and replayed Data Exit erasures completed with zero notCovered gaps and minimized SHA-256 certificates
      for (const run of [
        evidence.sourceErasures.hardDelete,
        evidence.sourceErasures.anonymize,
        evidence.replayedErasures.hardDelete,
        evidence.replayedErasures.anonymize,
      ]) {
        expect(run.status).toBe('completed')
        expect(run.notCoveredCount).toBe(0)
        expect(run.certificateSha256).toMatch(/^[0-9a-f]{64}$/)
      }
      expect(evidence.replayedErasures.hardDelete.retainedTables).toContainEqual({
        table: 'user_consents',
        reason: 'legal_retention',
        disposition: 'independent_evidence',
      })

      // 5. Post-replay verification before reopening:
      //    - zero restored pre-erasure PII markers anywhere in public schema
      //    - permissible retention evidence (scrubbed Art. 7(1) consent with valid integrity hash + stripped action_logs headers) preserved
      //    - independent Tenant B and non-erased Tenant A controls survive intact
      //    - cross-tenant replay operator denied; repeated replay preview is idempotent
      expect(evidence.postReplayVerification.publicSchemaResidueHits).toEqual([])
      expect(evidence.postReplayVerification).toMatchObject({
        deletePersonCount: 0,
        remainingContactPointCount: 0,
        deleteUserCount: 0,
        deletePortalUserCount: 0,
        deleteCustomFieldsCount: 0,
        deleteEntityIndexCount: 0,
        priorSubjectExportStatus: 'expired',
        priorSubjectExportIdentifierCount: 0,
        deleteActionLogStripped: true,
        deleteConsentRetained: true,
        deleteConsentIpScrubbed: true,
        deleteConsentSourceScrubbed: true,
        deleteConsentIntegrityValid: true,
        anonymizePersonAnonymized: true,
        anonymizePersonDisplayName: 'Anonymized person',
        anonymizePersonPrimaryEmail: null,
        anonymizePersonAddressCount: 0,
        anonymizeActionLogStripped: true,
        anonymizeEntityIndexContainsPreErasureMarker: false,
        sharedDealPreserved: true,
        tenantAControlPersonIntact: true,
        tenantAOperatorActive: true,
        tenantAConfigIntact: true,
        tenantBPersonIntact: true,
        tenantBConfigIntact: true,
        tenantBConsentIpIntact: true,
        tenantBActionLogUnstripped: true,
        tenantBEntityIndexIntact: true,
        idempotentReReplayRootTotal: 0,
        unauthorizedOperatorDenied: true,
      })
    },
    180_000,
  )
})
