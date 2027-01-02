# Company registry lookup — "Fill company data" (GUS / VIES / KRS)

Extends: .ai/specs/2026-10-12-gus-regon-company-lookup.md
Extends: .ai/specs/2026-11-10-crm-company-tax-id.md
Extends: .ai/specs/2026-10-22-crm-company-identifiers.md
Supersedes: .ai/specs/2026-10-22-crm-company-enrichment.md — sections: Architecture (provider descriptor contract)

Status: proposed, design only. Drafted 2026-12-09; research and code check refreshed 2026-12-16; Sales host, validator location and test-module design re-checked against code on 2026-12-17; KRS added as a third provider on 2026-12-18 (D17), with the KRS API live-checked that day; lookup contract moved to `packages/company-lookup` on 2026-12-22 (D18). All code references re-verified against upstream `main` @ `5343279641` on 2026-12-22.

## 📝 TLDR

Today, operators creating or editing a CRM company can fetch data only from GUS REGON. That comes through an opt-in card that ignores the company's `taxId` field and covers Polish companies only.

This spec proposes (future behavior) one **"Fill company data"** action in the company form header, on the CRM company create and edit forms and in the Sales "New company" quick-create dialog (D13). The operator picks a registry (GUS REGON for a Polish NIP, VIES for an EU VAT number, KRS for a Polish court-register number), enters the number, reviews the returned name, tax ID and address field by field, and applies the chosen values to the form.

Registries plug in as provider packages behind one lookup contract owned by a new package, `@open-mercato/company-lookup` (D18), so the feature adds no new production file to `packages/core/src/modules/` and can be contributed by non-core-team authors. The GUS card on the CRM company form is replaced by the dialog. US companies (search by name, per-state registries) are **out of scope for now**; the contract leaves room for them (see Future work).

## Overview

- **Audience:** CRM operators at B2B tenants that onboard Polish and EU counterparties.
- **Flow:** the operator opens the company form (CRM, or Sales → Create sales document → "New company"), clicks "Fill company data", picks GUS REGON, VIES or KRS, enters the NIP, VAT number or KRS number, reviews a per-field preview, applies, and saves as usual.
- **Value:** less manual typing, fewer typos in legal names and tax IDs, and an EU VAT validity check at entry time.
- **Scope:** VIES and KRS ship as new key-less provider packages. GUS REGON (already implemented) moves behind the same contract.
- **Market reference:** wFirma and inFakt offer an explicit "Pobierz z GUS" ("Fetch from GUS") button by NIP. Odoo `partner_autocomplete` falls back to VIES. Pipedrive enrichment fills empty fields only.
  - Adopted: explicit button, empty-fields-first, fail-open.
  - Rejected: auto-lookup on keystroke, silent overwrite.

## 📝 Decisions

| # | Question | Decision | Source |
|---|---|---|---|
| Q1 | One spec or two | One spec. US lookup by name is deferred, not split out. | Requester, 2026-12-16 ("no US for now") |
| Q2 | Architecture | A provider registry plus one dialog in the `crud-form:customers.company:header` slot, owned by the `company_lookup` module in its own package (D18). GUS becomes a provider. | Requirement: one "fill company data" action, then registry + number |
| Q3 | US data source | Deferred with US scope. Research is kept under Future work. | Requester, 2026-12-16 |
| Q4 | Applying data | Per-field preview with checkboxes. Empty form fields are pre-checked; overwriting a filled field needs an explicit tick. | Recommended default, accepted 2026-12-16 |
| Q5 | Address on the edit form | Edit form applies name and tax ID only. The address is offered on create only. | Recommended default, accepted 2026-12-16 |
| Q6 | More PL registries | GUS, VIES and KRS (D17). MF Biała lista and CEIDG stay out of scope. | Requirement names GUS / VIES; KRS added by the requester on 2026-12-18 |
| Q7 | Enrichment spec | This spec takes over its provider contract (partial supersede): the proposed `customersCompanyDataProviderRegistry` descriptor and its form-time role are replaced by the `company_lookup` registry. Server-side preview/apply on saved companies (`/companies/:id/lookup`, the `customers.companies.enrich` feature, preview receipts, identifier verification) stays deferred there. When enrichment is built, its provider consumption lives in `company_lookup` (or another package that requires it), or core reaches the registry only through optional coupling, because `company_lookup` already requires customers. | Recommended default, accepted 2026-12-16 |
| Q8 | VIES caching | On demand only, no cache. Nothing is stored beyond the values the operator applies and saves to their own record. | VIES disclaimer; recommended default, accepted 2026-12-16 |
| D9 | Tax-ID value the dialog writes | The registry's canonical form, uppercase, without spaces or punctuation: GUS and KRS give the bare NIP (`5261040828`); VIES gives the full EU VAT ID with its prefix (`PL5261040828`, `DE811569869`). Where it is written is D19. `taxId` itself is a free-text bridge to the company's primary tax identifier (identifiers spec), and values typed by hand keep their format. The preview compares punctuation-insensitive normalized values, and treats a missing prefix as `PL` **only when the bare side is a valid NIP**: `PL 526-104-08-28`, `5261040828` and `PL5261040828` count as "no change", but `DE5261040828` vs `5261040828` and `CZ25596641` vs `SK25596641` are changes. "No change" applies to rows that target `taxId` and to an identical existing `identifiers` draft; on the CRM create page an `eu_vat` draft row follows D19 (1) instead, which takes precedence. | Reviews 2026-12-16 |
| D10 | Release | Phases 1 and 2 ship in the same release, so GUS tenants never see both the card and the dialog. Phase 1 steps may merge to `main` one by one, but no release is cut between the phases. If one is cut anyway, a tenant that enables VIES while using the GUS card sees both (card for GUS, dialog for VIES). Both work, and this window is accepted. | Reviews 2026-12-16 |
| D11 | VIES enabled by default? | **No.** The integration is disabled until an admin turns it on in Settings → Integrations (one click, no key). Installing a package changes no form by itself, and no tax ID leaves the deployment without an admin decision. This matches the GUS opt-in rule. | Review 2026-12-16; `gus-regon-company-lookup.md:51` |
| D12 | ACL | No new feature. The routes require the existing `customers.companies.manage`, plus each provider's own `requiredFeatures` (GUS: `gus_regon.lookup`). Existing tenants need no role migration. | Review 2026-12-16 |
| D13 | Sales quick-create | **In scope.** The "New company" dialog on Sales → Create sales document (`/backend/sales/documents/create`, `SalesDocumentForm.tsx:360, 415-445`) mounts the same CrudForm on `crud-form:customers.company`, so the button appears there too, in create mode with the address row. Salespeople creating a company mid-quote are a core audience. The dialog opens nested in the Sales dialog. Sales needs one change: `handleCompanyCreate` (`SalesDocumentForm.tsx:292-320`) today posts only the company payload and drops `values.addresses`, so it gains address persistence: after the company is created it posts each draft to `customers/addresses` with the customers `buildAddressBody` (made exported), and a failed address shows a flash error while the company is still selected (non-blocking side effect, `packages/ui/AGENTS.md` → Flash Messages). It does not adopt `useCustomerAddressDraftSubmission`, whose throw-and-recover contract needs custom-field wiring and a recovery UI the Sales dialog lacks. | Requester, 2026-12-17; reviews 2026-12-17 |
| D14 | Where tax-ID validators live | `packages/company-lookup/src/modules/company_lookup/lib/taxId/`: not `shared` (`packages/shared/AGENTS.md` forbids domain-specific helpers without an Ask-First decision) and not customers (D18). Consumers are the lookup dialog and routes, `company-lookup-vies` and `company-lookup-krs` (both hard `requires: ['company_lookup']`) and `company_lookup_probe`. `gus_regon` keeps its own `lib/nip.ts` (copied into `company_lookup`, not re-exported), because a runtime import from an optional peer would fail the module-coupling gate (R1/R2, `packages/cli/src/lib/module-coupling/analyze.ts:470-477`, CI `ci.yml:1243`). A guarded runtime import would pass R2 in a single file, but `lib/nip.ts` is also used by GUS client and shared files, which would each need a guard. The checksum is ten lines and is covered by tests on both sides. | Reviews 2026-12-17 |
| D15 | Integration test doubles | A test-only `@app` module `company_lookup_probe` registers the fake providers, enabled in `modules.ts` only under `OM_INTEGRATION_TEST`, the existing pattern of `ratelimit_probe` (`apps/mercato/src/modules.ts:245-247`). No fake ships in `company_lookup` or `customers`, and no new env flag. The probe declares `optionalRequires: ['company_lookup']`, not `requires`, because the create-app template mirrors the probe and enables it under `OM_INTEGRATION_TEST` while `company_lookup` stays a commented entry there; a hard `requires` would make `yarn generate` exit 1 in standalone integration builds (`packages/cli/src/lib/generators/module-registry.ts:1879-1904`, `npm-snapshot-preview.yml:361, 476`). | Reviews 2026-12-17, 2026-12-22 |
| D16 | CrudForm injection context gains `readOnly` and `editableFieldIds` | Additive fields: `readOnly` (= `formReadOnly`) and `editableFieldIds: readonly string[]`, the ids of fields that are rendered and editable after hidden groups (prop `CrudForm.tsx:520, 925`; filtering `:2350-2354, 2737-2740`) and field-level record access (`CrudForm.tsx:983-992`, `access/crudFormAccess.ts:14-31`: `hidden`, `read_only`, `masked`) are applied. The widget needs no knowledge of host group ids. Existing widgets ignore both. `packages/ui/AGENTS.md` puts CrudForm contract changes under Ask First, so the PR carrying step 6 requests explicit UI-owner approval and links this row. | Review 2026-12-17 |
| D17 | KRS provider | **In scope** as a third provider package `@open-mercato/company-lookup-krs`, mirroring VIES: key-less (official `api-krs.ms.gov.pl` API), disabled by default (as D11), no `requiredFeatures`, no health check (optional in `IntegrationDefinition`, `shared/src/modules/integrations/types.ts:205`; the health probe skips integrations without one, `integrations/workers/health-probe.ts:73-74`), so it makes no background calls. Input is the KRS number only (`identifierType: 'pl_krs'`); the API has no NIP or name search, and a NIP → GUS → KRS chain is Future work. It fills the same form fields as GUS (name, bare NIP per D9, registered address on create); the KRS number itself goes only into the result's `identifiers` array and `summaryIdentifier` (display only, never written to the form's `identifiers` drafts, D19), because the company form has no KRS field. Financial statements (RDF) are out of scope: there is no official API for them. | Requester, 2026-12-18 |
| D18 | Where the lookup contract lives | **A new package `packages/company-lookup` (`@open-mercato/company-lookup`, module `company_lookup`, singular like `cart` and `gus_regon` because it names a capability, not a record set; the id becomes the route prefix, so it is fixed here)**, modeled on `packages/cart`, not inside `customers`. This is a non-core-team contribution, and the required `Enterprise Contribution Guard` check (#12777, merged 2026-12-17) fails any PR by a non-core-team author that adds a non-test file under `packages/core/src/modules/`; changes to existing core files and new tests, migrations and `i18n/*.json` stay allowed (`scripts/ci/enterprise-contribution-guard.ts:171, 182`: `isCoreModuleSupportingFile`, `isNewCoreModuleFile`). The module declares `requires: ['customers']` and injects into customers' existing form spot. Core keeps only modifications: the `buildAddressBody` export and the Sales address fix (D13), plus their tests. | Contribution guard, 2026-12-17; re-check 2026-12-22 |
| D19 | Tax identifier vs `taxId` (company identifiers model) | `taxId` is a mirror of the primary tax identifier, and a `taxId` write always becomes a `generic_tax` primary with no country (`customers/lib/companyIdentifierValues.ts:17-31`); on update it replaces an existing primary in place, structured or not (`customers/commands/companyIdentifierMirror.ts:55-105`). So: **(1) CRM create page** (it has the `identifiers` drafts field, `CreateCompanyForm.tsx:53-64`): a VIES result is offered as one structured draft `{ category: 'tax', type: 'eu_vat', country, value }` in `identifiers`, with `country` the ISO code (`EL` → `GR`) and `value` the prefixed VAT ID, as the identifiers model stores it (`PL00123` in the identifier tests). On save a legacy `taxId` takes priority and becomes the `generic_tax` primary; only when `taxId` is empty does the first tax draft become primary and fill the mirror (`customers/lib/companyIdentifierValues.ts:82-94`, `customers/api/companies/route.ts:638`, identifiers spec "Primary VAT ID and lifecycle"). Therefore the row's Apply **clears the form's `taxId` and adds the draft**, and the preview labels it "Replaces the VAT ID typed in the form" whenever `taxId` is filled (including the same number in another format, which turns a typed `5261040828` into a structured `eu_vat`). It is pre-checked only when `taxId` is empty; it is not selectable when `identifiers` already holds another tax-category draft (that one would stay primary), and is "no change" when an identical draft exists. `XI` results, which the built-in `eu_vat` descriptor does not cover, and GUS / KRS NIPs go to `taxId`: the identifiers model would accept unregistered `pl_*` type tokens with generic validation (`lib/companyIdentifierTypes.ts:79-89`), but the dialog writes no type before a versioned descriptor exists. REGON and KRS numbers are therefore shown, not stored. Create-page rows that target `taxId` (NIPs, `XI`, or any tax row when `identifiers` is not editable) follow the Sales rule: unchecked when `taxId` is filled, overwrite on tick; when `identifiers` already holds a tax draft, such a row is unchecked and labelled "Becomes the primary VAT ID", because a legacy `taxId` wins primary over that draft (`companyIdentifierValues.ts:88-90`). **(2) CRM edit form** (no `identifiers` field; PUT rejects it, `customers/api/companies/route.ts:481`): the result goes to `taxId`, offered **only when the form's `taxId` is empty**, so the dialog never replaces an existing, possibly structured or verified, primary with `generic_tax`; a differing filled value shows the different-tax-ID callout instead. Known edge: an empty `taxId` can coexist with a structured secondary of the same value (removing a primary does not promote a secondary); writing `taxId` then adds a `generic_tax` primary next to it, which the per-type duplicate check allows (`commands/companyIdentifierRecords.ts:109-121`). **(3) Sales "New company"** (a create form without an `identifiers` field, so no primary exists yet): the result goes to `taxId`; a filled `taxId` makes the row unchecked, with the callout, and ticking it overwrites the typed value. `pl_nip` / `pl_regon` / `pl_krs` descriptors and VIES verification metadata are Future work. | Code re-check against `main`, 2026-12-22 |

## 📝 Problem Statement

Polish and EU B2B operators identify counterparties by NIP or VAT number and type company data by hand. Current code (upstream `main` @ `5343279641`) has these gaps:

- **GUS only, as a per-registry card.**
  - `packages/gus-regon` injects an opt-in card into `crud-form:customers.company` (`gus_regon/widgets/injection-table.ts:19`).
  - On create it fills `legalName` and `displayName`, and adds one address draft only when `addresses` is empty. On edit it fills names only (`gus_regon/lib/mapping.ts:74-100`).
  - A second registry would mean a second card.
- **`taxId` ignored.** The card neither reads the NIP from the form's `taxId` nor writes it back. `nipField` exists (`lib/widget-config.ts:45`) but the built-in widget does not set it (`widgets/injection/company-lookup/widget.ts:11-21`).
- **No KRS lookup.** Operators who know a company's KRS number (contracts, invoices of Polish companies) cannot fetch its data; there is no KRS code in the repo.
- **No EU lookup.** There is no VIES code in the repo. VAT-number validity has no owner; the tax roadmap proposes `customers` (`2026-10-03-tax-providers-roadmap.md:308`), but this spec places the validators in the `company_lookup` package instead (D14, D18).
- **No shared tax-ID validation.** The NIP checksum lives only in `gus_regon/lib/nip.ts`, and there is no EU VAT format check anywhere.

## 📝 Prior spec drift

- `2026-10-12-gus-regon-company-lookup.md`:
  - Implementation Status: Playwright against core and manual QA are still "Pending" (`:234-235`).
  - The built-in card ignores `CustomerCompanyProfile.taxId`, which arrived later (2026-11-10).
  - The review log says `integration.ts` 0.1.0; the code has `version: '1.0.0'` (`gus_regon/integration.ts:20`). Cosmetic.
  - It targets BIR1.1 `DaneSzukajPodmioty`. GUS has offered BIR1.2 since 12/2024: search is unchanged, and the full reports are renamed `BIR12*` with PKD 2025. This has no impact here; track the BIR1.1 endpoint for retirement.
- `2026-10-22-crm-company-identifiers.md` (implemented, open-mercato #12656, 2026-12-17) adds `customers/lib/companyIdentifierTypes.ts` (`registerCompanyIdentifierType`; built-in `eu_vat`, `us_ein`, `gb_vat`, `gb_crn`, `de_hrb`, plus the reserved `generic_tax`) and makes the profile's `tax_id` (`CustomerCompanyProfile`, `customers/data/entities.ts:362`) a read-mirror of the primary tax identifier (`2026-10-22-crm-company-identifiers.md:36, 89`). The company forms still expose `taxId`. A `taxId` write is stored as the primary identifier with type `generic_tax` and no country (`customers/lib/companyIdentifierValues.ts:17-31`; on update `customers/commands/companyIdentifierMirror.ts:96-100`). The create page also has an `identifiers` drafts field (`companies/create/CreateCompanyForm.tsx:53-64, 118-119`), which the edit form and the Sales dialog do not have, and `PUT /api/customers/companies` rejects `identifiers` (`customers/api/companies/route.ts:481`). No `pl_nip` / `pl_regon` / `pl_krs` descriptor exists; the identifiers spec leaves them to optional packages (`:36`).
- `2026-10-22-crm-company-enrichment.md` is design only and unimplemented. Its provider descriptor `{ id, labelKey, supportedIdentifierTypes, lookup }` is replaced by the contract below. Its preview receipt entity, apply flow on saved companies and verification metadata remain its own, deferred scope.

## 📝 Proposed Solution

1. **The `company_lookup` module (new package `packages/company-lookup`, D18) owns the lookup contract**: a provider registry, two API routes, and a dialog. Provider packages contribute providers from their `di.ts`, the way carrier packages register into `shipping_carriers` (`carrier_inpost/di.ts`, `shipping_carriers/lib/adapter-registry.ts`). `company_lookup` never imports a provider, and customers gains no new production file.
2. **Entry point.** An injection widget from `company_lookup` renders the **"Fill company data"** button in `crud-form:customers.company:header` (`packages/ui/src/backend/CrudForm.tsx:1126-1131, 1972-1992`).
   - It appears on every host of that spot: the CRM create page (in the `FormHeader` actions), the embedded CRM edit form, and the Sales "New company" dialog (D13). The last two show it as an embedded header row.
   - Create vs edit comes from the injection context's `operation` (`CrudForm.tsx:1147`, `'create' | 'update'`).
   - It receives `values` and the injection context (`setFormValue`, `operation`, `readOnly`, `editableFieldIds`), so the CRM company pages need no changes. The Sales form needs one fix: it must persist the address drafts on save (D13).
   - It is hidden when no provider is available to the user, when the form is read-only, or when `editableFieldIds` contains none of `displayName`, `legalName`, `taxId` (and, on create, `addresses` and `identifiers`), so the dialog never opens to an empty preview.
   - Hiding on read-only and offering only editable fields need one additive CrudForm change (D16): `readOnly` and `editableFieldIds` are added to the injection context (`CrudForm.tsx:1203-1215`), which today carries `pending` and `operation` but neither. Its value is `formReadOnly` (`CrudForm.tsx:991, 1001`: the `readOnly` prop **or** record access denying edit), so the button also hides when a user with `manage` opens a record they may not edit.
3. **GUS becomes a provider.**
   - Its route, card factory, credentials and the "Show on CRM company forms" switch keep working. The switch now means "offer GUS in the Fill company data dialog".
   - The built-in GUS card is removed from the CRM company form, so the dialog replaces it there. `createGusLookupWidget` stays for other host forms.
4. **New package `@open-mercato/company-lookup-vies`.** It checks EU VAT numbers over the VIES REST API and needs no key.
4a. **New package `@open-mercato/company-lookup-krs`** (D17). It reads the current extract (`OdpisAktualny`) from the official KRS API by KRS number and needs no key.
5. **Tax-ID validators in `company_lookup/lib/taxId`** (D14, copied from GUS, which keeps its own): NIP checksum plus EU VAT format per country. The dialog (instant feedback), VIES (before any upstream call) and KRS (NIP-shaped-input hint) use them; GUS keeps its own `lib/nip.ts`.

**Alternatives considered:**
- **One card per registry (rejected).** Each registry adds UI and duplicates the mapping logic, and it conflicts with the single "Fill company data" action the requirement asks for.
- **Lookup on every NIP keystroke (rejected).** It makes extra upstream calls, risks VIES IP blocks and produces surprising overwrites. Same rejection as the GUS spec.
- **Building the full enrichment spec first (rejected for now).** A server-side preview receipt entity plus an identifiers model is much larger than needed for form-time fill. Nothing here blocks it later.

## 📝 Delta

### Capability: crm-company-registry-lookup

#### ADDED Requirement: Fill company data action
The system SHALL show a "Fill company data" action on the CRM company create and edit forms and in the Sales "New company" dialog when at least one lookup provider is available to the current user, and SHALL hide it otherwise or when the form is read-only.

##### Scenario: Provider available
- WHEN a user with `customers.companies.manage` opens the company create form and an admin has enabled VIES
- THEN the form header shows "Fill company data"

##### Scenario: No provider
- WHEN no lookup provider is enabled for the organization
- THEN no "Fill company data" action is rendered

##### Scenario: Sales quick-create
- WHEN a salesperson opens Sales → Create sales document → "New company" and VIES is enabled
- THEN the company dialog shows "Fill company data", and applying a result fills the company dialog (including an address draft) without closing it
- WHEN the salesperson then saves the company
- THEN the company and its address are both created, and the company is selected as the document's customer
- WHEN the salesperson lacks `customers.activities.manage` (required by `POST /api/customers/addresses`, `api/addresses/route.ts:39`)
- THEN the address row is not offered in the preview, and the company is created without an address

##### Scenario: Keys stay inside the lookup dialog
- WHEN the operator presses `Cmd/Ctrl+Enter` or `Escape` in the "Fill company data" dialog
- THEN only the lookup dialog searches or closes; the surrounding company form is not submitted and the Sales dialog stays open

#### ADDED Requirement: Registry and number entry
The system SHALL let the operator choose one available registry and enter its identifier. It SHALL pre-fill the identifier from the form's `taxId`, and SHALL reject an identifier that fails the registry's format or checksum before any upstream call.

##### Scenario: Pre-fill from tax ID
- WHEN the form's `taxId` is `PL 526-104-08-28` (a `PL` prefix with a valid NIP checksum, so detected as `pl_nip`) and the operator opens the dialog
- THEN the registry defaults to GUS REGON and the number field shows `5261040828`; if GUS is unavailable, it defaults to VIES with `PL5261040828`

##### Scenario: Bad checksum
- WHEN the operator submits NIP `1234567890` to GUS REGON
- THEN the dialog shows "Invalid NIP" and no request reaches GUS

#### ADDED Requirement: Field preview and apply
The system SHALL show each returned value next to the current form value. It SHALL pre-select only fields that are empty in the form, SHALL write only the selected values into the form state on Apply, and SHALL persist nothing until the operator saves the form.

##### Scenario: Empty fields pre-selected
- WHEN the lookup returns a legal name and the form's `legalName` is empty while `displayName` is "ACME"
- THEN `legalName` is pre-selected, `displayName` is shown unselected, and Apply changes only `legalName`

##### Scenario: Address on create only
- WHEN the lookup succeeds on a create form (CRM create page or Sales "New company")
- THEN the preview offers the registered address as a new address draft (primary when no address exists)
- WHEN the lookup succeeds on the CRM edit form
- THEN no address is offered

#### ADDED Requirement: VIES lookup
The system SHALL check an EU VAT number in VIES and return its validity, plus name and address when the member state discloses them.

##### Scenario: Valid with data
- WHEN the operator looks up `PL5261040828` in VIES on the CRM create page
- THEN the preview shows the company name, the address split into lines, and a tax identifier `eu_vat` / `PL` / `PL5261040828` that Apply adds to the identifiers drafts (D19)
- WHEN the same lookup runs on the CRM edit form or in Sales with an empty `taxId`
- THEN the preview offers `taxId` `PL5261040828` (D9, D19)

##### Scenario: Same number already present in another format
- WHEN the form's `taxId` is `5261040828` (filled earlier from GUS) and VIES returns `PL5261040828` on the CRM edit form or in Sales
- THEN the `taxId` row shows "no change" and is not selectable
- WHEN the same happens on the CRM create page
- THEN the row is offered as an `eu_vat` draft labelled "Replaces the VAT ID typed in the form", unchecked (D19)

##### Scenario: Other EU country
- WHEN the operator looks up `CZ25596641` in VIES and the number is valid with data
- THEN the preview offers the tax identifier `CZ25596641` (an `identifiers` draft on the CRM create page, `taxId` elsewhere, D19)

##### Scenario: Valid without data
- WHEN VIES returns `valid: true` with name `---` (e.g. DE, ES)
- THEN the dialog says the number is valid, explains that the member state does not disclose name and address, and offers only the tax identifier (D19)

##### Scenario: Not registered
- WHEN VIES returns `valid: false`
- THEN the provider returns `not_found`, and the dialog shows "No active company found for this number" and offers nothing

#### ADDED Requirement: KRS lookup
The system SHALL read the current KRS extract by KRS number, searching the entrepreneurs register first and the associations register second, and SHALL return the entity's name, registered address, and NIP and REGON when the extract has them (an association may have no REGON).

##### Scenario: Entrepreneur
- WHEN an admin has enabled KRS and the operator looks up `19193` in KRS
- THEN the number is normalized to `0000019193`, and the preview shows the legal name, `taxId` `5250000251` (bare NIP, D9) and the registered address, with KRS `0000019193` next to the name

##### Scenario: Association or foundation
- WHEN the number is not in the entrepreneurs register but is in the associations register (e.g. `0000030897`)
- THEN the same preview is shown from the associations register
- WHEN an entity is in both registers (e.g. `0000116212`)
- THEN the entrepreneurs-register extract is used

##### Scenario: NIP typed into KRS
- WHEN the operator enters `5261040828` with KRS selected
- THEN the dialog shows "This looks like a NIP — use GUS REGON or VIES" and no request reaches KRS

##### Scenario: Unknown number
- WHEN neither register has the number
- THEN the dialog shows "No active company found for this number"

#### ADDED Requirement: Fail-open lookup
The system SHALL never block manual entry. Every failure SHALL leave the form unchanged and show a message that tells the cases apart:
- upstream timeouts and outages → "Registry temporarily unavailable";
- registry throttling (`rate_limited`) → "Registry busy";
- our own lookup limit (HTTP 429) → "Too many lookups".

##### Scenario: Member state unavailable
- WHEN VIES answers with `MS_UNAVAILABLE` or does not answer within the deadline
- THEN the dialog shows "Registry temporarily unavailable — try again later" and the form keeps its values

##### Scenario: Registry throttling
- WHEN VIES answers with `MS_MAX_CONCURRENT_REQ`
- THEN the dialog shows "Registry busy — try again shortly", with Retry

##### Scenario: Our lookup limit
- WHEN a user exceeds the per-user lookup limit (default 10 per minute)
- THEN the route answers 429 and the dialog shows "Too many lookups, try again in a minute"

#### MODIFIED Requirement: GUS REGON card on the CRM company form
The system SHALL offer GUS REGON as a registry in the "Fill company data" dialog when GUS is usable for the organization and "Show on CRM company forms" is on, and SHALL no longer render the separate GUS card on the CRM company form. Other host forms registered through `createGusLookupWidget` keep the card. As a result of D13, GUS also becomes reachable from the Sales "New company" dialog, where today's card never rendered (`gus_regon/lib/visibility.ts:5-18`).

##### Scenario: GUS in the dialog
- WHEN GUS is enabled with an API key and "Show on CRM company forms" is on
- THEN the dialog lists "GUS REGON (NIP)" and the company form shows no separate GUS card

Frozen by: `packages/gus-regon/src/modules/gus_regon/__tests__/injection-wiring.test.ts`. Today it asserts the card mapping to `crud-form:customers.company`; step 11 rewrites it to assert the mapping is absent, which freezes the new behavior.

## 📝 Architecture

```mermaid
flowchart LR
  subgraph cl["@open-mercato/company-lookup (new)"]
    W["header widget: Fill company data"] --> D["CompanyLookupDialog"]
    D -->|GET providers / POST lookup| R["/api/company_lookup/*"]
    R --> REG["provider registry"]
  end
  W -. injected into .-> CF["core: customers company form (unchanged)"]
  subgraph gus["@open-mercato/gus-regon (existing)"]
    GP["gus provider (new)"] --> GL["lookupCompanyByNip (existing)"]
  end
  subgraph vies["@open-mercato/company-lookup-vies (new)"]
    VP["vies provider"] --> VC["VIES REST client"]
  end
  subgraph krs["@open-mercato/company-lookup-krs (new)"]
    KP["krs provider"] --> KC["KRS API client"]
  end
  GP -. registered from di.ts .-> REG
  VP -. registered from di.ts .-> REG
  KP -. registered from di.ts .-> REG
  GL --> GUSAPI[(GUS BIR1)]
  VC --> VIESAPI[(VIES REST)]
  KC --> KRSAPI[(api-krs.ms.gov.pl)]
```

`company_lookup` depends only on its own registry and on customers (`requires: ['customers']`, for the form spot and the `customers.companies.manage` feature). Provider packages depend on `@open-mercato/company-lookup`, and removing a provider removes its registry entry.

**Lookup module (new package `packages/company-lookup`, module `company_lookup`, D18)**
- Package layout and `exports` follow `packages/cart` (`./*.ts` / `./*.tsx` to `src` types and `dist` JS), so the import path is `@open-mercato/company-lookup/modules/company_lookup/lib/…`. `index.ts` declares `requires: ['customers']`. The module has no entities, no `acl.ts` (D12) and no `setup.ts`; `privacy.ts` has `dataClasses: []`; i18n under `company_lookup.*` in all five locales; its own `AGENTS.md`.
- `lib/types.ts` holds the provider contract and zod schemas.
- `lib/registry.ts` provides `registerCompanyLookupProvider` (returns an unregister function, like `registerShippingAdapter`, `adapter-registry.ts:17-21`) / `getCompanyLookupProvider` / `listCompanyLookupProviders` / `clearCompanyLookupProviders`. Providers carry an optional `order: number` (default 100); listing sorts by `order`, then `id`, so the order is deterministic and independent of module load order. GUS uses 10, VIES 20 and KRS 30. It is a `Symbol.for('@open-mercato/company-lookup/registry')` global map, the same shape as `shipping_carriers/lib/adapter-registry.ts`.
- `api/providers/route.ts` and `api/lookup/route.ts` are the two routes, served as `/api/company_lookup/providers` and `/api/company_lookup/lookup` (see API Contracts). The request schema lives in the module's `data/validators.ts`.
- `lib/applyToCompanyForm.ts` is a pure function `(result, values, ctx) → PreviewRow[]`, where `ctx` carries `mode` (create / update), `editableFieldIds`, `canCreateAddress` and the provider's `identifierType`. The tax target follows D19: the `eu_vat` draft path is taken when `identifierType` is `eu_vat`, `identifiers` is editable (only the CRM create page has it), and `normalizeEuVat(result.company.taxId)` yields an EU-27 country (`EL` → `GR`; `XI` goes to `taxId`). `detectIdentifier` is not used here, because it classifies `PL5261040828` as `pl_nip`; plus `applySelected(rows, values) → values`. It replaces `gus_regon/lib/mapping.ts` for the CRM form.
- Customers' `extension-points.ts` stays unchanged. The `companyForm` host's `source` lists files relative to the customers module root (`packages/shared/src/modules/widgets/extension-points.ts:62`), so the Sales mount (D13) cannot be listed there; this spec records it.
- `components/CompanyLookupDialog.tsx` is the dialog. `widgets/injection/company-lookup-action/` is the header widget, mapped in the module's own `widgets/injection-table.ts` to `crud-form:customers.company:header` (cross-module UI through widget injection, the pattern `gus_regon` uses today).
- Wiring like any workspace package (mirror `gus-regon`): active entry in `apps/mercato/src/modules.ts`, `apps/mercato/package.json`, a commented create-app template entry, `Dockerfile:184` and `:410`, `scripts/template-sync.ts:264` and `:390-398`, `package.json.template:157`, and, Ask First, a `.github/ci-scope.json` area.
- **ACL (D12):** no new feature.
  - The routes require `customers.companies.manage`, which anyone who can edit the form already holds.
  - Providers add their own gates through `requiredFeatures` (wildcard-aware). GUS keeps `gus_regon.lookup`, which `gus_regon/setup.ts` grants to superadmin, admin and employee.
  - Existing tenants keep exactly today's GUS access, and no role migration is needed.
- **UI contract (additive):** `readOnly: boolean` (= `formReadOnly`) and `editableFieldIds: readonly string[]` are added to the CrudForm injection context in `packages/ui/src/backend/CrudForm.tsx`, with a unit test covering the `readOnly` prop, record-access denial, a hidden group, and a field with `read_only` and one with `hidden` field access. Existing widgets ignore them.
- **Editable fields only:** the preview offers a row only when its target field (`displayName`, `legalName`, `taxId`, `identifiers`, `addresses`) is in `editableFieldIds`. When the tax identifier would go to `identifiers` (D19) but `identifiers` is not editable, it falls back to the `taxId` rule. Two cases follow. On the CRM create page in address-recovery mode (company already created, groups `details`, `profile`, `identifiers`, `notes`, `customFields` hidden, `companies/create/CreateCompanyForm.tsx:35, 79`), only the address row is offered, because values applied to hidden fields would never be saved. Under field-level record access (`companies-v2/[id]/page.tsx:147-153`, which also folds the profile's `taxId` access level into the record-access meta), a `read_only`, `hidden` or `masked` `taxId` or `legalName` is never offered.
- **Test providers (D15):** a test-only app module `apps/mercato/src/modules/company_lookup_probe` (mirrored to the create-app template like `ratelimit_probe`).
  - `modules.ts` enables it only when `OM_INTEGRATION_TEST` is set; the runner and CI already set that flag for build and run (`packages/cli/src/lib/testing/integration.ts:742-753, 3122, 4909`). Production builds never contain it.
  - The missing-feature 404 is covered by the step 3 route unit test with a fake provider that declares a feature the test user lacks. The probe declares no ACL feature, so no test-only label enters the production `auth.acl.features.*` catalog (`auth/__tests__/acl-feature-catalog.i18n.test.ts:91-113`).
  - Its `index.ts` declares `optionalRequires: ['company_lookup']` (D15) with the capability label `company_lookup_probe.optionalRequires.company_lookup` in its five locales. All runtime imports from `company_lookup` (registry, tax-ID validators) live in `di.ts`, which also defines the two fakes and registers them behind `!hasEnabledModulesRegistry() || isModuleEnabled('company_lookup')`, the same-file guard evidence R2 needs (as GUS); `lib/fixtures.ts` holds plain data and imports nothing from `company_lookup`. Where the module is absent, nothing registers and the runtime `/providers` skip guard skips the tests. `di.ts` registers the fakes through the public `registerCompanyLookupProvider`, so the tests also exercise the third-party provider path end to end. Fakes use `order: 900`, so they never become the default ahead of GUS or VIES, and `isAvailable: async () => true`, so TC-007 always sees both.
  - `test_fake_nip` declares `identifierType: 'pl_nip'` and uses the real NIP validator, so a bad checksum (`1234567890`) returns 400.
  - `test_fake_vat` declares `identifierType: 'eu_vat'` and uses the real EU VAT validator, so a bad format (`XX123`) returns 400.
  - Both answer from fixed fixtures keyed by identifier, listed in the module's `lib/fixtures.ts`. `5261040828` is a public registry NIP (GUS's own) used only by the fake; the repdigits are synthetic:

    | Fixture | `test_fake_nip` | `test_fake_vat` |
    |---|---|---|
    | valid with data | `5261040828` (GUS one record) and `1111111111` (multi-record: a main unit, a `unit: 'local'` unit and one with `closedAt`, each with a `summaryIdentifier`) | `PL5261040828` and `PL1111111111` |
    | valid, name and address `---` | – | `DE811569869` |
    | `not_found` | `2222222222` | `PL2222222222` |
    | `unavailable` | `3333333333` | `PL3333333333` |
    | `rate_limited` | `4444444444` | `PL4444444444` |
    | `not_configured` | `5555555555` | `PL5555555555` |

    All NIP fixtures pass the checksum. A repdigit `dddddddddd` has weighted sum 45·d, and 45·d mod 11 = d. `1234567890` fails it (remainder 10).
  - Integration tests use them so the live app makes no upstream calls.
  - VIES and GUS parsing are covered by unit tests with recorded fixtures.

**Provider contract**

```ts
type CompanyLookupProvider = {
  id: string
  labelKey: string
  countries: string[] | '*eu'
  query: { kind: 'identifier'; identifierType: string; placeholderKey: string }
  requiredFeatures?: string[]
  order?: number
  isAvailable(ctx: CompanyLookupContext): Promise<boolean>
  validate(identifier: string): { ok: true; normalized: string } | { ok: false; errorKey: string }
  lookup(input: { identifier: string }, ctx: CompanyLookupContext): Promise<CompanyLookupResponse>
}
type CompanyLookupContext = { container: AppContainer; tenantId: string; organizationId: string; userId: string; signal: AbortSignal }
type CompanyLookupResponse =
  | { ok: true; results: CompanyLookupResult[] }
  | { ok: false; reason: 'not_found' | 'invalid' | 'unavailable' | 'not_configured' | 'rate_limited' }
type CompanyLookupResult = {
  providerId: string
  fetchedAt: string
  validity?: { status: 'valid' | 'invalid'; source: string; reference?: string }
  company: { legalName?: string; displayName?: string; taxId?: string }
  identifiers: Array<{ type: string; value: string }>
  address?: { addressLine1?: string; addressLine2?: string; buildingNumber?: string; flatNumber?: string; postalCode?: string; city?: string; region?: string; country: string }
  disclosure?: 'full' | 'validity_only'
  unit?: 'main' | 'local'
  closedAt?: string
  summaryIdentifier?: { type: string; value: string; labelKey?: string }
}
```

- `query.kind` is a discriminated union. A future US provider adds `{ kind: 'name'; regions }` without breaking existing providers.
- All strings are length-bounded by the zod schema; the route validates the provider output before returning it, and the UI renders it as text. Over-long strings are truncated to the limit (zod `transform`), and results beyond 10 are dropped. Output that fails the schema in any other way (wrong type, missing required field) turns the whole response into `{ ok:false, reason:'unavailable' }`, with `reportError`.
- `unit`, `closedAt` (ISO date) and `summaryIdentifier` are optional and provider-neutral. They let the dialog build the result picker without knowing the provider: "Local unit" when `unit === 'local'`, "Closed {date}" and no pre-selection when `closedAt` is set, and `summaryIdentifier` (label from `labelKey`, else `type`) next to name and city.
- `requiredFeatures` lets GUS keep its `gus_regon.lookup` gate inside the dialog.
- `validate` is owned by the provider, so the registry and routes stay country-neutral.
  - The route calls it before `lookup` and passes `normalized` on.
  - VIES implements it with `company_lookup/lib/taxId`; GUS uses its own `lib/nip.ts` (D14).
  - `identifierType` is an open, bounded, namespaced token, consistent with the identifiers spec's type IDs. GUS declares `pl_nip`, VIES `eu_vat` and KRS `pl_krs`, and a third-party provider may declare its own.
  - Client-side, the dialog validates only identifier types that `company_lookup/lib/taxId` knows (`pl_nip`, `eu_vat`) for instant feedback. For any other type, `pl_krs` included, the server-side `validate` is the only and authoritative check: "Search" stays enabled for any non-empty value, and a 400 shows as the inline field error.
- **Extending the contract later:** the deferred enrichment flow needs `{ category, type, country }` input and verification semantics. It extends `lookup`'s input with optional fields and reuses `validity`, without breaking providers that ignore them.

**GUS provider (`packages/gus-regon`)**
- `lib/provider.ts` wraps `lookupCompanyByNip`.
  - `isAvailable` loads the organization's state and credentials through `integrationStateService` and `integrationCredentialsService`, as `api/lookup/route.ts:58-62` does. It then returns `companyFormsActive` from the pure `resolveGusStatus(enabled, credentials)` (`lib/status.ts`).
  - `lookupCompanyByNip` takes no `AbortSignal` (`lib/lookup.ts:9-29`). The `company_lookup` lookup route therefore enforces its deadline with `Promise.race` against a timer. GUS's own 8 s per-call deadlines still bound the upstream work.
  - The NIP fills `taxId` without a country prefix (Polish practice), the REGON goes into the result's `identifiers` array with type `pl_regon` (namespaced like `pl_nip`; display only, never written to the form's `identifiers` drafts, D19), and the GUS address maps to a structured address with `region` = voivodeship.
  - Records:
    - Ordering: the record `pickPrimaryCompany` selects (`parser.ts:125-130`) comes first, then the remaining candidates in raw GUS order (`lookup.ts:56`), with the primary removed from them (it is also in `candidates`).
    - Local units (type `LP` / `LF`) get `unit: 'local'`, others `unit: 'main'`.
    - Records with an `endDate` get `closedAt`.
    - Every record gets `summaryIdentifier: { type: 'pl_regon', value, labelKey: 'gus_regon.lookup.regon' }` (a new key, added in all five GUS locales in step 10).
    - Nothing is filtered out, because the operator may need a local unit's address.
- `index.ts` adds `optionalRequires: ['company_lookup']`, with the capability label `gus_regon.optionalRequires.company_lookup` in all five GUS locales (the coupling check reads `en.json`, `analyze.ts:314-326`; `yarn i18n:check-sync` requires the rest, as `sales.optionalRequires.customers` does). `packages/gus-regon/package.json` gains the internal workspace dependency `@open-mercato/company-lookup` (needed to resolve the guarded runtime import; not a third-party dependency).
- `lib/provider.ts` imports only **types** from `@open-mercato/company-lookup/modules/company_lookup/lib/types` (`import type`, ignored by the coupling analyzer, `analyze.ts:151-156`) and validates with its own `lib/nip.ts`.
- `di.ts` keeps its plain `register(container)` and health-check registration, and adds the provider registration behind `!hasEnabledModulesRegistry() || isModuleEnabled('company_lookup')` (precedent: `enterprise/security/di.ts:58`), so it still registers where the module registry is not yet populated. Re-registration on each container build is harmless, because the registry is keyed by `id`. The guard sits in the same file as the runtime import of `…/company_lookup/lib/registry`, which is the guard evidence R2 requires (`analyze.ts:275-312`).
- `widgets/injection-table.ts` drops the `crud-form:customers.company` entry. `createGusLookupWidget` stays as the factory for other host forms (its hosts default to always visible, `lib/widget-config.ts:52`). The built-in widget `gus_regon.injection.company-lookup` stays registered but unmapped only to keep its widget ID as a backward-compatible contract; it is deprecated with the same `earliest-removal` as the two helpers it imports, so all three can go together. `lib/visibility.ts` and the CRM mapping in `lib/mapping.ts` serve only that widget and get `@deprecated` JSDoc (`earliest-removal` per `BACKWARD_COMPATIBILITY.md`).
- `lib/nip.ts` stays in `gus_regon` unchanged (D14). Cross-package imports are always file-level, because core's wildcard `exports` patterns (`packages/core/package.json`) resolve files, not directory indexes.
- `index.ts` keeps `requires: ['integrations']` and adds no hard `requires` on customers (`packages/core/AGENTS.md` → Cross-Module Coupling). The change adds no entry to `.ai/module-coupling-baseline.json`.

**VIES provider (new package `packages/company-lookup-vies`, module `company_lookup_vies`)**
- `integration.ts` has no `credentials` and no `defaultState`, so it is disabled by default (D11). `lib/provider.ts` sets `isAvailable` = the integration's enabled state for the organization, read through the integrations state service. The admin enables it with one click in Settings → Integrations, and the integration page explains that VAT numbers are sent to the European Commission's VIES service.
  - Health check: `GET /rest-api/check-status`, reporting the per-member-state availability. The integrations module probes every enabled integration every 15 minutes per organization (`integrations/setup.ts:18-36`, `workers/health-probe.ts:69-95`), so the VIES health check memoizes the `check-status` result process-wide for 15 minutes. N organizations then cost one upstream call per interval per process, not N. The integration help text says health results may be up to 15 minutes old, which also covers a manual "Check now" (`integrations/api/[id]/health/route.ts:76-79`).
  - `privacy.ts` has `dataClasses: []` ("lookup adapter; owns no tables").
- `lib/client.ts` calls `POST https://ec.europa.eu/taxation_customs/vies/rest-api/check-vat-number` with `{ countryCode, vatNumber }`.
  - Uses `fetchWithTimeout` (8 s) + `readBoundedResponse` (64 KiB).
  - No requester VAT is sent, so no consultation number. A wrong tenant VAT would fail every lookup; this is deferred.
  - It parses `actionSucceed:false` + `errorWrappers[].error` from an HTTP 200 body as well as 4xx/5xx.
- `lib/mapping.ts` maps the VIES answer:
  - Errors: `INVALID_INPUT` → `invalid`. `MS_UNAVAILABLE` / `SERVICE_UNAVAILABLE` / `TIMEOUT` → `unavailable`. `*_MAX_CONCURRENT_REQ*` → `rate_limited`.
  - `taxId` is returned as the full prefixed VAT ID (D9).
  - `valid:false` → `not_found`.
  - Name or address `---` → `disclosure: 'validity_only'`.
  - The address text splits on `\n`: the first line becomes `addressLine1`. If the last line matches a postal-code + city pattern, it fills `postalCode` / `city`; otherwise it goes to `addressLine2`. Middle lines (3+ line addresses) are joined with `, ` into `addressLine2`, ahead of a non-matching last line. Country is the VAT prefix, with `EL` → `GR` and `XI` → `GB`.
- The country list (EU-27 + XI) comes from a constant in the package. `GET check-status` is used only for health, never per lookup.
- `index.ts` declares `requires: ['integrations', 'company_lookup']`: VIES has no use outside the lookup dialog, so a hard dependency is correct here; `package.json` depends on `@open-mercato/company-lookup`. The app enables the package in `apps/mercato/src/modules.ts`, and the create-app template gets a commented entry, mirroring `gus-regon`.

**KRS provider (new package `packages/company-lookup-krs`, module `company_lookup_krs`, D17)**
- `integration.ts` has no `credentials`, no `defaultState` and no `healthCheck`, so it is disabled by default and never calls the registry in the background. `lib/provider.ts` sets `isAvailable` = the integration's enabled state, read through the integrations state service, as VIES does. The integration page explains that KRS numbers are sent to the Ministry of Justice API.
  - `privacy.ts` has `dataClasses: []` ("lookup adapter; owns no tables").
  - `countries: ['PL']`, `order: 30`, no `requiredFeatures`.
- `validate` (in `lib/krs.ts`, package-local): first, if `validatePlNip` (`company_lookup/lib/taxId/nip.ts`) accepts the raw input (so `526-104-08-28` and `PL5261040828` are caught too), return the NIP hint below; otherwise strip spaces, then 1–10 digits, left-padded with zeros to 10, not all zeros, and the padded value must start with `0`. Valid KRS numbers are issued sequentially and are far below `1000000000`; a NIP never starts with `0` (its first three digits are a tax-office code). The NIP check uses `company_lookup/lib/taxId` (D14; allowed by the hard `requires: ['company_lookup']`) and returns `errorKey` `company_lookup_krs.errors.looksLikeNip` ("This looks like a NIP — use GUS REGON or VIES"); other failures get `company_lookup_krs.errors.invalid`.
- `lib/client.ts` calls `GET https://api-krs.ms.gov.pl/api/krs/OdpisAktualny/{krs}?rejestr=P&format=json` and, on 404, the same URL with `rejestr=S` (associations and foundations). Both use `fetchWithTimeout` (8 s each, honoring the route's `AbortSignal`) and `readBoundedResponse` (256 KiB; a large company's extract is about 50 KB).
  - Status mapping, live-checked 2026-12-18, per register: 200 → parse; **204 (empty body) → the entity was struck off the register** (`OdpisAktualny` returns no extract for it) → `not_found`, and the search stops there; 404 in P → try S, and 404 in S → `not_found`; 400 → `invalid`; 429 → `rate_limited`; other 5xx, a timeout or a non-JSON 200 → `unavailable`. The API also accepts unpadded numbers; padding is for display and comparison only.
- `lib/mapping.ts` reads only `odpis.naglowekA`, `odpis.dane.dzial1.danePodmiotu` and `odpis.dane.dzial1.siedzibaIAdres`. Personal data elsewhere is never read: shareholders in `dzial1` (`wspolnicySpzoo`, `jedynyAkcjonariusz`) and board members and proxies in `dzial2`. The body is never logged. The client maps timeouts and network errors to `unavailable` without passing the raw error to `reportError`: `FetchTimeoutError` carries the URL (`fetchWithTimeout.ts:4-6`), and the URL contains the KRS number.
  - `danePodmiotu.nazwa` → `legalName` and `displayName`, as returned (uppercase, as GUS returns it).
  - `danePodmiotu.identyfikatory.nip` → `taxId`, bare (D9, the same format GUS writes); a missing NIP leaves `taxId` unset.
  - `identifiers`: `pl_krs` (`naglowekA.numerKRS`) and `pl_regon` (`identyfikatory.regon`, cut to 9 digits when the 14-digit form ends in `00000`, so it matches GUS).
  - `summaryIdentifier: { type: 'pl_krs', value, labelKey: 'company_lookup_krs.summary.krs' }`, `unit: 'main'`.
  - `siedzibaIAdres.adres` → structured address: `ulica` → `addressLine1` (when there is no street, `miejscowosc` is used, as in Polish village addresses), `nrDomu` → `buildingNumber`, `nrLokalu` → `flatNumber`, `kodPocztowy` → `postalCode`, `miejscowosc` → `city`, `siedziba.wojewodztwo` → `region` (title-cased as GUS does, `gus_regon/lib/mapping.ts:60`; street and city stay as the register returns them, uppercase, as legal data), `country: 'PL'`. When `adres.kraj` is not `POLSKA` (branches of foreign entrepreneurs), the address is omitted, because there is no reliable country-name mapping; name and `taxId` are still offered.
- `index.ts` declares `requires: ['integrations', 'company_lookup']`, like VIES. The app enables it in `apps/mercato/src/modules.ts`, and the create-app template gets a commented entry.

**Tax-ID validators (`packages/company-lookup/src/modules/company_lookup/lib/taxId/`, D14)**
- `nip.ts`: `normalizeNip`, `isValidNip`, copied from `gus_regon/lib/nip.ts` (which stays, D14), plus `validatePlNip`, which rejects any letter prefix other than `PL` before the checksum (the copied `normalizeNip` strips every non-digit, `gus_regon/lib/nip.ts:11-13`). The dialog and `test_fake_nip` use `validatePlNip`, so they agree with the GUS provider's step 10 check.
  - Consumers: the lookup dialog, VIES for the PL checksum, KRS for the NIP-shaped-input hint, and `company_lookup_probe`. VIES and KRS declare `requires: ['company_lookup']`; `company_lookup_probe` declares `optionalRequires: ['company_lookup']` and imports the validators only in its guarded `di.ts` (D15).
  - It is a pure checksum with no provider knowledge. `company_lookup` can later register a `pl_nip` identifier descriptor that uses it (see Prior spec drift).
- `euVat.ts`: `normalizeEuVat(input) → { countryCode, vatNumber } | null` and `isPlausibleEuVat`, using the per-country formats published for VIES; PL also gets the NIP checksum.
- `detect.ts`: `detectIdentifier(taxId, addressCountry?)` returns `{ identifierType, value }` only (`pl_nip` or `eu_vat`); it knows no provider IDs. The dialog picks the provider whose `query.identifierType` matches.
  - Rule, after normalization:
    1. A non-PL EU prefix (EU-27 + XI) with a plausible format → `eu_vat`.
    2. A bare value when the primary address country is a non-PL EU country → `eu_vat` with that country's VAT prefix (`GR` → `EL`; `GB` never maps to `XI`, so a GB address yields `null`). This runs before the NIP check, because a bare 10-digit foreign number passes the NIP checksum about 1 time in 11.
    3. A `PL` prefix, or a bare value with no address country or `PL`, with 10 digits and a valid NIP checksum → `pl_nip`, with the bare number as `value`.
    4. Otherwise `null` (the dialog falls back to the first provider and an empty field).
  - The CRM edit form holds no `addresses` in its values, so on edit only rules 1, 3 and 4 apply.
- These are pure, client-safe functions.

**Cross-module rules respected:**
- No ORM relation, and no entity is added.
- `company_lookup` holds no provider code, and customers gains no new production file (D18). The tax-ID validators in `company_lookup/lib/taxId` are pure functions with no registry knowledge.
- Credentials stay in the integrations credential service (GUS). VIES and KRS need none.

## 📝 Data Model

No new entities, columns or migrations. The lookup is stateless. Results live in the dialog's memory until Apply, and only the values the operator applies and saves reach `customer_companies` and `customer_addresses` through the existing company and address commands (encryption, undo and audit unchanged). No VIES or KRS response is cached or stored (Decision Q8, D17). The data-model graph is skipped because the model is unchanged.

## 📝 API Contracts

All routes have `requireAuth` and `requireFeatures: ['customers.companies.manage']` (D12), export `openApi`, and resolve scope through `resolveActiveOrganizationId`; an unresolved scope returns 400.

**`GET /api/company_lookup/providers`**
- Lists the providers that are available to this user and organization: `isAvailable` is true and `requiredFeatures` are granted, checked with `rbacService.userHasAllFeatures(userId, features, { tenantId, organizationId })` (wildcard-aware, the server entrypoint `packages/core/AGENTS.md` requires; `canCreateAddress` uses the same call). Sorted by `order`, then `id`.
- Each `isAvailable` runs with its own 3 s timeout and try/catch. A provider that throws or times out is left out of the list and reported with `reportError`; the list itself never fails.
- Response `200`: `{ items: Array<{ id, label, countries, query: { kind: 'identifier', identifierType, placeholder } }>, canCreateAddress: boolean }`, with labels translated server-side. `canCreateAddress` is the wildcard-aware check of `customers.activities.manage`.
- An empty list hides the button. So does any non-200 answer, e.g. 403 for a user with only `customers.companies.view` on a read-only edit form.

**`POST /api/company_lookup/lookup`**
- Request (zod, `company_lookup/data/validators.ts`): `{ providerId: string (≤64), identifier: string (≤32) }`.
- Checks, in order:
  1. Unknown provider, or the user lacks its `requiredFeatures` → `404 { error }`. Features are checked before anything that reads configuration, and both cases return the same 404, so a user without `gus_regon.lookup` cannot learn whether GUS is configured.
  2. Identifier failing the provider's validator → `400 { error, fieldErrors: { identifier } }`. No upstream call and no credential read are made.
  3. Rate limit, before any credential read:
     - The service is resolved with `tryResolve`, because it is registered only conditionally (`bootstrap.ts:617-618`). When it is absent, the route skips rate limiting and logs one warning. VIES's own throttling still maps to `rate_limited`.
     - `checkRateLimit(rateLimiterService, config, key, message)` (`packages/shared/src/lib/ratelimit/helpers.ts:42`).
     - Limits are read through `readEndpointRateLimitConfig` (`packages/shared/src/lib/ratelimit/config.ts:56`), so each environment can set them:
       - `COMPANY_LOOKUP_USER`, default 10 per 60 s;
       - `COMPANY_LOOKUP_ORG`, default 120 per 3600 s;
       - env vars `RATE_LIMIT_COMPANY_LOOKUP_{USER,ORG}_{POINTS,DURATION}`, documented in `.env.example` and mirrored to the create-app template.
     - The user tier runs first: key `company-lookup:user:{userId}`.
     - The organization tier runs second: key `company-lookup:org:{organizationId}`.
     - The user check runs first so that a user-tier rejection never spends org quota. `consume()` spends a token whenever it runs (`helpers.ts:49`), so one user retrying past their limit cannot exhaust the organization's quota.
     - Exceeding either returns `429` with the standard rate-limit body. The dialog shows "Too many lookups, try again in a minute".
     - This is distinct from the `{ ok:false, reason:'rate_limited' }` result, which means the *registry* throttled us (VIES `*_MAX_CONCURRENT_REQ`) and is shown as "Registry busy — try again shortly".
     - Both configs pass a `keyPrefix` default (`company-lookup-user`, `company-lookup-org`), which `readEndpointRateLimitConfig` requires.
  4. Provider not available (`isAvailable` false, e.g. disabled after the dialog listed it) → `404 { error }`, the same body as check 1. The dialog treats any 404 from this route as "This registry is no longer available" and refetches `/providers`. If `isAvailable` throws or exceeds the same 3 s timeout as in `/providers`, the route answers `200 { ok:false, reason:'unavailable' }` after `reportError`.
- Mutation guards: this POST persists nothing and has no `resourceKind`, so it is a read-only action and does not call `runRouteMutationGuards` (the `packages/core/AGENTS.md` rule targets writes). The route says so in a short header note for reviewers.
- Logging: the identifier and upstream response bodies never go into logs or `reportError` context. Only `providerId`, `reason` and the upstream error code are recorded (`packages/shared/AGENTS.md`: no PII or payload bodies). A route unit test asserts it.
- For requests that pass checks 1–4, the `200` response is always the fail-open union: `{ ok: true, results: CompanyLookupResult[] }` or `{ ok: false, reason }`. A provider exception becomes `{ ok:false, reason:'unavailable' }` after `reportError` + `createLogger('company_lookup')`.
- The route enforces a 20 s overall deadline with `Promise.race` and passes an `AbortSignal` to providers that honor it (VIES, KRS). It caps results at 10.
- `POST` is used because the identifier is a tax number; it should not appear in access logs or the URL.
- It is a read: no record changes. The dialog therefore calls it with `apiCall` directly, not through `useGuardedMutation`, which root `AGENTS.md` and `packages/core/src/modules/customers/AGENTS.md` (Always / Never on `useGuardedMutation`) require for writes; this POST changes no record. The form's own save still goes through CrudForm.

The existing `GET /api/gus_regon/lookup` and `GET /api/gus_regon/status` are unchanged.

## 📝 UI/UX

- **Button:** "Fill company data" (secondary, lucide icon `building-2`) in the form header. While providers load it renders nothing, so the layout does not shift.
- **Event isolation (required on every host):**
  - Defensive hardening, not a fix for a current leak. The header slot renders outside the host `<form>` (`embeddedHeaderActions` before the form, `CrudForm.tsx:4797, 4893`, or in `FormHeader`), and CrudForm has no form-level `Cmd/Ctrl+Enter` listener; only per-field controls call `onSubmitRequest` (`:4299, 4945, 5935-5975`). Sales already stops `submit` propagation (`SalesDocumentForm.tsx:425-431`).
  - React synthetic events still bubble through the React tree out of the portal, so a future host-level key handler could react to keys typed in the lookup dialog.
  - The dialog content therefore stops propagation of `keydown` (`Cmd/Ctrl+Enter`, `Escape`) and `submit`.
  - It uses no `<form>` element that could submit the host.
  - In Sales, `Escape` closes only the lookup dialog, and focus returns to the "Fill company data" button inside the Sales dialog (nested Radix dialogs).
  - Component tests cover all three hosts.
- **Dialog** (`Dialog` primitive; `Cmd/Ctrl+Enter` searches or applies, `Escape` cancels; focus starts in the number field):
  1. **Registry** select, showing only available providers. The default comes from `detectIdentifier(values.taxId, primary address country)`:
     - `pl_nip` → the first provider declaring `pl_nip` (GUS), else one declaring `eu_vat` (VIES, with the number given the `PL` prefix), else the first provider;
     - `eu_vat` → a provider declaring `eu_vat`, else the first provider;
     - otherwise the first provider.
  2. **Number**: switching the registry re-derives the number from the form's `taxId` for the new provider's `identifierType` (e.g. GUS → VIES adds the `PL` prefix; KRS gets an empty field, because a tax ID never yields a KRS number), unless the operator has edited the field, in which case it is kept. A text field with the provider placeholder ("NIP, e.g. 5261040828" / "EU VAT number with country prefix, e.g. DE811569869" / "KRS number, e.g. 0000019193"), validated inline. "Search" stays disabled while the number is invalid.
  3. **Result**:
     - One result goes straight to the preview.
     - Several results (GUS multi-record) show a radio list of name, city and `summaryIdentifier` (REGON for GUS), labeled "Local unit" or "Closed {date}" from `unit` / `closedAt`. Closed records are never pre-selected.
     - VIES `validity_only` shows a status callout.
  4. **Preview**: a table of field / current value / registry value / checkbox.
     - Rows: `displayName`, `legalName`, the tax identifier (an `identifiers` draft or `taxId`, per D19), and in create mode only (CRM create page, Sales "New company") "Registered address" as one row with the formatted address.
     - A `taxId`-target row is "no change" when the form's `taxId` already holds the same value (D9 comparison); an `eu_vat` draft row is "no change" only when an identical `identifiers` draft exists (never added twice), and otherwise follows D19 (1), even when `taxId` holds the same number in another format.
     - The tax target and pre-check follow D19: on the CRM create page an `eu_vat` result becomes an `identifiers` draft that replaces a typed `taxId`, and rows that write `taxId` there (NIP, `XI`) follow the Sales rule or, beside an existing tax draft, are labelled "Becomes the primary VAT ID"; on the edit form a `taxId` row is selectable only when `taxId` is empty; in Sales a `taxId` row is unchecked when `taxId` is filled.
     - Empty current values are pre-checked. Identical values are shown as "no change" and disabled.
     - A header line above the table shows the result's name and, when present, its `summaryIdentifier` (e.g. "KRS 0000019193", "REGON 000126801").
     - A validity line shows "Active VAT number (VIES, 2026-12-16 10:42)" when present.
     - When the form's `taxId` is a non-empty value that differs (normalized, D9) from the result's `taxId`, a warning callout above the table reads "The registry returned a different tax ID — check that this is the right company". It matters most for KRS, where the operator types a number other than the tax ID.
  5. **Apply** writes the checked values into the form state.
     - It goes field by field through the injection context's `setFormValue` (`CrudForm.tsx:1205`, always present in CrudForm), so draft revision and dirty tracking see the change on the embedded edit form.
     - The widget does not use `onDataChange`: in CrudForm it calls `setValues` directly and bypasses `valuesRef` and draft revision (`CrudForm.tsx:1979, 1988`), and the header spot is rendered only by CrudForm. A component test verifies the dirty state on edit.
     - A checked address becomes a new draft in `addresses`, primary when none exist. The address row is offered only when the user holds `customers.activities.manage`, which the address API requires; the dialog reads it from the `/providers` response (`canCreateAddress`).
     - A flash says "Data filled from {registry} — review and save".
     - The dialog closes. Nothing is saved until the operator saves the form.
- **States:**
  - Loading spinner in the dialog body.
  - `not_found`: "No active company found for this number" (GUS: no record; VIES: `valid:false`; KRS: 404 in both registers, or 204 for a struck-off entity).
  - `invalid`: inline field error.
  - `unavailable`: "Registry temporarily unavailable — try again later", with Retry.
  - HTTP 404 from our route (provider disabled or removed after listing): "This registry is no longer available". The provider list is refetched and the registry select updated.
  - `not_configured` (the provider itself reports missing configuration, e.g. GUS credentials removed, `lookup.ts:31`): "This registry is not configured — ask an administrator".
  - HTTP 429 from our route: "Too many lookups, try again in a minute".
  - `rate_limited` from the registry: "Registry busy — try again shortly", with Retry.
  - Errors use DS status tokens only.
- **i18n:** keys under `company_lookup.*` in all five locales of the package, plus `company_lookup_vies.*` and `company_lookup_krs.*` for the packages. No hard-coded strings.
- **Edit form:** same dialog without the address row. A note under the preview reads "Addresses are managed in the Addresses tab".
- **Sales "New company" dialog:** same dialog, in create mode. The Sales dialog is `sm:max-w-5xl` with its own scroll, so the lookup dialog stacks above it. Apply returns to the filled Sales dialog, and the salesperson saves there as usual (`handleCompanyCreate`).

## 📝 Migration & Backward Compatibility

| Surface (`BACKWARD_COMPATIBILITY.md` category) | Change | Bridge and migration |
|---|---|---|
| New package `@open-mercato/company-lookup` (import paths, types, registry functions) | New public contract | Additive. STABLE once released; later result-shape changes follow the deprecation protocol. |
| New API routes `/api/company_lookup/providers`, `/api/company_lookup/lookup` | New | Additive. |
| CrudForm injection context (`packages/ui`) | Adds `readOnly` and `editableFieldIds` (D16) | Additive optional fields; existing widgets ignore them. UI-owner approval (Ask First). |
| GUS widget mapping `gus_regon.injection.company-lookup` → `crud-form:customers.company` | Unmapped from the CRM company form (step 11) | The widget ID stays registered; `createGusLookupWidget` keeps serving other host forms. The "Show on CRM company forms" switch now means "offer GUS in Fill company data". Upgrade note. |
| GUS exports `shouldRenderCompanyLookup` (`lib/visibility.ts`) and `applyCompanyToCustomersCompanyForm` (`lib/mapping.ts`) | `@deprecated` with `earliest-removal` one minor after the release that ships Phase 2 (e.g. `0.14.0` if it ships in `0.13.0`; the packages are at `0.12.0` today) | Kept exported and working for that window; replaced by the `company_lookup` GUS provider and `applyToCompanyForm`. Upgrade note. |
| Module dependencies | `gus_regon` gains `optionalRequires: ['company_lookup']` and a workspace dependency; VIES and KRS require `company_lookup` | Behavior change, documented in the upgrade note: an app that keeps `gus_regon` without `company_lookup` loses the CRM card with no replacement. The GUS status line says "available in Fill company data" only when `isModuleEnabled('company_lookup')`, otherwise "enable `company_lookup` to use GUS on company forms". |
| `buildAddressBody` export from `useCustomerAddressDraftSubmission.ts` | New export (new import path) | Additive. |
| Sales "New company" posts typed addresses | Behavior change | Upgrade note (users without `customers.activities.manage` get no address). |
| Env vars `RATE_LIMIT_COMPANY_LOOKUP_*` | New, optional | Defaults apply when unset; commented in `.env.example`. |

No database schema, event ID, ACL feature, notification ID, CLI command, DI name or generated-file changes. A compatibility record `upgrade-notes/compatibility-records/{date}-company-lookup.md` (as `2026-12-16-fulltext-search-providers.md`) lists the new STABLE package contract, the deprecated GUS widget and helpers with their `earliest-removal`, the unmapped widget and the CrudForm context fields.

## 📝 Edge Cases & Failure Scenarios

| Case | Behavior |
|---|---|
| `taxId` contains spaces, dashes or a lowercase prefix (`pl 526-104-08-28`) | Normalized by the tax-ID validators before pre-fill and on the server. |
| Polish NIP looked up in VIES | Allowed. The tax identifier is offered as `PL5261040828` (D9; target per D19). On the CRM edit form and in Sales, a form already holding `5261040828` or `PL 526-104-08-28` shows "no change" (D9); on the CRM create page the row is offered as a replacing `eu_vat` draft, unchecked (D19). |
| GUS returns several records (e.g. a sole trader with several businesses) | Result picker. Nothing is applied automatically. |
| VIES DE / ES: valid, no name or address | `validity_only`: the tax ID can be applied; name and address cannot. |
| VIES address in an unknown layout | Lines go to `addressLine1` / `addressLine2`, and city and postal code stay empty for the operator to fill. Shown in the preview before applying. |
| VIES member state down or timeout | `unavailable`, with Retry. Never treated as "invalid". |
| VIES concurrent-request limit (`MS_/GLOBAL_MAX_CONCURRENT_REQ`) | `rate_limited`: "Registry busy", with Retry. |
| VIES blocks the server IP for abuse | All VIES lookups fail with `unavailable`, the health check turns red, and `reportError` fires. Per-user and per-organization rate limits keep normal use far below abusive volume. |
| GUS API key missing or "Show on CRM company forms" off | GUS is absent from the provider list. VIES alone still works. |
| KRS number mistyped into another existing number | The preview shows a different company; the different-tax-ID callout warns when the form already has a `taxId`. Nothing is applied without Apply. |
| KRS number of a struck-off entity (API answers 204) | "No active company found for this number"; not treated as an outage, so no useless Retry. |
| KRS entity seated abroad (branch of a foreign entrepreneur) | Address omitted; name and `taxId` offered. |
| KRS API down or slow | `unavailable`, with Retry. Two register calls share the route's 20 s deadline. |
| No provider at all (VIES, KRS disabled, GUS not configured) | No button. The form works exactly as today. |
| Operator edits fields after the lookup, then saves | Normal form save. Optimistic locking on edit is unchanged (`updatedAt` from `initialValues`). |
| Read-only edit form (`canEditCompany` false) | Button hidden. |
| Field-level record access makes `taxId` or `legalName` read-only, hidden or masked | That row is not offered (`editableFieldIds`, D16), so nothing is written into a locked field. |
| CRM create page in address-recovery mode (company created, address save failed) | Only the address row is offered (`editableFieldIds`, D16); name and tax-ID rows are not shown, so nothing is applied to fields that will not be saved. |
| Operator works under "All organizations" | `resolveActiveOrganizationId` falls back to the actor's home organization, so the lookup uses that organization's GUS credentials, VIES enablement and rate-limit quota. Cross-tenant fallback is refused (400). |
| Operator presses `Cmd/Ctrl+Enter` in the lookup dialog | Only the lookup dialog acts; the host company form is not submitted (event isolation). |
| Salesperson closes the lookup dialog with `Escape` in Sales | Only the lookup dialog closes. The Sales "New company" dialog and its values stay. |
| Provider package removed from `modules.ts` | Its registry entry disappears and the dialog no longer lists it. Saved data is unaffected. |

## 📝 Risks & Impact Review

| Risk | Severity | Affected | Mitigation | Residual |
|---|---|---|---|---|
| VIES terms forbid retransmission beyond the user's own need | Medium | Legal / all tenants | Look up on demand for the operator's own record, no cache of lookup results, no bulk calls; the only background call is the health probe's `check-status`, deduplicated per process (Q8). Document in the package README; recommend a legal check before marketing the feature. | Interpretation risk remains until legal review. |
| VIES IP block from shared-egress SaaS deployments | Medium | All tenants on one host | Rate limits per user and per organization; the 15-minute health probe deduplicated to one `check-status` call per process; fail-open UI. | A burst across many tenants on one IP can still trip VIES limits; global per-host limit is a follow-up if observed. |
| Removing the GUS card from the CRM company form surprises existing GUS users | Low | Tenants with "Show on CRM company forms" on | The same switch now enables GUS in the dialog. Recorded in an `upgrade-notes/unreleased/` fragment. Other hosts keep `createGusLookupWidget`. | None material. |
| New button appears in the Sales "New company" dialog (D13) | Low | Sales users | Intended. Shown only when a provider is enabled; recorded in the upgrade note; event isolation prevents nested-dialog key and submit leaks. | None. |
| Nested-dialog key or submit events reach the host company form | Low | All three hosts | No current leak (header slot outside `<form>`, no form-level key handler); event isolation plus component regression tests guard against future host handlers. | None. |
| GUS access changes for existing roles | Low | Existing tenants | No new feature (D12): the dialog requires `customers.companies.manage` (already needed to edit the form) plus `gus_regon.lookup` for GUS, which is today's gate. | A role with `gus_regon.lookup` but without `companies.manage` loses GUS on the company form; it could not save the form anyway. |
| Tax values written through `taxId` become `generic_tax` with no country (NIPs from GUS / KRS, VIES on edit and in Sales) | Low | Identifiers, search | Existing behavior for any legacy `taxId` write. The dialog writes structured `eu_vat` drafts where the form allows it (D19), never replaces an existing primary on the edit form, overwrites a typed `taxId` on create forms only on an explicit tick, with the replacement label or the different-tax-ID callout, and writes canonical formats (D9). | NIPs stay `generic_tax` until a `pl_nip` descriptor exists (Future work). |
| VIES sends tax IDs to the European Commission | Low | Privacy | Disabled by default (D11); the integration page states where data goes. | None. |
| KRS API: undocumented limits and reuse terms; personal data in the extract | Low | KRS provider, GDPR | KRS is public by law and the API is the Ministry's official, key-less service. Disabled by default (D17), on-demand only with our rate limits, no health check and no cache. The mapper reads only `danePodmiotu`, `siedzibaIAdres` and `naglowekA`, never shareholders (`dzial1`) or board members (`dzial2`), and never logs the body. | Limits may tighten without notice; 429 maps to "Registry busy". |
| A NIP or wrong number typed into KRS fills another company's data | Low | Operators | NIP-shaped input is rejected before the call (leading digit, checksum hint); the different-tax-ID callout; per-field preview and explicit Apply. | A mistyped valid KRS number, or a 9-digit REGON typed into KRS (it pads to an existing KRS number of another entity), still shows another company until the operator checks the preview; the callout helps only when the form already has a `taxId`. |
| Read-only edit form still shows the button | Medium → Low | CrudForm consumers | Additive `readOnly` and `editableFieldIds` in the injection context, with a CrudForm unit test. Existing widgets are unaffected. | None. |
| New public package contract `@open-mercato/company-lookup` (`company_lookup/lib` registry functions, types) | Medium | Third-party provider authors | Additive only. `query` is a discriminated union, so a `name` kind can be added later without a breaking change. `identifierType` is an open string, and the input can gain optional fields. Treated as STABLE per `BACKWARD_COMPATIBILITY.md` once released. | Changing the result shape later requires deprecation. |
| Tax ID of a sole trader is personal data | Low | GDPR | Never logged or sent to telemetry (only `providerId` and reason). Not stored by the lookup; it goes through the existing encrypted `taxId` column only when saved. Sent only to official registries (GUS, EU Commission VIES); KRS receives only KRS numbers, which identify legal entities. | None beyond existing company data handling. |
| BIR1.1 retirement by GUS | Low | GUS provider | Tracked in Prior spec drift; search call is the same in BIR1.2. | A follow-up migration is needed when GUS announces a date. |

## 📝 Integration Coverage

| Test | Path | Covers |
|---|---|---|
| TC-CRM-LOOKUP-007 | `GET /api/company_lookup/providers` (probe) | superadmin token; 401 without auth; `canCreateAddress` true; `test_fake_nip` and `test_fake_vat` listed; items sorted by `order` then `id` |
| TC-CRM-LOOKUP-001 | `GET /api/company_lookup/providers` (VIES) | VIES absent while disabled (default) and present after enabling, restored in `finally`. GUS listing is asserted only in the TC-GUS tests, so TC-001 never touches GUS state. |
| TC-CRM-LOOKUP-008 | `GET /providers` and `POST` (KRS) | KRS absent while disabled and present after enabling; `POST` with a NIP-shaped value (`5261040828`) and with `abc` returns 400 with no upstream call; state restored in `finally`. Successful KRS lookups are covered by unit tests with recorded fixtures, so CI never calls the KRS API. |
| TC-CRM-LOOKUP-002 | `POST /api/company_lookup/lookup` | 400 on bad NIP (via `test_fake_nip`) and bad VAT format (via `test_fake_vat`) with no upstream call; 404 for an unknown provider (the missing-feature 404 with the same body is covered by the step 3 route unit test); 429 after the per-user limit, **only when `OM_TEST_RATE_LIMIT_MODE=enabled`** (skipped otherwise). CI runs that mode only for TC-AUTH-016 (`ci.yml:2078-2090`), so in CI the 429 path is covered by the step 3 route unit test. |
| TC-CRM-LOOKUP-003 | Route with the `test_fake_*` providers | valid with data; `validity_only`; `not_found`; `unavailable`; `rate_limited` ("Registry busy"); `not_configured` — fail-open shapes end to end |
| TC-CRM-LOOKUP-004 | UI, company create; providers selected explicitly; a fresh form per case | (i) `taxId` filled with `5261040828`: button visible, number pre-filled, `test_fake_nip` tax row "no change". (ii) `taxId` empty, number typed, `test_fake_nip`: empty fields pre-checked; Apply fills name, `taxId` and an address draft; save persists them. (iii) `taxId` empty, number typed, `test_fake_vat`: Apply adds an `eu_vat` / `PL` draft (D19); after save `GET /api/customers/company-identifiers?companyEntityId=<id>` shows it as the primary tax identifier and the company's `taxId` mirrors it. (iv) `taxId` filled with `1111111111`, `test_fake_vat` with `PL1111111111` (a distinct fixture, so (iii) and (iv) never trip each other's duplicate preview): the row says "Replaces the VAT ID typed in the form", unchecked; ticking it and saving leaves `eu_vat` as primary |
| TC-CRM-LOOKUP-005 | UI, company edit (`test_fake_nip`) | no address row; filled `displayName` not overwritten unless ticked; a filled `taxId` that differs from the result is not selectable (D19); save keeps optimistic locking. Read-only hiding (`readOnly` context and record access) is covered by the step 6 and step 7 component tests, because no built-in role lacks `customers.companies.manage`. |
| TC-CRM-LOOKUP-006 | UI, Sales → Create sales document → "New company" (`test_fake_vat`) | button visible in the dialog; `Escape` closes only the lookup dialog; `Cmd/Ctrl+Enter` in the lookup dialog does not submit the company; selects `test_fake_vat` explicitly; Apply fills name, tax ID and an address draft; saving creates the company **and its address** (asserted via `GET /api/customers/addresses?entityId=`) and selects it as the document's customer |
| TC-GUS-00x (existing, updated) | GUS | card absent from the CRM company form; `/providers` lists GUS when configured and the switch is on. TC-GUS-005 is **rewritten**: it stubs `/api/gus_regon/lookup` in the browser today, which cannot intercept the new server-side call. The rewrite asserts listing and availability only. The GUS dialog path (multi-record picker, local and closed labels) is covered end to end by `test_fake_nip` fixture `1111111111`, and GUS mapping by unit tests with recorded BIR fixtures. |

The integration app is built with `OM_INTEGRATION_TEST`, so `company_lookup_probe` is enabled and the live app makes no upstream calls. The TC-002…007 metas list `company_lookup_probe` in `dependsOnModules` for coupling metadata. That does **not** gate on the build flag: monorepo discovery treats every module directory as enabled (`packages/cli/src/lib/testing/integration-discovery.ts:273-307`). The primary guard is therefore at runtime: each of TC-002…007 calls `GET /api/company_lookup/providers` in `beforeAll` and `test.skip`s when `test_fake_nip` / `test_fake_vat` are missing (builds without `OM_INTEGRATION_TEST`, including previews, `integration.ts:3122, 4909`, and reused dev apps).

Locations and metadata (`.ai/qa/AGENTS.md`: keep `dependsOnModules` current):
- `packages/company-lookup/src/modules/company_lookup/__integration__/` holds TC-002…007. The folder `meta.ts` declares `dependsOnModules: ['customers', 'company_lookup', 'company_lookup_probe']`, and TC-006 has a sibling `TC-CRM-LOOKUP-006.meta.ts` with `['customers', 'company_lookup', 'company_lookup_probe', 'sales']`, because a folder meta applies to every spec in it (`.ai/qa/AGENTS.md:366-374`).
- `packages/company-lookup-krs/src/modules/company_lookup_krs/__integration__/` holds TC-008 (`dependsOnModules: ['customers', 'company_lookup', 'company_lookup_krs']`), with the same restore-in-`finally` rule as TC-001.
- `packages/company-lookup-vies/src/modules/company_lookup_vies/__integration__/` holds TC-001 (`dependsOnModules: ['customers', 'company_lookup', 'company_lookup_vies']`). It does not need the probe and has no probe skip guard; it restores VIES to disabled in `finally` right after its assertion, which keeps the health-probe window short.

Isolation from shared org state: Playwright workers share one organization, and TC-001 / TC-008 / TC-GUS toggle VIES, KRS and GUS for it across workers, which no in-file ordering can prevent. Therefore:
- every UI test (TC-004…006) selects its `test_fake_*` provider explicitly and never asserts the default choice;
- the default-selection rule (`detectIdentifier` → provider by `order`) is asserted only in the dialog component test (step 7), with a controlled provider list;
- tests that enable VIES or KRS or configure GUS restore the previous integration state in `finally`, which limits drift but is not relied on for isolation.

Rate limits stay off by default in the integration environment, so TC-003…006 share no per-user budget and CI never contributes to VIES throttling. VIES, KRS and GUS response parsing (valid PL, `valid:false`, DE `---`, `INVALID_INPUT`, `MS_UNAVAILABLE` in a 200 body, multi-record GUS, KRS registers P and S) is covered by unit tests with recorded fixtures. Companies created by UI tests are created in setup and deleted in teardown, with no reliance on demo data.

## 📋 Phasing

- **Phase 1: Contract + VIES + KRS.** The `packages/company-lookup` package (D18) with tax-ID validators, registry, routes, dialog and header widget, the Sales address fix, the CrudForm `readOnly` / `editableFieldIds` context, and the VIES and KRS packages. Each step is mergeable to `main` on its own and carries the integration tests for the paths it introduces (root `AGENTS.md`); the release follows D10.
- **Phase 2: GUS as a provider.** The GUS provider is registered, the card is removed from the CRM company form, and the upgrade note is added. Released together with Phase 1 (D10), so GUS tenants never see both the card and the dialog.
- **Phase 3: Archive and docs.** Capability file, user guide, GUS spec Implementation Status refresh.

## 📋 Implementation Plan

### Phase 1: Contract + VIES + KRS
1. Scaffold `packages/company-lookup` (D18) after `packages/cart`: `package.json` (same `exports` shape, version equal to the monorepo), `build.mjs`, `tsconfig.json`, `jest.config.cjs`, `src/index.ts`, `AGENTS.md` at the package root (as `packages/cart/AGENTS.md`; `scripts/check-agents-md-budget.mjs:258-270`), `src/modules/company_lookup/{index.ts,privacy.ts}`, i18n in all five locales; add an `^@open-mercato/company-lookup/(.*)$` entry to the jest `moduleNameMapper` of every consumer (`gus-regon`, `company-lookup-vies`, `company-lookup-krs`, and the app jest config for the probe), as `packages/gus-regon/jest.config.cjs:10-14` does for core, so tests resolve `src`, not an unbuilt `dist`; and the repo wiring listed under Architecture (active `apps/mercato/src/modules.ts` entry, commented template entry, `apps/mercato/package.json`, Dockerfile, `template-sync.ts`, `package.json.template`; `ci-scope.json` Ask First). Then add `company_lookup/lib/taxId/{nip,euVat,detect}.ts` (D14) with unit tests: NIP checksum, EU-27 + XI formats, normalization, detection order (foreign address country before NIP checksum). `gus_regon/lib/nip.ts` is left unchanged (D14).
2. Add `company_lookup/lib/{types,registry}.ts` with zod result schemas and registry unit tests: register, the returned unregister function, list sorted by `order` then `id`, over-long strings truncated, more than 10 results dropped, malformed output → `unavailable`, and the optional `unit` / `closedAt` / `summaryIdentifier` fields validated.
3. Add the `company_lookup` routes `api/providers` and `api/lookup`, gated on `customers.companies.manage` plus provider `requiredFeatures`, with:
   - `openApi`;
   - provider `validate`;
   - two-tier rate limiting via `tryResolve`;
   - a deadline and fail-open wrapping.

   Unit tests use a fake provider. They cover the bad-NIP and bad-VAT 400 path, 429 with limits on, `/providers` dropping a provider whose `isAvailable` throws or times out, no identifier in logs or `reportError` context, a missing required feature → 404 (same body as an unknown provider, with no configuration read), the check order, and the limiter being absent.
4. Add the test-only app module `apps/mercato/src/modules/company_lookup_probe` (D15): `index.ts` (`optionalRequires: ['company_lookup']`, capability label in all five locales), `privacy.ts` with `dataClasses: []` (as `ratelimit_probe`), `i18n/{en,pl,es,de,ko}.json` with the fakes' `labelKey` / `placeholderKey` (all five app-module locales, `yarn i18n:check-sync`) (tests pick providers by id via `data-provider-id`, not by label), `di.ts` via `defineProcessDiRegistrar` + `registerProcessActivation` (as `carrier_inpost/di.ts`) defining and registering `test_fake_nip` and `test_fake_vat` behind `!hasEnabledModulesRegistry() || isModuleEnabled('company_lookup')`, and data-only `lib/fixtures.ts`. Check that `yarn generate` passes in the create-app template with `OM_INTEGRATION_TEST=true` and `company_lookup` commented out. Enable it in `apps/mercato/src/modules.ts` next to `ratelimit_probe` under `OM_INTEGRATION_TEST`, and mirror module and `modules.ts` into the create-app template (`yarn template:sync:fix`). Unit-test the fixtures. Run `yarn generate`. Ship TC-CRM-LOOKUP-002, -003 and -007 in this step (routes from step 3 plus the probe). Ship a short `apps/mercato/src/modules/company_lookup_probe/AGENTS.md` (test-only, gated on `OM_INTEGRATION_TEST`, no ACL feature), mirrored to the template; preferred over an allowlist entry, which the advisory coverage check would accept but which the list is meant to shed (`.ai/docs/agent-instructions.md:66-81`).
5. Add `company_lookup/lib/applyToCompanyForm.ts` (preview rows with normalized comparison, apply, create vs edit) with unit tests, including `CZ…` vs `SK…` and `DE5261040828` vs `5261040828` as changes, and the D19 targets: an `eu_vat` draft with `EL` → `GR`, Apply clearing a filled `taxId` on the create page, no duplicate draft, no draft beside another tax draft, `XI` and NIPs to `taxId`, a PL-prefixed VIES result → `eu_vat` draft (not `pl_nip`), the edit-form and Sales `taxId` rules, and a create-page `taxId` row beside an existing tax draft.
5a. Sales: make `handleCompanyCreate` (`SalesDocumentForm.tsx:292-320`) persist `values.addresses` after the company is created (D13):
   - Export `buildAddressBody` from `customers/components/detail/hooks/useCustomerAddressDraftSubmission.ts:16-30`, which carries `recipientName`, `phone`, `companyName` and `customValues`. The hook itself is not used.
   - For each draft with `addressLine1`, post `{ entityId, organizationId, ...buildAddressBody(entry) }` to `customers/addresses` with `createCrud`.
   - A failed address shows a flash error and the company is still selected. The flash reuses the existing key `customers.people.detail.addresses.error`, as the Sales person path does (`SalesDocumentForm.tsx:259`).
   - Do not copy the Sales person-path builder (`SalesDocumentForm.tsx:219-263`), which drops those fields.
   - A component test covers success and one failed address.
6. Add `readOnly` and `editableFieldIds` to the CrudForm injection context (`packages/ui/src/backend/CrudForm.tsx`) with a unit test. Compute `editableFieldIds` **before** the injection context, from `fields` / `groups` after record access (`:989-990`), minus fields that live only in hidden groups, and minus fields with `disabled` or `readOnly`; with no groups declared, every field counts as rendered. Move the `hiddenGroupIdSet` memo (`:2350-2354`) up and compute from `fields` / `groups`; the existing `hiddenGroupFieldIds` memo (`:2379-2395`) cannot be reused without hoisting the chain it depends on (`groupsWithInjectedFields`, `useInjectionDataWidgets`), all declared after the injection context. Do not derive it from `resolvedGroupsForLayout`, which depends on the injection context (`:2707`) and would create a cycle. Widget-injected fields are out of scope; none of the target fields is one.
7. Add `CompanyLookupDialog`, the header widget, the `company_lookup` `widgets/injection-table.ts` mapping and i18n keys. Component tests cover:
   - recovery mode offers only the address row, and a `read_only` `taxId` (field access) is not offered;
   - pre-fill, validation (including a server 400 for a non-`taxId` type shown inline), the result picker (local or closed labels), preview pre-check, apply and read-only hiding;
   - the different-tax-ID callout;
   - D19 per host: create page with a filled `taxId` (replacement label, unchecked, Apply clears `taxId` and adds the draft), create page beside an existing tax draft (not selectable), edit form with a filled `taxId` (not selectable), Sales with a filled `taxId` (unchecked, overwrite on tick);
   - ships TC-CRM-LOOKUP-004, -005 and -006 (after step 5a);
   - event isolation as regression guards on all three hosts: `Cmd/Ctrl+Enter` and `Escape` do not reach the host form, and in Sales the Sales dialog stays open;
   - a POST 404 after listing shows "no longer available" and refetches `/providers`;
   - `canCreateAddress: false` hides the address row (the Delta's missing-`activities.manage` scenario).
8. Scaffold `packages/company-lookup-vies` (`index.ts`, `integration.ts` with no credentials and disabled by default, a process-safe `di.ts` using `defineProcessDiRegistrar` plus `registerProcessActivation` as `carrier_inpost/di.ts` does (a plain registrar drops a VIES-only standalone app to legacy per-request containers, `shared/src/lib/di/container.ts:391`; the probe follows the same pattern), health check, `privacy.ts`, `lib/client.ts`, `lib/mapping.ts`, `lib/provider.ts` with `validate` and `isAvailable`, i18n). Unit-test that `isAvailable` follows the integration's enabled state. Unit-test the process-wide `check-status` memoization. Add unit tests with recorded VIES fixtures (valid PL, valid CZ `CZ25596641` with full disclosure, invalid, DE `---`, `INVALID_INPUT`, `MS_UNAVAILABLE` and `MS_MAX_CONCURRENT_REQ` in a 200 body).
9. Wire the package in `apps/mercato/src/modules.ts`, `apps/mercato/package.json` (next to `@open-mercato/gus-regon`) and the create-app template (commented). The package version equals the monorepo version.
   - Repo wiring that every provider package needs (mirror `gus-regon`):
     - `Dockerfile:184` and `:410`: `COPY packages/company-lookup-vies/package.json` in both stages;
     - `scripts/template-sync.ts:264`: add to `SYNC_INTERNAL_PACKAGE_KEYS`;
     - `scripts/template-sync.ts:390-398`: a source-to-template mapping that writes a **commented** `modules.ts` entry (an active entry would require a module fact-sheet eval case);
     - `packages/create-app/template/package.json.template:157`: dependency;
     - `packages/company-lookup-vies/AGENTS.md` (no allowlist entry; the list only shrinks, `.ai/docs/agent-instructions.md:66-81`);
   - Add `RATE_LIMIT_COMPANY_LOOKUP_*` to `apps/mercato/.env.example` as **commented** entries (only commented options are mirrored, `scripts/template-sync.ts:744-812`), and mirror both `modules.ts` and `.env.example` into the template with `yarn template:sync:fix`.
   - Ship TC-CRM-LOOKUP-001 with the VIES package (steps 8–9), at the location and with the `meta.ts` listed in Integration Coverage.
   - Ask First, noted in the PR: add `company_lookup_vies` to the `integrations` area in `.github/ci-scope.json`, next to `gus_regon`.
9a. Scaffold `packages/company-lookup-krs` (D17) like step 8: `index.ts`, `integration.ts` (no credentials, no health check, disabled by default), process-safe `di.ts`, `privacy.ts`, `lib/krs.ts` (`validate`), `lib/client.ts`, `lib/mapping.ts`, `lib/provider.ts`, i18n in all five locales. Unit tests: `validate` (padding, leading `0`, NIP-shaped hint, all zeros), `isAvailable` following the enabled state, the P-then-S fallback, status mapping (404/400/429/5xx/timeout), and mapping from recorded fixtures (`0000019193` register P, an address without a street, a foreign seat, one with `nrLokalu`, an S-only number `0000030897`, a number in both registers `0000116212` resolving to P, and a struck-off `0000100000` answering 204 → `not_found`), plus a test that nothing from `wspolnicySpzoo`, `jedynyAkcjonariusz` or `dzial2` reaches the result, and that a timeout reports no URL.
9b. Wire the KRS package exactly as step 9 wires VIES: `modules.ts`, `apps/mercato/package.json`, the commented template entry, `Dockerfile:184` and `:410`, `scripts/template-sync.ts:264` and `:390-398`, `package.json.template:157`, `packages/company-lookup-krs/AGENTS.md`, and, Ask First, `company_lookup_krs` in `.github/ci-scope.json`. Ship TC-CRM-LOOKUP-008.

### Phase 2: GUS as a provider
10. Add `gus_regon/lib/provider.ts` (type-only `company_lookup` imports; fills `unit`, `closedAt`, `summaryIdentifier`) and register it in `di.ts` behind `!hasEnabledModulesRegistry() || isModuleEnabled('company_lookup')`; add `optionalRequires: ['company_lookup']`, its capability label in all five GUS locales, and the `@open-mercato/company-lookup` workspace dependency. `yarn check:module-coupling --fail` must pass with no new baseline entries. Unit tests cover:
    - availability: state and credentials loaded through the services, then `companyFormsActive`;
    - `validate`, including rejection of a non-`PL` letter prefix (`CZ5261040828`) before `isValidNip`, because `normalizeNip` strips every non-digit (`lib/nip.ts:11-13`);
    - mapping: taxId without prefix, REGON identifier, multi-record ordering, local-unit and closed labels.
11. Remove the `crud-form:customers.company` entry from `gus_regon/widgets/injection-table.ts`.
    - Update the already-existing characterization test `injection-wiring.test.ts` to the new mapping.
    - Update TC-GUS tests (`/providers` lists GUS), and add `company_lookup` to `dependsOnModules` in the GUS `__integration__/meta.ts` (`.ai/qa/AGENTS.md`: keep it current).
    - Add `packages/gus-regon/AGENTS.md` and drop its entry from `scripts/agents-md-coverage-allowlist.json:107`, which asks for it the next time the package is worked on.
    - Update GUS docs in the same release (D10): the CRM-card sections of `apps/docs/docs/user-guide/gus-regon.mdx` and `packages/gus-regon/README.md`, and the `apiKey` help text ("for the CRM company card") in the `integration.ts` literal and in all locales.
    - Update the GUS integration page: the `showOnCompanyForms` label and help text (now "Offer GUS in Fill company data", covering CRM and Sales forms) both in the `integration.ts:49-53` field definition and in `gus_regon.credentials.showOnCompanyForms.*` in all locales, and the status-line strings from `describeCompanyCard` ("card active" / "switch_off" become "available in Fill company data" / "not offered on company forms"), with i18n keys in all GUS locales.
    - Add the compatibility record from Migration & Backward Compatibility.
    - Add an `upgrade-notes/unreleased/` fragment covering:
      - the card removal and the switch's new meaning (it now also covers the Sales "New company" dialog);
      - the new button in the CRM forms and in the Sales "New company" dialog;
      - enabling VIES and KRS in Settings → Integrations;
      - the new `RATE_LIMIT_COMPANY_LOOKUP_*` env vars;
      - the deprecated GUS CRM-card helpers (`gus_regon/lib/visibility.ts` `shouldRenderCompanyLookup`, the CRM mapping `applyCompanyToCustomersCompanyForm` in `lib/mapping.ts`) and their replacements (the `company_lookup` GUS provider and `company_lookup/lib/applyToCompanyForm.ts`), with their `earliest-removal` version;
      - the new `@open-mercato/company-lookup` package (D18): new scaffolds get the dependency from the template; every existing app that enables `company_lookup` adds `@open-mercato/company-lookup` as a direct dependency (do not rely on the transitive install through `@open-mercato/gus-regon`) and enables `company_lookup` in `modules.ts` to get the button; the VIES and KRS packages require it, and GUS offers its dialog entry only when it is enabled (otherwise GUS keeps no CRM card and no dialog entry);
      - Sales "New company" now saves typed addresses that were dropped before; users without `customers.activities.manage` get no address row from the lookup and a flash error if they type one by hand.

### Phase 3: Archive and docs
12. Ships in the same release as Phases 1–2 (D10), so docs never lag the UI. Add the VIES and KRS user-guide pages and their `apps/docs/sidebars.ts` entries in the same change (Docusaurus fails on a sidebar ID without a page). Archive the Delta into `.ai/specs/capabilities/crm-company-registry-lookup.md`. Update the user guide (customers companies + integrations pages for VIES and KRS), and refresh the GUS spec's Implementation Status in a separate docs commit or PR within the same release.

Validation per phase: `yarn generate`, `yarn build:packages`, `yarn i18n:check-sync`, `yarn typecheck`, `yarn test`, `yarn check:module-coupling --fail`, `yarn template:sync`, `yarn i18n:check-values --baseline` (blocking in CI, `ci.yml:1259-1267`), and the new integration tests.

i18n values gate: `scripts/i18n-check-values.mjs:187-199` fails on new non-English values identical to English or short/acronym tokens. Steps 4, 7, 8, 9a and 10 each translate their keys and add entries to `scripts/i18n-values-allowlist.json` only for values that are the same in every locale on purpose: `gus_regon.lookup.regon` ("REGON"), the VIES labels ("VIES", "EU VAT (VIES)"), the KRS labels ("KRS", `company_lookup_krs.summary.krs`), the GUS provider label `gus_regon.companyLookup.label` ("GUS REGON (NIP)", a new key with `gus_regon.companyLookup.placeholder`), example-number placeholders, and the probe's test labels.

## 🔮 Future work (out of scope)

- **US companies by name.** Add a provider with `query.kind: 'name'` plus a required state. Research from 2026-12-16:
  - GLEIF is free but covers only ~368k US entities and missed 6 of 9 test SMBs.
  - Free official state datasets exist for NY, CO, TX, OR and CT (Socrata, no key, updated daily).
  - CA's API is for government agencies only, and FL offers bulk files only.
  - Full 50-state coverage is paid only (Cobalt, Middesk, Baselayer). OpenCorporates' self-serve licence forbids third-party-facing use, so an Enterprise contract would be needed.
- **More registries:**
  - MF Biała lista (VAT status, bank accounts; 100 searches/day; new host `wykazpodatnikowvat.mf.gov.pl`).
  - KRS by NIP: chain NIP → GUS full report (KRS number) → KRS, so the operator need not know the KRS number.
  - KRS financial statements (RDF): no official API; only paid aggregators (iMSiG, MGBI). Belongs to the enrichment spec, not form fill.
  - UK Companies House (free key, name search).
- **Other host forms:** the dialog on forms outside `crud-form:customers.company` (e.g. the address editor `taxId`). Sales quick-create is in scope (D13).
- **VIES consultation number:** the tenant's own requester VAT, as audit evidence.
- **Enrichment on saved companies:** server-side preview receipts and verification metadata (`2026-10-22-crm-company-enrichment.md`), including filling an identifier's `verified_at` / `verification_source` from a VIES result (`customers/data/entities.ts:456-460`).
- **Polish identifier descriptors:** `company_lookup` (or a separate identifier package) registers `pl_nip` (tax, PL), `pl_regon` and `pl_krs` (registration) through `registerCompanyIdentifierType` in both server and browser runtimes (`apps/docs/docs/framework/modules/core-modules.mdx:39`), so GUS and KRS can write structured drafts on create instead of `taxId`.

## 🔎 Research notes (live-verified 2026-12-16 unless marked)

| Source | Auth / limits | Data | Caveats |
|---|---|---|---|
| GUS REGON BIR1.1 (implemented); BIR1.2 since 12/2024 | per-org key (free); 120 req/min, 3 req/s by day | name, REGON, structured address | SOAP; BIR1.2 search unchanged |
| KRS API `OdpisAktualny/{krs}?rejestr=P\|S&format=json` (checked 2026-12-18) | none; no published limit; OpenAPI page at `prs.ms.gov.pl/krs/openApi` renders client-side and was not read | `dzial1`: name, legal form, NIP, REGON, seat and address; `dzial3`: dates of filed financial statements | no NIP or name search; 404 for an unknown number or wrong register, 204 with an empty body for a struck-off entity, 400 for a bad format; unpadded numbers accepted; `naglowekA.stanPozycji` 1 = active (2 = struck off, seen only in `OdpisPelny`); personal data in `dzial2` (partly masked) |
| VIES REST `check-vat-number`, `check-status` (swagger v1.0.0) | none; no published numeric limit; abuse → IP block (FAQ 15) | `valid`, `name`, `address` (free text), `requestIdentifier` | errors inside HTTP 200 body; DE/ES return `---`; no name search; validity for today only; disclaimer forbids retransmission beyond the user's own need; Central VIES under ViDA ~2030 (secondary source) |

Market: see Overview. Added beyond those products: a per-field preview, because the dialog also runs on the edit form.

Still unverified: the KRS API rate limits, the `nrLokalu` field name and the VIES HTTP status for `MS_UNAVAILABLE` (both an HTTP 200 body and 4xx/5xx are handled); any numeric VIES limit; the legal reading of the VIES disclaimer.

## Final Compliance Report — 2026-12-17 (design), KRS rows updated 2026-12-18, D18 rows 2026-12-22

| Rule (root `AGENTS.md` / `.ai/specs/AGENTS.md`) | Status |
|---|---|
| External integration in its own package | ✅ `packages/company-lookup-vies`, `packages/company-lookup-krs`; GUS stays in `packages/gus-regon` |
| No direct cross-module ORM relations; `company_lookup` never imports a provider | ✅ registry + `di.ts` registration |
| Tenant/organization scoping | ✅ `resolveActiveOrganizationId`; no data stored |
| zod validation in `data/validators.ts` (of `company_lookup`); no `any` | ✅ request + provider output schemas |
| Feature-based ACL, wildcard-aware; existing tenants covered | ✅ existing `customers.companies.manage` + provider `requiredFeatures` (D12); no role migration |
| Provider-specific preconfiguration only in the provider package; nothing enabled automatically | ✅ VIES and KRS disabled by default (D11, D17); GUS opt-in unchanged |
| `apiCall`, CrudForm injection, DS tokens, i18n, dialog keys | ✅ header injection slot; `company_lookup.*`; Cmd/Ctrl+Enter, Escape |
| Error reporting + structured logging | ✅ `reportError` + `createLogger` on every catch; no tax ID or payload in logs |
| CrudForm contract change (Ask First, `packages/ui/AGENTS.md`) | ⏳ additive `readOnly` and `editableFieldIds`; UI-owner approval requested on the step 6 PR (D16) |
| Mutation guards on custom write routes | ✅ n/a: POST lookup is read-only, documented |
| Test-only code out of production | ✅ `company_lookup_probe` enabled only under `OM_INTEGRATION_TEST` (D15) |
| Backward compatibility | ✅ additive plus documented deprecations (see Migration & Backward Compatibility): new routes, package and two injection-context fields (no new ACL feature, D12); GUS routes unchanged; GUS CRM-card helpers deprecated with a bridge; card unmapping and switch meaning in upgrade notes |
| Integration tests self-contained, no demo data, no live upstream | ✅ `test_fake_nip` / `test_fake_vat` from `company_lookup_probe`, selected explicitly; default choice asserted only in component tests; state-changing tests restore state in `finally` (not relied on for isolation); setup/teardown fixtures |
| Domain helpers outside `shared` | ✅ tax-ID validators in `company_lookup/lib/taxId` (D14) |
| Upstream contribution guard: no new non-test file under `packages/core/src/modules/` (PR #12777) | ✅ contract, routes, dialog, widget and validators in `packages/company-lookup` (D18); core changes are edits to existing files (`useCustomerAddressDraftSubmission.ts` export, `SalesDocumentForm.tsx`) plus new test files, which the guard allows |
| No hard `requires` on an optional peer; module-coupling gate | ✅ `gus_regon` adds `optionalRequires: ['company_lookup']` with a guarded registration and type-only imports; VIES and KRS declare `requires: ['company_lookup']`, which requires customers; the probe declares `optionalRequires: ['company_lookup']` with a guarded `di.ts` (D15); no new baseline entries |
| Optimistic locking | ✅ unchanged; no new editable entity |
| Multi-module touch (Sales host, D13) | ✅ Sales already mounts `crud-form:customers.company`; one Sales change persists company address drafts (pre-existing gap, also visible without the lookup) with the exported customers `buildAddressBody`, flash-and-continue on failure; covered by a component test and TC-CRM-LOOKUP-006 |

Review: the design went through fourteen independent reviews (architecture, consistency, accuracy against the code) until one approved it with no major or minor findings; adding KRS (D17), moving the contract into its own package (D18) and re-verifying against upstream `main` with the identifiers model (D19) each got further rounds until approval. Every finding is applied; the Changelog lists them.

## Changelog

- 2026-12-22 (review round 4 against `main`, approved): nits applied — compatibility record planned; GUS widget deprecated with its helpers; module-dependency row classified as a behavior change with a conditional GUS status line; `buildAddressBody` and Sales address rows added; singular module id confirmed; supersede banner widened; wording made repository-neutral.

- 2026-12-22 (review round 3 against `main`): Migration & Backward Compatibility section (deprecated GUS helpers with `earliest-removal`, unmapped card, additive context fields, new package and routes) and matching upgrade-note bullet and compliance row; result `identifiers` vs form drafts clarified; create-page `taxId` rows in the UI rule; risk wording; enrichment dependency direction in Q7.

- 2026-12-22 (review round 2 against `main`): D9 "no change" limited to `taxId`-target rows, with the create-page `eu_vat` row following D19 (Delta scenario, preview rule, edge case aligned); explicit `eu_vat` draft trigger (provider `identifierType` plus EU-27 country, not `detectIdentifier`); create-page `taxId` rows follow the Sales rule; distinct `test_fake_vat` fixture for TC-004 (iv); risk wording; market quote glossed; decision sources and review history made upstream-readable.

- 2026-12-22 (review round 1 against `main`): D19 create-page rule made explicit (a legacy `taxId` wins primary, so the VIES row clears `taxId` and adds the draft, labelled as a replacement; not selectable beside another tax draft); Sales split from the edit form (ticked overwrite allowed); TC-004 split into four cases with the identifiers endpoint filter; `applyToCompanyForm` context; reason for not writing `pl_*` types; line fixes; package-root `AGENTS.md`; step 6 hoisting note.

- 2026-12-22 (D19, upstream identifiers model): VIES results become a structured `eu_vat` identifier draft on the CRM create page; elsewhere `taxId` is written only when empty, so no structured or verified primary is replaced by `generic_tax`; D9, the VIES scenario, preview rules, risk row, Q7 (named upstream enrichment contract) and Future work (Polish descriptors, verification) updated; identifiers spec added to `Extends`.

- 2026-12-22 (re-verified against `main` @ `5343279641`): every code reference re-checked and line numbers updated (CrudForm, Sales form, GUS route, module-coupling analyzer, generator, integration runner and discovery, bootstrap, DI container, Dockerfile, template sync, CI workflows, i18n values gate, QA guide, coverage allowlist, integrations probe and health route, customers search); the company create form moved to `companies/create/CreateCompanyForm.tsx`, and its address-recovery mode also hides the `identifiers` group; the identifiers drift bullet now describes the implemented identifiers model, and steps merge to `main`. No design change.
- 2026-12-22 (D18 review round 3, approved): nits applied: `company_lookup` in the GUS integration meta, direct dependency in the upgrade note, identifier-descriptor wording, compliance heading.
- 2026-12-22 (D18 review round 2): stale "all hard dependency" sentence fixed (the probe uses `optionalRequires`, D15); full guard expression in step 4; upgrade-note dependency wording.
- 2026-12-22 (D18 review round 1): the probe uses `optionalRequires: ['company_lookup']` with a guarded `di.ts` (a hard `requires` broke `yarn generate` in standalone integration builds, where `company_lookup` is commented); package scaffolding files and jest mappers listed; upstream identifiers drift noted; Sales flash key named; stale "customers" wording fixed.
- 2026-12-22 (D18, upstream contribution): the feature is for upstream contribution, and upstream's `Enterprise Contribution Guard` (PR #12777, 2026-12-17) blocks new non-test files under `packages/core/src/modules/` from non-core-team authors. The lookup contract, routes (now `/api/company_lookup/providers` and `/api/company_lookup/lookup`), dialog, header widget and tax-ID validators move from customers to a new package `packages/company-lookup` (module `company_lookup`, `requires: ['customers']`). Providers and the probe require `company_lookup`; GUS gets `optionalRequires: ['company_lookup']` and a workspace dependency. TC-002…007 move to the package. Core keeps only edits to existing files (Sales address fix, `buildAddressBody` export) and tests.

- 2026-12-18 (KRS review round 2, approved): nits applied: mapper reads only `danePodmiotu` / `siedzibaIAdres` / `naglowekA` (shareholders also excluded), timeout errors not reported with the URL, REGON optional, region title-cased, NIP hint on `validatePlNip`, default-registry fallback, REGON-as-KRS risk, KRS wording in states and logs.
- 2026-12-18 (KRS review round 1): 204 for struck-off entities mapped to `not_found` (no `closedAt` for KRS); S-only example `0000030897`, both-registers rule; duplicated KRS block removed from Proposed Solution; `isValidNip` source for the NIP hint; preview header line with `summaryIdentifier`; citation and wording fixes.
- 2026-12-18 (KRS): KRS added as a third provider (D17, Q6): package `company-lookup-krs`, `pl_krs` input, P-then-S register lookup, `dzial1`-only mapping, no health check, TC-CRM-LOOKUP-008, steps 9a–9b, different-tax-ID callout, research row, Future work updated (KRS by NIP, RDF).

- 2026-12-17 (round 14, approved): no major or minor findings. Nits applied: `editableFieldIds` computed before the injection context (no dependency cycle), filtering line references, button hidden when no target field is editable.

- 2026-12-17 (round 13):
  - D16 context field is `editableFieldIds` (hidden groups and field-level record access already applied) instead of raw `hiddenGroupIds`, which gave no group→field mapping;
  - stale `readOnly`-only wording updated;
  - the runtime skip guard stays the only probe gate (`requiredEnvVars` not used, because Playwright may not inherit the build flag).

- 2026-12-17 (round 12):
  - D16 adds `hiddenGroupIds` to the injection context, so the preview offers only visible fields (CRM create page recovery mode → address row only);
  - nits: probe `di.ts` pattern stated in step 4, AGENTS.md coverage is advisory, `integration.ts:49-53`.

- 2026-12-17 (round 11):
  - new `AGENTS.md` files for `company-lookup-vies` and the probe instead of growing the coverage allowlist;
  - nits: `validatePlNip` shared by the dialog and the probe, D9 missing prefix means `PL` only for a valid NIP, process-safe VIES and probe `di.ts`, Phase 3 docs wording.

- 2026-12-17 (round 10):
  - `i18n:check-values --baseline` added to per-phase validation, with an allowlist plan for intentionally identical values and named GUS provider keys;
  - nits: POST `isAvailable` throw or timeout → `unavailable`, cached health results noted in the help text, customers `useGuardedMutation` rule cited, fakes always available.

- 2026-12-17 (round 9):
  - VIES health check memoizes `check-status` process-wide, because the integrations health probe runs every 15 min per organization; Risks rows corrected;
  - nits: injection-context wording, `rbacService.userHasAllFeatures`, TC-001 without the probe gate, CZ fixture, GUS `validate` rejects foreign prefixes, Phase 3 bound to the release, `apps/mercato/package.json` and version alignment.

- 2026-12-17 (round 8):
  - runtime `/providers` skip guard as the primary test gate (`dependsOnModules` does not gate on the build flag);
  - TC-CRM-LOOKUP-007 covers `/providers` with the probe in step 4;
  - GUS capability label in all five locales;
  - GUS user guide, README and `apiKey` help text updated in step 11;
  - nits: `canCreateAddress` component test, probe allowlist entry, commented env entries, exports wording, switch label covers Sales, taxId consumers.

- 2026-12-17 (round 7):
  - `test_fake_restricted` and the probe `acl.ts` removed; the missing-feature 404 stays in the step 3 route unit test;
  - the probe ships all five locales;
  - integration tests attached to the steps that introduce their paths;
  - TC-005 no longer asserts read-only hiding (component tests);
  - nits: tax-ID wording, `gus_regon.lookup.regon` key, VIES middle address lines, `hasEnabledModulesRegistry` guard, stale `defineProcessDiRegistrar` note superseded (GUS uses a plain `register`; the probe pattern was revised in round 11), Sales address note in the upgrade fragment, `ci-scope.json` Ask First.

- 2026-12-17 (round 6):
  - `CompanyLookupResult` gains optional `unit`, `closedAt`, `summaryIdentifier` for the result picker;
  - one `not_found` copy for GUS and VIES;
  - stale "shared validators" wording fixed (D14);
  - docs sidebar entry moved to step 12;
  - nits: TC-001 token, orphaned paragraph, `check:module-coupling` and `template:sync` in per-phase validation, D14 rationale, probe i18n, number re-derivation on registry switch, gus-regon `AGENTS.md`.

- 2026-12-17 (round 5):
  - module-coupling gate: `gus_regon` gets `optionalRequires: ['customers']`, a guarded registration, type-only imports and keeps its own `lib/nip.ts`; the probe gets `requires: ['customers']`;
  - the `test_fake_restricted` case runs with an `admin` token;
  - step 4 lists `acl.ts`, `privacy.ts` and all three fakes;
  - the address row needs `customers.activities.manage` (`canCreateAddress`);
  - nits: no `onDataChange` fallback, Sales in TLDR and Overview, route tests in step 3, `dependsOnModules` on the probe, GUS help-text literal, GUS `di.ts` keeps its plain register.

- 2026-12-17 (round 4):
  - Sales address persistence: exported `buildAddressBody` with flash-and-continue, not the recovery hook;
  - VIES package repo wiring (Dockerfile, template-sync mapping, template `package.json`, AGENTS coverage, docs sidebar);
  - file-level import paths under core's `exports` map;
  - TC-001 without the 403 and GUS cases;
  - `test_fake_restricted` for the missing-feature 404;
  - a sibling meta for TC-006;
  - provider-output truncation rule;
  - nits: decision order, line references, Compliance wording, 429 coverage in CI, probe `defineProcessDiRegistrar`, `extension-points.ts` left unchanged (`source` is module-relative), D16 (CrudForm Ask First).

- 2026-12-17 (round 3):
  - D15: fakes move to the test-only `company_lookup_probe` app module (no new env flag, nothing test-only in `customers`);
  - provider `order` with deterministic listing, and the default-choice assertion moved to component tests;
  - corrected rationale for keeping the GUS widget (`@deprecated` `visibility.ts` and CRM mapping);
  - Sales reuses `buildAddressBody` / `useCustomerAddressDraftSubmission`;
  - read-only POST exempt from mutation guards;
  - per-provider timeout and failure isolation in `/providers`;
  - test locations and `dependsOnModules`;
  - `GR` → `EL` and edit-form detection;
  - no tax ID in logs;
  - nits: unregister function, fixture wording, TC-001 403 case dropped, dates refreshed, `pl_regon` and primary deduplication.

- 2026-12-17 (round 2): second fresh review applied:
  - M1: Sales `handleCompanyCreate` gains address persistence (step 5a), and TC-006 asserts the address;
  - M2: POST 404 after listing has its own dialog state, and `not_configured` is limited to provider-reported config gaps;
  - M3: UI tests select test providers explicitly, and state-changing tests run serially and restore state;
  - D14: validators in `customers/lib/taxId`, not `shared`;
  - `gus_regon` keeps `requires: ['integrations']`;
  - event isolation downgraded to defensive hardening with corrected evidence;
  - GUS ordering wording;
  - TC-GUS-005 rewrite;
  - env builder and `keyPrefix` plan details;
  - API check list re-nested;
  - nits: icon `building-2`, Sales in the requirement sentence, `readOnly` = `formReadOnly`, detection order, prefix comparison only when one side lacks it, GUS widget and `visibility.ts` kept on purpose.

- 2026-12-17: fresh independent review (3 major, 6 minor, 1 nit) applied:
  - D13: Sales "New company" dialog in scope (user decision), with a Delta scenario, UI notes, TC-CRM-LOOKUP-006 and the upgrade note;
  - event isolation for nested-dialog `keydown` / `submit` (`CrudForm.tsx:4396`);
  - env-configurable rate limits via `readEndpointRateLimitConfig`, with the 429 integration case gated on `OM_TEST_RATE_LIMIT_MODE`;
  - two typed test providers (`test_fake_nip`, `test_fake_vat`) gated on `OM_TEST_MODE=1`;
  - explicit `detectIdentifier` rule;
  - route check order with features first and a uniform 404;
  - GUS availability through the services, `Promise.race` deadline, and labels for local or closed records;
  - `.env.example` template mirror;
  - GUS status strings in the upgrade note;
  - clarified Frozen-by.

- 2026-12-16: re-review fixes:
  - user rate-limit tier before org tier;
  - TC-CRM-LOOKUP-001 asserts on VIES presence, not an empty list;
  - Compliance BC row without "feature";
  - VIES `isAvailable` defined;
  - button hidden on any non-200;
  - `test_fake` fixtures for `rate_limited` / `not_configured`;
  - D10 release window stated;
  - "All organizations" edge case;
  - Decisions reordered;
  - wording nits.

- 2026-12-16: om-code-review (architecture and consistency) fixes:
  - D9 restated as the format the dialog writes (VIES keeps the prefix), with prefix-insensitive comparison;
  - D11: VIES off by default;
  - D12: no new ACL feature or upgrade action;
  - rate-limit states unified across Delta, API, UI and Edge Cases;
  - open `identifierType`, and `shared` free of provider IDs;
  - `tryResolve` for the rate limiter, a `not_configured` UI state, apply via `setFormValue`, `customers` in GUS `requires`, and an enrichment extension note.

- 2026-12-16: review fixes — ACL upgrade action (reverted later, see D12), CrudForm `readOnly` context, `test_fake` provider for integration tests, provider `validate`, normalized `taxId` (D9), two-tier rate limit, same-release Phases 1+2 (D10), Overview and Compliance sections.

- 2026-12-16: US lookup deferred (user decision); Open Questions resolved; full design, API, UI, risks and phased plan written.
- 2026-12-16: research and code check refreshed against the then-current code (since re-verified against upstream `main`, see 2026-12-22).
- 2026-12-09: skeleton with Open Questions.
