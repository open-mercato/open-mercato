import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Reviewed safe scalar leaf paths inside `eudr_product_mappings.product_snapshot`,
 * matching `productSnapshotSchema` in `data/validators.ts`.
 */
const EUDR_PRODUCT_SNAPSHOT_ALLOWED_PATHS = [
  'name',
  'sku',
] as const

/**
 * Reviewed safe scalar leaf paths inside `eudr_plots.supplier_snapshot` and
 * `eudr_evidence_submissions.supplier_snapshot`, matching
 * `supplierSnapshotSchema` in `data/validators.ts`.
 */
const EUDR_SUPPLIER_SNAPSHOT_ALLOWED_PATHS = [
  'displayName',
] as const

/**
 * Reviewed safe scalar leaf paths inside `eudr_due_diligence_statements.order_snapshot`,
 * matching `orderSnapshotSchema` in `data/validators.ts`.
 */
const EUDR_ORDER_SNAPSHOT_ALLOWED_PATHS = [
  'orderNumber',
] as const

/**
 * Reviewed safe GeoJSON leaf paths inside `eudr_plots.geometry` and
 * `eudr_evidence_submissions.geolocation`.
 *
 * Covers both bare GeoJSON geometries (`Point`, `Polygon`, `MultiPolygon` via
 * `type` + `coordinates`) and GeoJSON `Feature` wrappers (`type`,
 * `geometry.type`, `geometry.coordinates`, where `coordinates` contains only
 * numeric arrays).
 *
 * Explicitly omits arbitrary `properties.*` bags on GeoJSON `Feature` objects,
 * `features` object arrays on `FeatureCollection` payloads, and any unreviewed
 * passthrough keys.
 */
const EUDR_GEOJSON_ALLOWED_PATHS = [
  'type',
  'coordinates',
  'geometry.type',
  'geometry.coordinates',
] as const

/**
 * Reviewed safe scalar leaf paths inside `eudr_risk_assessments.criteria`,
 * covering every fixed regulatory Art. 10 EUDR risk criterion key in
 * `EUDR_RISK_CRITERIA_KEYS` (`lib/reference-data.ts`) with its validated
 * `answer` and `note` fields (`riskCriteriaEntrySchema` in `data/validators.ts`).
 */
const EUDR_RISK_CRITERIA_ALLOWED_PATHS = [
  'deforestation_trend.answer',
  'deforestation_trend.note',
  'environmental_governance.answer',
  'environmental_governance.note',
  'corruption_land_use.answer',
  'corruption_land_use.note',
  'chain_complexity.answer',
  'chain_complexity.note',
  'intermediaries_count.answer',
  'intermediaries_count.note',
  'mixing_risk.answer',
  'mixing_risk.note',
  'prior_noncompliance.answer',
  'prior_noncompliance.note',
  'land_title_permits.answer',
  'land_title_permits.note',
  'indigenous_rights.answer',
  'indigenous_rights.note',
  'protected_areas.answer',
  'protected_areas.note',
  'labor_human_rights.answer',
  'labor_human_rights.note',
  'plot_deforestation_history.answer',
  'plot_deforestation_history.note',
  'document_completeness.answer',
  'document_completeness.note',
  'document_verifiability.answer',
  'document_verifiability.note',
  'supplier_transparency.answer',
  'supplier_transparency.note',
] as const

/**
 * Data Exit declaration for the Core `eudr` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies,
 * exclusions, denyFields, or tenant-shared opt-in).
 *
 * Table classification (all 6 owned tables):
 * - Regulatory product classification: `eudr_product_mappings`.
 * - Statutory Reg. (EU) 2023/1115 (EUDR) compliance & due-diligence records:
 *   `eudr_plots`, `eudr_evidence_submissions`, `eudr_due_diligence_statements`,
 *   `eudr_risk_assessments`, `eudr_mitigation_actions`.
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted across all 6 entities as the scope root.
 * - `eudr:eudr_due_diligence_statement.referenced_statements`: object array
 *   (`Array<{ referenceNumber, verificationNumber? }>`) not expressible as flat
 *   scalar leaf paths and stripped fail-closed by `projectGdprReturnRow`.
 * - `eudr:eudr_risk_assessment.country_risks`: object array
 *   (`Array<{ country, tier }>`) not expressible as flat scalar leaf paths and
 *   stripped fail-closed by `projectGdprReturnRow`.
 * - `eudr:eudr_plot.geometry.properties.*` and
 *   `eudr:eudr_evidence_submission.geolocation.{properties.*,features}`:
 *   arbitrary GeoJSON `Feature` property bags, `FeatureCollection` object
 *   arrays, and unreviewed passthrough keys.
 * - Unreviewed keys inside `product_snapshot`, `supplier_snapshot`,
 *   `order_snapshot`, and `criteria` outside the reviewed allowlists.
 *
 * Primitive arrays retained in `allowFields`:
 * - `eudr:eudr_plot.validation_warnings` (`string[]`).
 * - `eudr:eudr_evidence_submission.attachment_ids` (UUID `string[]` referencing
 *   `attachments:attachment`), `plot_ids` (UUID `string[]`), and
 *   `missing_fields` (`string[]`).
 *
 * Encryption, scoping & external-file notes:
 * - Encrypted scalar text columns in `eudr/encryption.ts`
 *   (`eudr_evidence_submissions.{producer_name,notes}`,
 *   `eudr_plots.producer_name`, `eudr_risk_assessments.notes`, and
 *   `eudr_mitigation_actions.notes`) are allowlisted and decrypted in plain
 *   mode by the Data Exit exporter prior to projection.
 * - All 6 tables carry non-null `tenant_id` and non-null `organization_id` for
 *   strict tenant and organization isolation (`includeTenantSharedRowsInOrgScope`
 *   remains unset).
 * - `eudr` owns no separate out-of-database storage driver or file store.
 *   Supporting compliance evidence files referenced via `attachment_ids` (and
 *   linked `attachments:attachment` rows) are owned and enumerated by the
 *   `attachments` module's `attachments.files` external object source; annual
 *   Exclude filed_packet (encrypted nested data), filed_risk and evidence_digest.
 *   CSV reports and draft statement export bundles are computed on the fly in HTTP
 *   responses and never persisted.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'eudr:eudr_product_mapping': {
        allowFields: [
          'id',
          'organization_id',
          'product_id',
          'commodity',
          'hs_code',
          'species_scientific_name',
          'species_common_name',
          'is_in_scope',
          'notes',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          product_snapshot: [...EUDR_PRODUCT_SNAPSHOT_ALLOWED_PATHS],
        },
      },
      'eudr:eudr_plot': {
        allowFields: [
          'id',
          'organization_id',
          'supplier_entity_id',
          'name',
          'external_id',
          'description',
          'origin_country',
          'plot_type',
          'area_ha',
          'validation_warnings',
          'producer_name',
          'is_active',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          supplier_snapshot: [...EUDR_SUPPLIER_SNAPSHOT_ALLOWED_PATHS],
          geometry: [...EUDR_GEOJSON_ALLOWED_PATHS],
        },
      },
      'eudr:eudr_evidence_submission': {
        allowFields: [
          'id',
          'organization_id',
          'supplier_entity_id',
          'commodity',
          'product_mapping_id',
          'statement_id',
          'origin_country',
          'quantity_kg',
          'batch_number',
          'harvest_from',
          'harvest_to',
          'producer_name',
          'attachment_ids',
          'plot_ids',
          'status',
          'completeness_score',
          'missing_fields',
          'notes',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          supplier_snapshot: [...EUDR_SUPPLIER_SNAPSHOT_ALLOWED_PATHS],
          geolocation: [...EUDR_GEOJSON_ALLOWED_PATHS],
        },
      },
      'eudr:eudr_due_diligence_statement': {
        allowFields: [
          'id',
          'organization_id',
          'title',
          'commodity',
          'reference_number',
          'verification_number',
          'status',
          'activity_type',
          'actor_role',
          'quantity_kg',
          'supplementary_unit',
          'supplementary_quantity',
          'order_id',
          'submitted_at',
          'reference_issued_at',
          'notes',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          order_snapshot: [...EUDR_ORDER_SNAPSHOT_ALLOWED_PATHS],
        },
      },
      'eudr:eudr_risk_assessment': {
        allowFields: [
          'id',
          'organization_id',
          'statement_id',
          'overall_tier',
          'conclusion',
          'is_simplified',
          'assessed_at',
          'assessed_by_name',
          'review_due_at',
          'notes',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          criteria: [...EUDR_RISK_CRITERIA_ALLOWED_PATHS],
        },
      },
      'eudr:eudr_mitigation_action': {
        allowFields: [
          'id',
          'organization_id',
          'risk_assessment_id',
          'action_type',
          'title',
          'description',
          'status',
          'due_date',
          'completed_at',
          'notes',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
    },
  },
}

export default dataExit
