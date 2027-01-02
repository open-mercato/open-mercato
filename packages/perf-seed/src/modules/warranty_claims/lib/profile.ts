import type {
  WarrantyClaimChannel,
  WarrantyClaimConditionGrade,
  WarrantyClaimPriority,
  WarrantyClaimStatus,
  WarrantyClaimType,
} from '@open-mercato/core/modules/warranty_claims/data/validators'
import type {
  ProductSeedSpec,
  TroubleshootingGuideSeedSpec,
  VendorPolicySeedSpec,
  WarrantyClaimsPerfProfile,
  WarrantyClaimsPerfProfileId,
} from './types'

export const DEFAULT_FAULT_CODES = [
  'defective',
  'damaged-in-transit',
  'wrong-item',
  'worn',
  'doa',
] as const

export const DEFAULT_REASON_CODES = [
  'warranty-defect',
  'customer-remorse',
  'wrong-order',
  'core-exchange',
  'vendor-recall',
] as const

export const DEFAULT_REJECTION_REASON_CODES = [
  'out-of-warranty',
  'no-proof-of-purchase',
  'physical-abuse',
  'not-our-product',
  'duplicate-claim',
] as const

/**
 * Interleaved 24-slot lifecycle schedule so even small-scale runs (`--tier XS --scale 0.1` => 40 claims)
 * cover every frozen `CLAIM_STATUSES` value with realistic desk proportions.
 */
export const STATUS_CYCLE: readonly WarrantyClaimStatus[] = [
  'draft',
  'submitted',
  'in_review',
  'info_requested',
  'approved',
  'awaiting_return',
  'received',
  'inspecting',
  'resolved',
  'rejected',
  'closed',
  'cancelled',
  'in_review',
  'approved',
  'awaiting_return',
  'resolved',
  'closed',
  'submitted',
  'received',
  'inspecting',
  'resolved',
  'closed',
  'info_requested',
  'resolved',
]

/**
 * Primary intake claim types (interleaved). `vendor_recovery` claims are paired atomically
 * with eligible resolved/closed `warranty` claims in the same batch.
 */
export const PRIMARY_CLAIM_TYPE_CYCLE: readonly Exclude<WarrantyClaimType, 'vendor_recovery'>[] = [
  'warranty',
  'return',
  'warranty',
  'core_return',
  'warranty',
  'return',
  'warranty',
  'core_return',
  'warranty',
  'return',
  'warranty',
  'warranty',
]

export const PRIORITY_CYCLE: readonly WarrantyClaimPriority[] = [
  'normal',
  'high',
  'low',
  'urgent',
  'normal',
  'high',
  'normal',
  'low',
]

export const CHANNEL_CYCLE: readonly WarrantyClaimChannel[] = [
  'portal',
  'staff',
  'api',
  'portal',
  'staff',
]

export const CONDITION_GRADE_CYCLE: readonly WarrantyClaimConditionGrade[] = ['A', 'B', 'C', 'D']

export const RETURN_CARRIERS = ['UPS', 'FedEx', 'DHL', 'DPD', 'USPS'] as const

export const SYNTHETIC_CUSTOMER_COMPANIES = [
  'Northstar Industrial Supply',
  'Baltic Precision Machinery',
  'Alpine Fleet Hydraulics',
  'Cinderblock Logistics Group',
  'Redwood Automation Works',
  'Harborline Equipment Co',
  'Keystone Fabrication Labs',
  'Summit Telemetry Corp',
  'Verve Robotics Holdings',
  'Meridian Field Services',
  'Ironwood Heavy Systems',
  'Clearwater Energy Parts',
] as const

export const UNIQUE_CLAIM_TOKEN_PREFIX = 'wperf'

export const NO_MATCH_TERMS = [
  'wty-nomatch-zz991',
  'rma-phantom-00000',
  'serial-nonexistent-99x',
] as const

export const VENDOR_POLICY_SPECS: readonly VendorPolicySeedSpec[] = [
  {
    key: 'nordic-drive',
    vendorName: 'Nordic Drive Systems',
    vendorRef: 'VND-NDS-001',
    coverageMonths: 24,
    claimableReasonCodes: ['warranty-defect', 'vendor-recall'],
    recoveryRatePct: '85.00',
    contactEmail: 'warranty-recovery@nordic-drive.example.test',
    autoGenerateRecovery: true,
    isActive: true,
  },
  {
    key: 'apex-optics',
    vendorName: 'Apex Precision Optics',
    vendorRef: 'VND-APO-002',
    coverageMonths: 36,
    claimableReasonCodes: ['warranty-defect'],
    recoveryRatePct: '100.00',
    contactEmail: 'rma-desk@apex-optics.example.test',
    autoGenerateRecovery: true,
    isActive: true,
  },
  {
    key: 'vanguard-power',
    vendorName: 'Vanguard Power Controls',
    vendorRef: 'VND-VPC-003',
    coverageMonths: 18,
    claimableReasonCodes: ['warranty-defect', 'vendor-recall', 'core-exchange'],
    recoveryRatePct: '75.00',
    contactEmail: 'claims@vanguard-power.example.test',
    autoGenerateRecovery: false,
    isActive: true,
  },
  {
    key: 'meridian-thermal',
    vendorName: 'Meridian Thermal Components',
    vendorRef: 'VND-MTC-004',
    coverageMonths: 24,
    claimableReasonCodes: ['warranty-defect'],
    recoveryRatePct: '60.00',
    contactEmail: 'supplier-claims@meridian-thermal.example.test',
    autoGenerateRecovery: true,
    isActive: true,
  },
  {
    key: 'cobalt-sensors-zero',
    vendorName: 'Cobalt Sensor Foundry',
    vendorRef: 'VND-CSF-005',
    coverageMonths: 12,
    claimableReasonCodes: ['warranty-defect'],
    recoveryRatePct: '0.00',
    contactEmail: 'support@cobalt-sensors.example.test',
    autoGenerateRecovery: false,
    isActive: true,
  },
  {
    key: 'legacy-archive-inactive',
    vendorName: 'Legacy Mechanical Works',
    vendorRef: 'VND-LMW-006',
    coverageMonths: 12,
    claimableReasonCodes: ['vendor-recall'],
    recoveryRatePct: '50.00',
    contactEmail: 'archive-rma@legacy-mech.example.test',
    autoGenerateRecovery: false,
    isActive: false,
  },
]

export const TROUBLESHOOTING_GUIDE_SPECS: readonly TroubleshootingGuideSeedSpec[] = [
  {
    key: 'warranty-defect-power',
    claimType: 'warranty',
    reasonCode: 'warranty-defect',
    title: 'Hardware power & controller diagnostics',
    isActive: true,
    steps: {
      prompt: 'Does the unit power on with a verified supply?',
      options: [
        {
          label: 'No indicator lights or power draw',
          next: {
            prompt: 'Has the inline thermal fuse been verified intact?',
            options: [
              { label: 'Fuse intact; unit still unresponsive', reasonCode: 'warranty-defect' },
              { label: 'Fuse blown due to surge', resolution: 'Replace inline fuse and retest before RMA.' },
            ],
          },
        },
        {
          label: 'Powers on but reports controller fault code',
          reasonCode: 'warranty-defect',
        },
      ],
    },
  },
  {
    key: 'warranty-recall-verify',
    claimType: 'warranty',
    reasonCode: 'vendor-recall',
    title: 'Vendor recall serial & lot verification',
    isActive: true,
    steps: {
      prompt: 'Does the serial number fall inside an active recall lot?',
      options: [
        { label: 'Yes — confirmed affected lot', reasonCode: 'vendor-recall' },
        { label: 'No — outside recall range', resolution: 'Continue standard warranty intake.' },
      ],
    },
  },
  {
    key: 'return-transit-damage',
    claimType: 'return',
    reasonCode: 'wrong-order',
    title: 'Return packaging & wrong-item intake check',
    isActive: true,
    steps: {
      prompt: 'Is the outer factory seal still unopened?',
      options: [
        { label: 'Unopened original packaging', reasonCode: 'wrong-order' },
        { label: 'Opened packaging with transit damage', resolution: 'Attach carrier delivery photos before approving return.' },
      ],
    },
  },
  {
    key: 'return-remorse-policy',
    claimType: 'return',
    reasonCode: 'customer-remorse',
    title: 'Standard return window eligibility check',
    isActive: true,
    steps: {
      prompt: 'Was the order delivered within the configured return window?',
      options: [
        { label: 'Within return window and resaleable', reasonCode: 'customer-remorse' },
        { label: 'Past return window', resolution: 'Inform customer of restocking fee or return window limit.' },
      ],
    },
  },
  {
    key: 'core-return-inspection',
    claimType: 'core_return',
    reasonCode: 'core-exchange',
    title: 'Core return housing & rebuildability checklist',
    isActive: true,
    steps: {
      prompt: 'Is the returned core housing free of structural cracks?',
      options: [
        { label: 'Housing intact and rebuildable', reasonCode: 'core-exchange' },
        { label: 'Cracked or stripped housing', resolution: 'Quarantine core for Grade C/D inspection before crediting.' },
      ],
    },
  },
  {
    key: 'general-intake-fallback',
    claimType: null,
    reasonCode: null,
    title: 'General claims intake checklist',
    isActive: true,
    steps: {
      prompt: 'Has proof of purchase or order reference been confirmed?',
      options: [
        { label: 'Order or serial verified', reasonCode: 'warranty-defect' },
        { label: 'Missing proof of purchase', resolution: 'Request invoice or serial registration photo from customer.' },
      ],
    },
  },
]

export const PRODUCT_SPECS: readonly ProductSeedSpec[] = [
  { sku: 'NDS-DRV-400', name: 'Nordic Variable Frequency Drive 4kW', vendorIndex: 0, unitCreditMinor: 42_500, warrantyMonths: 24, hasCoreCharge: true },
  { sku: 'NDS-SRV-220', name: 'Nordic Brushless Servo Actuator 220V', vendorIndex: 0, unitCreditMinor: 31_000, warrantyMonths: 24, hasCoreCharge: true },
  { sku: 'NDS-ENC-100', name: 'Nordic Optical Rotary Encoder', vendorIndex: 0, unitCreditMinor: 11_850, warrantyMonths: 24, hasCoreCharge: false },
  { sku: 'APO-LID-900', name: 'Apex Solid-State LiDAR Module', vendorIndex: 1, unitCreditMinor: 89_000, warrantyMonths: 36, hasCoreCharge: false },
  { sku: 'APO-CAM-550', name: 'Apex Machine Vision Camera 5MP', vendorIndex: 1, unitCreditMinor: 54_200, warrantyMonths: 36, hasCoreCharge: false },
  { sku: 'APO-LNS-035', name: 'Apex Telecentric Inspection Lens 35mm', vendorIndex: 1, unitCreditMinor: 27_400, warrantyMonths: 36, hasCoreCharge: false },
  { sku: 'VPC-PSU-750', name: 'Vanguard DIN-Rail Power Supply 750W', vendorIndex: 2, unitCreditMinor: 19_900, warrantyMonths: 18, hasCoreCharge: false },
  { sku: 'VPC-INV-120', name: 'Vanguard Three-Phase Inverter Core', vendorIndex: 2, unitCreditMinor: 64_000, warrantyMonths: 18, hasCoreCharge: true },
  { sku: 'VPC-RLY-016', name: 'Vanguard Safety Relay Module 16A', vendorIndex: 2, unitCreditMinor: 8_450, warrantyMonths: 18, hasCoreCharge: false },
  { sku: 'MTC-HEX-300', name: 'Meridian Brazed Plate Heat Exchanger', vendorIndex: 3, unitCreditMinor: 46_800, warrantyMonths: 24, hasCoreCharge: true },
  { sku: 'MTC-PMP-180', name: 'Meridian Closed-Loop Coolant Pump', vendorIndex: 3, unitCreditMinor: 29_500, warrantyMonths: 24, hasCoreCharge: true },
  { sku: 'MTC-VLV-050', name: 'Meridian Proportional Flow Valve', vendorIndex: 3, unitCreditMinor: 16_250, warrantyMonths: 24, hasCoreCharge: false },
  { sku: 'CSF-TMP-010', name: 'Cobalt High-Temp Thermocouple Probe', vendorIndex: 4, unitCreditMinor: 6_500, warrantyMonths: 12, hasCoreCharge: false },
  { sku: 'CSF-PRS-025', name: 'Cobalt Differential Pressure Sensor', vendorIndex: 4, unitCreditMinor: 14_300, warrantyMonths: 12, hasCoreCharge: false },
  { sku: 'NDS-GBX-500', name: 'Nordic Planetary Gearbox Assembly', vendorIndex: 0, unitCreditMinor: 73_500, warrantyMonths: 24, hasCoreCharge: true },
  { sku: 'VPC-UPS-900', name: 'Vanguard Industrial Backup Battery Pack', vendorIndex: 2, unitCreditMinor: 38_900, warrantyMonths: 18, hasCoreCharge: true },
]

export const PERF_V1_PROFILE: WarrantyClaimsPerfProfile = {
  id: 'perf-v1',
  tiers: {
    XS: 400,
    S: 4_000,
    M: 25_000,
    L: 100_000,
  },
  registrationRatio: 0.4,
  minRegistrations: 3,
  catalogArrayCap: 500,
  currencies: [
    { code: 'USD', decimalPlaces: 2 },
    { code: 'EUR', decimalPlaces: 2 },
    { code: 'GBP', decimalPlaces: 2 },
  ],
  vendorPolicies: VENDOR_POLICY_SPECS,
  troubleshootingGuides: TROUBLESHOOTING_GUIDE_SPECS,
  products: PRODUCT_SPECS,
}

export const PERF_PROFILES: Record<WarrantyClaimsPerfProfileId, WarrantyClaimsPerfProfile> = {
  'perf-v1': PERF_V1_PROFILE,
}
