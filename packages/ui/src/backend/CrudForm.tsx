"use client"
import * as React from 'react'
import Link from 'next/link'
import { z } from 'zod'
import { useRouter } from 'next/navigation'
import {
  DndContext,
  closestCenter,
  PointerSensor,
  KeyboardSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type Activators,
} from '@dnd-kit/core'
import type { KeyboardSensorOptions } from '@dnd-kit/core'
import { SortableContext, verticalListSortingStrategy, useSortable, arrayMove } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { DataLoader } from '../primitives/DataLoader'
import { LoadingMessage } from './detail/LoadingMessage'
import { ErrorMessage } from './detail/ErrorMessage'
import { Checkbox } from '../primitives/checkbox'
import { Input } from '../primitives/input'
import { PasswordInput } from '../primitives/password-input'
import { Textarea } from '../primitives/textarea'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../primitives/select'
import { flash } from './FlashMessages'
import { HelpTip } from './HelpTip'
import { FormHeader } from './forms/FormHeader'
import { FormFooter } from './forms/FormFooter'
import { Button } from '../primitives/button'
import { IconButton } from '../primitives/icon-button'
import {
  Check,
  Settings,
  Layers,
  Tag,
  Sparkles,
  Package,
  Shirt,
  Grid,
  ShoppingBag,
  ShoppingCart,
  Store,
  Users,
  Briefcase,
  Building,
  BookOpen,
  Bookmark,
  Camera,
  Car,
  Clock,
  Cloud,
  Compass,
  CreditCard,
  Database,
  Flame,
  Gift,
  Globe,
  Heart,
  Info,
  Key,
  Map as MapIcon,
  Palette,
  Shield,
  Star,
  Truck,
  Zap,
  Coins,
} from 'lucide-react'
import { loadGeneratedFieldRegistrations } from './fields/registry'
import type { CustomFieldDefDto, CustomFieldDefinitionsPayload, CustomFieldsetDto } from './utils/customFieldDefs'
import { isDefVisible } from './utils/customFieldDefs'
import { buildFormFieldsFromCustomFields, buildFormFieldFromCustomFieldDef } from './utils/customFieldForms'
import { useT, useOptionalLocale } from '@open-mercato/shared/lib/i18n/context'
import { TagsInput } from './inputs/TagsInput'
import { ComboboxInput } from './inputs/ComboboxInput'
import { format } from 'date-fns/format'
import { parseISO } from 'date-fns/parseISO'
import type { Locale } from 'date-fns/locale'
import { DateTimePicker } from './inputs/DateTimePicker'
import { TimePicker } from './inputs/TimePicker'
import { DatePicker } from './inputs/DatePicker'
import {
  mapCrudServerErrorToFormErrors,
  normalizeCrudServerError,
  parseServerMessage,
  resolveFieldIssueTranslation,
  type CrudServerFieldIssues,
} from './utils/serverErrors'
import { getCurrentOrganizationScopeVersion, registerOrganizationSwitchGuard } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { withApiResponseObserver, withScopedApiRequestHeaders } from './utils/apiCall'
import { OPTIMISTIC_LOCK_RESPONSE_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { bindCrudFormMutation, createCrudFormSubmitMutations } from './utils/crudFormBoundMutation'
import {
  useCrudFormSectionMutation, type CrudFormBoundMutation, type RunCrudFormSectionMutation,
} from './utils/crudFormSectionMutation'
import { buildOptimisticLockHeader, extractOptimisticLockConflict } from './utils/optimisticLock'
import { surfaceRecordConflict } from './conflicts'
import { createErrorRevealAttempt, useRevealError } from './utils/useRevealError'
import type { CustomFieldDefLike } from '@open-mercato/shared/modules/entities/validation'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '../primitives/dialog'
import { FieldDefinitionsManager, type FieldDefinitionsManagerHandle } from './custom-fields/FieldDefinitionsManager'
import { registerPopStateGuard } from './unsavedNavigationGuard'
import { useConfirmDialog } from './confirm-dialog'
import { useInjectionSpotEvents, InjectionSpot, useInjectionWidgets } from './injection/InjectionSpot'
import { dispatchBackendMutationError } from './injection/mutationEvents'
import { VersionHistoryAction } from './version-history/VersionHistoryAction'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { parseLocaleDecimal, parseLocaleNumber, resolveLocaleNumberSeparators } from '@open-mercato/shared/lib/number'
import { addDecimals, decimalToString, isDecimalInput } from '@open-mercato/shared/lib/decimal'
import { cn, isRecord } from '@open-mercato/shared/lib/utils'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { useInjectionDataWidgets } from './injection/useInjectionDataWidgets'
import { mergeInjectionEventParticipants } from './injection/injectionEventParticipants'
import { useRegisteredComponent } from './injection/useRegisteredComponent'
import { selectCrudFormSectionLedgerHost, type CrudFormSectionIdentityProps } from './injection/crud-form-section-identity'
import { useCrudFormSectionLedger } from './injection/crud-form-section-ledger'
import { CrudFormSectionPolicyBoundary, CrudFormSectionPolicyError, CrudFormSectionBody, applyCrudFormSectionLayout, renderCrudFormSectionGroupComponent } from './injection/CrudFormSectionPolicyBoundary'
import type { ResolvedCrudFormSectionPolicy } from './injection/useResolvedCrudFormSections'
import { projectCrudFormSectionCustomFields, readCrudFormSectionCustomFieldValue, type CrudFormSectionCustomFieldDefinitionSets } from './injection/crud-form-section-custom-fields'
import { projectCrudFormSectionSubmission } from './injection/crud-form-section-submission'
import type {
  CrudFormSectionCompositionValidator, CrudFormSectionRuntime, CrudFormSectionValues,
} from './injection/crud-form-section-runtime'
import { isResponseEnricherNamespace } from '@open-mercato/shared/lib/crud/response-enricher-namespaces'
import { CollapsibleGroup, type CollapsibleGroupHandle } from './crud/CollapsibleGroup'
import { SortableGroupHandleProvider, type SortableGroupHandleProps } from './crud/SortableGroupHandle'
import { useGroupOrder } from './crud/useGroupOrder'
import { areOptionListsEqual, useCrudFieldPresentation } from './crud/field-presentation'
import { InjectedField } from './injection/InjectedField'
import type { InjectionFieldDefinition, FieldContext, FieldVisibilityRule } from '@open-mercato/shared/modules/widgets/injection'
import { readByDotPath, readInitialCustomFieldValue, readRenderedFieldValue, isProtoPollutingKey, writeByDotPath } from './crud/form-field-paths'
import { placeInjectedFieldsInGroups, type InjectedFieldWidgetPlacement } from './crud/injectedFieldGroups'
import { evaluateInjectedVisibility, evaluateVisibilityRule } from './injection/visibility-utils'
import { ComponentReplacementHandles, crudFormSectionScope } from '@open-mercato/shared/modules/widgets/component-registry'
import { crudFormExtensionSpotId, extensionSpotChildId } from '@open-mercato/shared/modules/widgets/extension-points'
import { RichEditor, type RichEditorLabels } from '../primitives/rich-editor'
import MarkdownField from './inputs/MarkdownField'
import { Alert, AlertDescription } from '../primitives/alert'
import { readRecordAccessMeta } from './access/useRecordAccess'
import {
  applyRecordAccessToField,
  applyRecordAccessToFields,
  applyRecordAccessToGroups,
  collectRestrictedFieldIds,
  isLockedFieldAccessLevel,
  omitRecordAccessRestrictedValues,
  isRestrictedIssuePath,
  parseOmittingRestrictedFields,
} from './access/crudFormAccess'
import { FieldAccessLockIcon } from './access/FieldAccessLockIcon'
import { RECORD_ACCESS_META_KEY, type FieldAccessLevel } from '@open-mercato/shared/lib/access/types'

// Stable empty options array to avoid creating a new [] every render
const logger = createLogger('ui').child({ component: 'CrudForm' })

function hasInvalidNumericValue(field: CrudField, value: unknown): boolean {
  if (field.type !== 'number' && field.type !== 'decimal') return false
  if (value === undefined || value === null || value === '') return false
  return (typeof value !== 'string' && typeof value !== 'number') || !isDecimalInput(value)
}

const EMPTY_OPTIONS: CrudFieldOption[] = []

// Sentinel for the optional-Select clear affordance. Radix Select forbids
// empty-string item values, so we use a stable non-empty token that maps to
// `undefined` in the change handler.
const SELECT_CLEAR_SENTINEL = '__crudform_select_clear__'
const FOCUSABLE_SELECTOR =
  '[data-crud-focus-target], input:not([type="hidden"]):not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
const CRUDFORM_EXTENDED_EVENTS_ENABLED = parseBooleanWithDefault(
  process.env.NEXT_PUBLIC_OM_CRUDFORM_EXTENDED_EVENTS_ENABLED,
  true,
)

function evaluateFieldVisibility(
  visibleWhen: CrudFieldBase['visibleWhen'],
  values: Record<string, unknown>,
): boolean {
  if (!visibleWhen) return true
  return 'operator' in visibleWhen ? evaluateVisibilityRule(visibleWhen, values) : values[visibleWhen.field] === visibleWhen.equals
}

function isVerticalScrollContainer(element: Element): boolean {
  const { overflowY } = window.getComputedStyle(element)
  return overflowY === 'auto' || overflowY === 'scroll'
}

function isScrolledByPaddedDialog(root: HTMLElement, dialog: HTMLElement): boolean {
  for (let node: HTMLElement | null = root; node && node !== dialog; node = node.parentElement) {
    if (isVerticalScrollContainer(node)) return false
  }
  if (!isVerticalScrollContainer(dialog)) return false
  return Number.parseFloat(window.getComputedStyle(dialog).paddingBottom) > 0
}

function isFormControlTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).tagName !== 'string') return false
  const el = target as HTMLElement
  const tag = el.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (el.isContentEditable) return true
  return false
}

function resolveActivatorEventTarget(event: React.SyntheticEvent | Event): EventTarget | null {
  const native = (event as React.SyntheticEvent).nativeEvent
  if (native && typeof (native as Event).target !== 'undefined') return (native as Event).target
  return (event as Event).target ?? null
}

class GuardedKeyboardSensor extends KeyboardSensor {
  static activators: Activators<KeyboardSensorOptions> = KeyboardSensor.activators.map((activator) => ({
    eventName: activator.eventName,
    handler: (event, options, context) => {
      if (isFormControlTarget(resolveActivatorEventTarget(event))) return false
      return activator.handler(event, options, context)
    },
  }))
}

function resolveInternalNavigationTarget(target: string | URL | null | undefined): string | null {
  if (typeof window === 'undefined' || target == null) return null
  try {
    const url = target instanceof URL ? target : new URL(target, window.location.origin)
    if (url.origin !== window.location.origin) return null
    const currentPath = `${window.location.pathname}${window.location.search}`
    const nextPath = `${url.pathname}${url.search}`
    if (nextPath === currentPath) return null
    return `${url.pathname}${url.search}${url.hash}`
  } catch {
    return null
  }
}

type NavigationApiLike = EventTarget & { currentEntry?: { index?: number } | null }

function readNavigationApi(): NavigationApiLike | null {
  if (typeof window === 'undefined') return null
  const candidate = (window as Window & { navigation?: unknown }).navigation
  if (!candidate || typeof (candidate as EventTarget).addEventListener !== 'function') return null
  return candidate as NavigationApiLike
}

function readTraverseDelta(event: Event, navigationApi: NavigationApiLike | null): number | null {
  const { navigationType, destination } = event as Event & {
    navigationType?: string
    destination?: { index?: number; sameDocument?: boolean }
  }
  if (navigationType !== 'traverse' || !destination || destination.sameDocument === false) return null
  const sourceIndex = navigationApi?.currentEntry?.index
  const destinationIndex = destination.index
  if (typeof sourceIndex !== 'number' || typeof destinationIndex !== 'number') return null
  if (sourceIndex < 0 || destinationIndex < 0) return null
  return destinationIndex - sourceIndex
}

function buildResolvedEntityIdsKey(entityId?: string, entityIds?: string[]): string {
  const dedup = new Set<string>()
  const list: string[] = []

  if (Array.isArray(entityIds) && entityIds.length) {
    entityIds.forEach((id) => {
      const trimmed = typeof id === 'string' ? id.trim() : ''
      if (!trimmed || dedup.has(trimmed)) return
      dedup.add(trimmed)
      list.push(trimmed)
    })
  } else if (typeof entityId === 'string' && entityId.trim().length > 0) {
    list.push(entityId.trim())
  }

  return list.join('\0')
}

export type CrudFieldBase = {
  id: string
  label: string
  labelKey?: string
  placeholder?: string
  description?: React.ReactNode // inline field-level help
  /**
   * Longer explanation behind a "?" next to the label, for a field whose name does not give away
   * what it does. Both strings must arrive translated.
   *
   * Distinct from `description`, which stays a short always-visible hint under the control — a field
   * can carry both. Moving existing `description` text behind the "?" would change the look of every
   * form already using it, so this is additive instead.
   */
  help?: { title: string; body: React.ReactNode }
  required?: boolean
  /**
   * Simple conditional visibility for base fields.
   * When not satisfied, the field is not rendered and is excluded from blur validation.
   */
  visibleWhen?: { field: string; equals: string | number | boolean } | FieldVisibilityRule
  layout?: 'full' | 'half' | 'third'
  disabled?: boolean
  readOnly?: boolean
  defaultValue?: unknown
}

export type CrudFieldOption = { value: string; label: string; labelKey?: string }

export type CrudBuiltinField = CrudFieldBase & {
  type:
    | 'text'
    | 'password'
    | 'textarea'
    | 'checkbox'
    | 'select'
    | 'number'
    | 'decimal'
    | 'date'
    | 'datepicker'
    | 'datetime-local'
    | 'datetime'
    | 'time'
    | 'tags'
    | 'richtext'
    | 'relation'
    | 'combobox'
  placeholder?: string
  options?: CrudFieldOption[]
  multiple?: boolean
  listbox?: boolean
  // for relation/select style fields; if provided, options are loaded on mount
  loadOptions?: (query?: string) => Promise<CrudFieldOption[]>
  // when type === 'richtext', choose editor implementation
  editor?: 'simple' | 'uiw' | 'html'
  // for text fields; provides datalist suggestions while allowing free-text input
  suggestions?: string[]
  autoComplete?: React.ComponentProps<'input'>['autoComplete']
  // for combobox fields; allow custom values or restrict to suggestions only
  allowCustomValues?: boolean
  // for combobox fields; hydrate the option map up front so a pre-selected value
  // (typically an FK whose row is not on the first page of `loadOptions`) renders
  // its label without requiring the user to focus the field
  seedOptions?: CrudFieldOption[]
  // for combobox fields; resolve a pre-selected value to its display label when it
  // is not covered by `options`/`seedOptions`/`loadOptions` results (may be async)
  resolveLabel?: (value: string) => string | Promise<string>
  // for text/textarea fields; HTML maxLength + (textarea only) char counter when showCount=true
  maxLength?: number
  // for textarea fields; show character counter (requires maxLength)
  showCount?: boolean
  // for textarea fields; min height in rows
  rows?: number
  // for datetime/time fields
  minuteStep?: number
  minDate?: Date
  maxDate?: Date
  displayFormat?: string
  closeOnSelect?: boolean
  locale?: Locale
  parseValue?: (raw: string, locale?: string) => number | string | undefined
}

export type CrudCustomFieldRenderProps = {
  id: string
  // DOM id of the field's visible label. A custom field renders its own control,
  // so the wrapper cannot target it with `htmlFor`; pass this as `aria-labelledby`
  // to name the control. Undefined when the field has no visible label.
  labelId?: string
  value: unknown
  error?: string
  autoFocus?: boolean
  disabled?: boolean
  values?: Record<string, unknown>
  setValue: (value: unknown) => void
  // Optional helper to update other form values from within a custom field
  setFormValue?: (id: string, value: unknown) => void
  // Optional context for advanced custom inputs
  entityId?: string
  recordId?: string
}

export type CrudCustomField = CrudFieldBase & {
  type: 'custom'
  component: (props: CrudCustomFieldRenderProps) => React.ReactNode
  rendersOwnError?: boolean
}

export type CrudField = CrudBuiltinField | CrudCustomField

type CrudFormValues<TValues extends Record<string, unknown>> = CrudFormSectionValues<TValues>

export type CrudFormSubmitResult = {
  resourceId?: string
}

export type CrudFormSubmitContext<TSectionPayload extends Record<string, unknown> = Record<string, unknown>> = {
  injectedFields?: Readonly<Record<string, unknown>>
  sectionPayload?: Readonly<Partial<TSectionPayload>>
  mutation?: CrudFormBoundMutation
  mutationFor?: (updatedAt: string | null | undefined) => CrudFormBoundMutation
  submitter?: {
    id?: string
    name?: string
    value?: string
    dataset: Record<string, string>
  }
}

export type CrudFormDeleteContext = { mutation: CrudFormBoundMutation }

export type CrudFormProps<
  TValues extends Record<string, unknown>,
  TSectionPayload extends Record<string, unknown> = Record<string, unknown>,
> = CrudFormSectionIdentityProps & {
  schema?: z.ZodType<TValues>
  fields: CrudField[]
  initialValues?: Partial<TValues>
  /**
   * When true, suppresses the form's mount-time autofocus entirely.
   * Hosts can keep this enabled while async record data is still loading, then
   * flip it off once the initial values are ready to let the first field gain focus.
   */
  disableInitialFocus?: boolean
  submitLabel?: string
  submitIcon?: React.ComponentType<{ className?: string }>
  formId?: string
  customFieldsLoadingMessage?: string
  cancelHref?: string
  successRedirect?: string | ((values: TValues, result: void | CrudFormSubmitResult) => string | undefined)
  deleteRedirect?: string
  onSubmit?: (values: TValues, context?: CrudFormSubmitContext<TSectionPayload>) => Promise<void | CrudFormSubmitResult> | void | CrudFormSubmitResult
  onSubmitSuccess?: (values: TValues, result: void | CrudFormSubmitResult) => Promise<void> | void
  onDelete?: (context?: CrudFormDeleteContext) => Promise<void> | void
  /** Pass request-local write clients to ordinary submit and delete callbacks. */
  requestLocalMutations?: boolean
  /** Expose visible widget-only fields separately from the native submit payload. */
  includeInjectedFieldsInSubmitContext?: boolean
  // When true, shows Delete button whenever onDelete is provided, even without an id
  deleteVisible?: boolean
  /**
   * OSS opt-in optimistic locking (spec: .ai/specs/implemented/2026-05-25-oss-optimistic-locking.md).
   *
   * When set to a non-empty ISO-8601 string (typically `record.updatedAt`
   * from the API response), the form auto-injects the
   * `x-om-ext-optimistic-lock-expected-updated-at` extension header on
   * every PUT / PATCH / DELETE issued through the underlying `onSubmit` /
   * `onDelete` callbacks (via `withScopedApiRequestHeaders`). When the
   * server-side guard is opted in for the resource and the timestamp is
   * stale, the API responds with a structured 409 conflict body.
   *
   * Strictly additive: when the prop is absent / null / empty, the form
   * behaves exactly as before (no header injected).
   */
  optimisticLockUpdatedAt?: string | null
  /**
   * Opt out of optimistic locking entirely for this form. When `true`, the
   * extension header is never attached, regardless of `optimisticLockUpdatedAt`
   * or the value auto-derived from `initialValues.updatedAt`. Use for forms
   * whose locking is owned elsewhere (e.g. sales document sub-resources guarded
   * at the command layer against the parent aggregate) or for entities without
   * an `updated_at` column.
   */
  disableOptimisticLock?: boolean
  // Legacy field-only grid toggle. Use `groups` for advanced layout.
  twoColumn?: boolean
  title?: string
  /** Semantic level for the form title. Defaults to 2 for section-level compatibility. */
  titleHeadingLevel?: 1 | 2
  backHref?: string
  // Optional extra action buttons rendered next to Delete/Cancel/Save
  // Useful for custom links like "Show Records" etc.
  extraActions?: React.ReactNode
  /** When provided, shows a Version History clock icon in the header that opens a side panel. */
  versionHistory?: {
    resourceKind: string
    resourceId: string
    canUndoRedo?: boolean
    autoCheckAcl?: boolean
  }
  // When provided, CrudForm will fetch custom field definitions and append
  // form-editable custom fields automatically to the provided `fields`.
  entityId?: string
  entityIds?: string[]
  resourceKind?: string
  sectionDescriptors?: readonly CrudFormSectionRuntime<CrudFormValues<TValues>, TSectionPayload>[]
  compositionValidator?: CrudFormSectionCompositionValidator<CrudFormValues<TValues>, TSectionPayload>
  sectionCustomFieldDefinitionSets?: CrudFormSectionCustomFieldDefinitionSets
  injectionGroupAliases?: Readonly<Record<string, string>>
  // Optional grouped layout rendered in two responsive columns (1 on mobile).
  groups?: CrudFormGroup[]
  /**
   * Hide the groups whose `CrudFormGroup.id` appears in this list, so a host can
   * omit built-in cards without rebuilding the whole `groups` array.
   *
   * Presentation-only: hidden groups are removed before layout, so they reserve
   * no column space and contribute no header, sortable entry, collapsible state
   * or validation focus target. Fields that live only in a hidden group keep
   * their current values and are still submitted unchanged — hiding a group
   * never clears data. A `required` field that lives only in a hidden group is
   * skipped by the built-in required check (mirroring `visibleWhen`), but a
   * host-supplied zod `schema` is NOT bypassed: do not hide a group whose
   * fields the schema requires unless defaults supply them.
   *
   * Hiding an injection widget's card (`widget:<widgetId>`) hides the card only —
   * the widget's handlers belong to the spot, not to its card, so `onBeforeSave`
   * and `transformFormData` still run and its fields stay required. Do not hide a
   * widget group that gates saving; disable the widget instead.
   *
   * A user's persisted group order is preserved across hiding: a hidden group
   * keeps its saved position and returns to it once it is shown again.
   *
   * Ids that match no declared group are ignored (dev-only warning). Strictly
   * additive: when the prop is absent or empty the form behaves exactly as
   * before.
   */
  hiddenGroupIds?: readonly string[]
  // Loading state for the entire form (e.g., when loading record data)
  isLoading?: boolean
  loadingMessage?: string
  // User-defined entity mode: all fields are custom, use bare keys (no cf_)
  customEntity?: boolean
  // Embedded mode hides outer chrome; useful for inline sections
  embedded?: boolean
  // Hide the footer action bar (Save/Cancel/Delete) when embedding in a custom layout
  hideFooterActions?: boolean
  /**
   * Vertical rhythm of the form body.
   *
   * `default` is the page-width layout every existing host renders today and is
   * unchanged byte-for-byte. `compact` tightens the between-group and
   * between-field spacing and the group-card padding for narrow hosts — a docked
   * inspector rail, a side panel — where the page rhythm reads as airy and costs
   * the host a third of its column. It changes SPACING only: no label, helper
   * text, control size or copy differs between the two.
   */
  density?: 'default' | 'compact'
  /**
   * Opt-in: track dirty state even when `embedded` is true, AND enable the form's built-in
   * navigation protection (beforeunload, link-click intercept, pushState/replaceState/popstate).
   *
   * Default: false — preserves pre-existing behavior where embedded forms do not maintain
   * internal unsaved-changes state and leave navigation guarding to the parent page.
   *
   * When enabled, the parent may also subscribe to dirty transitions via `onDirtyChange` to
   * mirror the state in its own UI (disabled save button, header indicators, etc.).
   */
  trackDirtyWhenEmbedded?: boolean
  onDirtyChange?: (dirty: boolean) => void
  // Optional custom content injected between the header actions and the form body
  contentHeader?: React.ReactNode
  readOnly?: boolean
  readOnlyOverlay?: React.ReactNode
  /**
   * Controls how a read-only form presents its body:
   * - `'overlay'` (default): dim/blur body under `readOnlyOverlay`.
   * - `'fields'`: keep fields visible and disable their controls without an overlay.
   * - `'readable'`: show `readOnlyOverlay` above the body, render visible built-in
   *   `text` and `textarea` values as selectable wrapping text, and keep all other
   *   controls/custom surfaces disabled or inert.
   */
  readOnlyDisplay?: 'fields' | 'overlay' | 'readable'
  // Optional mapping of entityId -> form value key storing the selected fieldset code
  customFieldsetBindings?: Record<string, { valueKey: string }>
  resolveCustomFieldText?: (text: string, context: { entityId: string; path: string }) => string
  /**
   * How the custom-fields "Manage fields" affordance behaves:
   * - 'inline' (default) — opens the embedded fieldset quick-editor dialog.
   * - 'page' — navigates straight to the full custom-fields editor page in a
   *   new tab. Use for end-user dialogs (e.g. the calendar event editor) where
   *   the nested admin quick-editor is out of place.
   * - 'hidden' — hides custom-field management controls.
   */
  customFieldsManageMode?: 'inline' | 'page' | 'hidden'
  // Optional injection spot ID for widget injection
  injectionSpotId?: string
  /**
   * One prior injection spot ID whose header, body (stack/group), and field
   * (`:fields`) widgets are dual-published alongside `injectionSpotId` — a
   * compatibility bridge for a host that changed its declared spot id, so a
   * widget still targeting the old id keeps rendering. See
   * BACKWARD_COMPATIBILITY.md §6 for the deprecation protocol this supports.
   *
   * Body, group, and `:fields` widgets are deduped by id (`mergeByKey`), so a
   * widget registered on both `injectionSpotId` and `legacyInjectionSpotId`
   * renders once. The header is the exception: it renders through two
   * independent `<InjectionSpot>` elements (not the merged list), so a widget
   * registered on both header spots renders twice.
   */
  legacyInjectionSpotId?: string
  replacementHandle?: string
  // Enable collapsible group headers with localStorage persistence.
  // Pass `true` to enable with auto-generated pageType, or `{ pageType }` for explicit key.
  collapsibleGroups?: boolean | { pageType: string; chevronPosition?: 'left' | 'right' }
  /**
   * Enable drag-and-drop reordering of groups with localStorage persistence.
   * NOTE: Only column-1 groups are sortable. Column-2 (sidebar) groups are fixed
   * by design and always render in their declared order.
   */
  sortableGroups?: boolean | { pageType: string }
  // Lets the host page allow specific internal navigation targets to bypass
  // the unsaved-changes guard (e.g. navigating between sub-pages of the same record).
  // The function receives the resolved internal target (`pathname + search + hash`).
  shouldBypassUnsavedChangesGuard?: (target: string) => boolean
}

// Group-level custom component context
export type CrudFormGroupComponentProps = {
  values: Record<string, unknown>
  setValue: (id: string, v: unknown) => void
  errors: Record<string, string>
  runSectionMutation?: RunCrudFormSectionMutation
  /**
   * Field ids that active injection widgets declare as required (e.g. the SEO
   * helper). Custom group components that render their own labels can use this
   * to show a required marker that appears/disappears with the widget.
   */
  requiredFieldIds?: ReadonlySet<string>
  injectedFields?: React.ReactNode
}

// Special group kind for automatic Custom Fields section
export type CrudFormGroup = {
  id: string
  title?: string
  column?: 1 | 2
  description?: string
  // Either list field ids, inline field configs, or mix of both
  fields?: (CrudField | string)[]
  // Inject a custom component into the group card
  component?: (ctx: CrudFormGroupComponentProps) => React.ReactNode
  // When kind === 'customFields', the group renders form-editable custom fields
  kind?: 'customFields'
  // Keys omitted from the legacy custom-fields group; a section policy's ownership decides instead
  hiddenCustomFieldKeys?: readonly string[]
  // When true, render component output inline without wrapping group chrome
  bare?: boolean
}

// Appends `legacy` entries not already present in `primary` (by `keyOf`), so a
// `legacyInjectionSpotId` bridge never renders the same widget twice when it is
// registered on both the primary and the legacy spot.
function mergeByKey<T>(primary: T[], legacy: T[], keyOf: (item: T) => string): T[] {
  if (!legacy.length) return primary
  const seen = new Set(primary.map(keyOf))
  const extra = legacy.filter((item) => !seen.has(keyOf(item)))
  return extra.length ? [...primary, ...extra] : primary
}

// Shared empty set so forms that pass no `hiddenGroupIds` keep a stable identity
// across renders and never invalidate the memos that depend on it.
const EMPTY_HIDDEN_GROUP_IDS: ReadonlySet<string> = new Set<string>()

// Collapse flat dot-path keys (e.g. `metadata.category`) declared as base form
// fields into the nested object the schema expects (`{ metadata: { category } }`).
// The flat keys are preserved alongside the nested projection so that forms whose
// schema declares the flat keys directly keep working — CrudForm's non-strict
// schema.safeParse retains whichever representation the schema declares and strips
// the other. See issue #2503 ("Latent framework gap").
function collapseDotPathFields(
  source: Record<string, unknown>,
  dotPathFieldIds: ReadonlySet<string>,
): Record<string, unknown> {
  if (!dotPathFieldIds.size) return source
  let result: Record<string, unknown> | null = null
  for (const fieldId of dotPathFieldIds) {
    if (!Object.prototype.hasOwnProperty.call(source, fieldId)) continue
    if (!result) result = { ...source }
    writeByDotPath(result, fieldId, source[fieldId])
  }
  return result ?? source
}

function serializeIssuePath(path: ReadonlyArray<string | number | symbol>): string | null {
  if (!Array.isArray(path) || path.length === 0) return null
  const segments = path
    .map((segment) => {
      if (typeof segment === 'string' || typeof segment === 'number') {
        const normalized = String(segment).trim()
        return normalized.length > 0 ? normalized : null
      }
      return null
    })
    .filter((segment): segment is string => segment !== null)
  return segments.length > 0 ? segments.join('.') : null
}

function collectSchemaFieldIssues(issues: readonly z.ZodIssue[]): CrudServerFieldIssues | undefined {
  const { fieldIssues } = normalizeCrudServerError({
    details: issues.map((issue) => ({ ...issue, path: [serializeIssuePath(issue.path)] })),
  })
  if (!fieldIssues) return undefined
  return Object.fromEntries(Object.entries(fieldIssues).filter(([, issue]) => {
    if (issue.code === 'too_big') return issue.params?.maximum !== undefined
    if (issue.code === 'too_small') return issue.params?.minimum !== undefined
    return true
  }))
}

function normalizeDirtySnapshotValue(value: unknown): unknown {
  if (value === undefined || value === null || value === '') return undefined
  if (Array.isArray(value)) {
    const normalized = value
      .map((entry) => normalizeDirtySnapshotValue(entry))
      .filter((entry) => entry !== undefined)
    return normalized.length ? normalized : undefined
  }
  if (typeof value !== 'object') return value

  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return value

  const normalized: Record<string, unknown> = {}
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const nextValue = normalizeDirtySnapshotValue(record[key])
    if (nextValue !== undefined) normalized[key] = nextValue
  }
  return Object.keys(normalized).length ? normalized : undefined
}

function readUninitializedCustomFieldValues(
  definitions: readonly CustomFieldDefDto[],
  values: Record<string, unknown>,
  bareIds: boolean,
  editedFieldIds: ReadonlySet<string>,
): Record<string, unknown> {
  const initial: Record<string, unknown> = {}
  for (const { key, defaultValue } of definitions) {
    const fieldId = bareIds ? key : `cf_${key}`
    if (values[fieldId] !== undefined || editedFieldIds.has(fieldId)) continue
    const supplied = readInitialCustomFieldValue(values, key)
    if (supplied !== undefined) initial[fieldId] = supplied
    else if (defaultValue != null) initial[fieldId] = defaultValue
  }
  return initial
}

function createDirtySnapshot(source: Record<string, unknown>): string {
  return JSON.stringify(normalizeDirtySnapshotValue(source) ?? {})
}

function createDirtyValueSnapshot(value: unknown): string {
  return JSON.stringify(normalizeDirtySnapshotValue(value) ?? null)
}

const FIELDSET_ICON_COMPONENTS: Record<string, React.ComponentType<{ className?: string }>> = {
  layers: Layers,
  tag: Tag,
  sparkles: Sparkles,
  package: Package,
  shirt: Shirt,
  grid: Grid,
  shoppingBag: ShoppingBag,
  shoppingCart: ShoppingCart,
  store: Store,
  users: Users,
  briefcase: Briefcase,
  building: Building,
  bookOpen: BookOpen,
  bookmark: Bookmark,
  camera: Camera,
  car: Car,
  clock: Clock,
  cloud: Cloud,
  compass: Compass,
  creditCard: CreditCard,
  database: Database,
  flame: Flame,
  gift: Gift,
  globe: Globe,
  heart: Heart,
  key: Key,
  map: MapIcon,
  palette: Palette,
  shield: Shield,
  star: Star,
  truck: Truck,
  zap: Zap,
  coins: Coins,
}

type CustomFieldGroupLayout = {
  code: string | null
  label?: string
  hint?: string
  fields: CrudField[]
}

type CustomFieldSectionLayout = {
  entityId: string
  fieldsetCode: string | null
  fieldset?: CustomFieldsetDto
  title: string
  description?: string
  groups: CustomFieldGroupLayout[]
}

type CustomFieldEntityLayout = {
  entityId: string
  sections: CustomFieldSectionLayout[]
  availableFieldsets: CustomFieldsetDto[]
  singleFieldsetPerRecord: boolean
  hasFieldsets: boolean
  activeFieldset: string | null
}

class FieldDefinitionsManagerErrorBoundary extends React.Component<
  { children: React.ReactNode; onClose: () => void; unavailableMessage: string },
  { hasError: boolean }
> {
  constructor(props: { children: React.ReactNode; onClose: () => void; unavailableMessage: string }) {
    super(props)
    this.state = { hasError: false }
  }
  static getDerivedStateFromError() {
    return { hasError: true }
  }
  render() {
    if (this.state.hasError) {
      return (
        <div className="flex flex-col items-center justify-center gap-3 p-6 text-sm text-muted-foreground">
          <p>{this.props.unavailableMessage}</p>
          <Button type="button" variant="outline" size="sm" onClick={this.props.onClose}>
            Close
          </Button>
        </div>
      )
    }
    return this.props.children
  }
}

function SortableGroupItem({ id, children, disabled }: { id: string; children: React.ReactNode; disabled?: boolean }) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id, disabled })
  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
    position: 'relative' as const,
  }
  const handleProps = React.useMemo<SortableGroupHandleProps>(() => ({
    ref: setActivatorNodeRef,
    attributes: attributes as unknown as Record<string, unknown>,
    listeners: listeners as unknown as Record<string, unknown> | undefined,
    isDragging,
    disabled: !!disabled,
  }), [setActivatorNodeRef, attributes, listeners, isDragging, disabled])
  return (
    <div ref={setNodeRef} style={style}>
      <SortableGroupHandleProvider value={handleProps}>{children}</SortableGroupHandleProvider>
    </div>
  )
}

export function CrudForm<
  TValues extends Record<string, unknown>,
  TSectionPayload extends Record<string, unknown> = Record<string, unknown>,
>(props: CrudFormProps<TValues, TSectionPayload>) {
  const ledger = useCrudFormSectionLedger()
  if (!ledger?.hosts.length) return <LegacyCrudForm {...props} />
  const entityId = buildResolvedEntityIdsKey(props.entityId, props.entityIds).split('\0')[0].replace(/[:]+/g, '.')
  const spot = props.injectionSpotId || (entityId ? crudFormExtensionSpotId(entityId) : undefined)
  const hostId = selectCrudFormSectionLedgerHost(ledger, spot, props)
  if (!hostId || !spot) return <LegacyCrudForm {...props} />
  const formHandle = props.replacementHandle ?? ComponentReplacementHandles.crudForm(entityId || 'unknown')
  return (
    <CrudFormSectionPolicyBoundary ledger={ledger} hostId={hostId} formHandle={formHandle} spot={spot} props={props}>
      {(policy) => <CrudFormImpl {...props} {...applyCrudFormSectionLayout(props.fields, policy)} acceptedSectionPolicy={policy} />}
    </CrudFormSectionPolicyBoundary>
  )
}

function LegacyCrudForm<TValues extends Record<string, unknown>, TSectionPayload extends Record<string, unknown>>(
  props: CrudFormProps<TValues, TSectionPayload>,
) {
  const entityKey = buildResolvedEntityIdsKey(props.entityId, props.entityIds)
  const primaryEntityId = entityKey.split('\0')[0]
  const [handle] = React.useState(() => props.replacementHandle
    ?? ComponentReplacementHandles.crudForm(primaryEntityId ? primaryEntityId.replace(/[:]+/g, '.') : 'unknown'))
  const Resolved = useRegisteredComponent<CrudFormProps<TValues, TSectionPayload>>(
    handle,
    CrudFormImpl<TValues, TSectionPayload>,
  )
  return <Resolved {...props} />
}

function CrudFormImpl<
  TValues extends Record<string, unknown>,
  TSectionPayload extends Record<string, unknown>,
>({
  schema,
  fields: fieldsProp,
  initialValues,
  disableInitialFocus = false,
  submitLabel,
  submitIcon,
  formId: providedFormId,
  customFieldsLoadingMessage,
  cancelHref,
  successRedirect,
  deleteRedirect,
  onSubmit,
  onSubmitSuccess,
  onDelete,
  requestLocalMutations = false,
  includeInjectedFieldsInSubmitContext = false,
  deleteVisible,
  optimisticLockUpdatedAt,
  disableOptimisticLock = false,
  twoColumn = false,
  title,
  titleHeadingLevel = 2,
  backHref,
  entityId,
  entityIds,
  resourceKind,
  resourceId,
  injectionGroupAliases,
  groups: groupsProp,
  hiddenGroupIds,
  isLoading = false,
  loadingMessage,
  customEntity = false,
  embedded = false,
  density = 'default',
  hideFooterActions = false,
  trackDirtyWhenEmbedded = false,
  onDirtyChange,
  extraActions,
  versionHistory,
  contentHeader: contentHeaderProp,
  readOnly: readOnlyProp = false,
  readOnlyOverlay,
  readOnlyDisplay: readOnlyDisplayProp = 'overlay',
  customFieldsetBindings,
  resolveCustomFieldText,
  customFieldsManageMode = 'inline',
  injectionSpotId,
  legacyInjectionSpotId,
  replacementHandle,
  collapsibleGroups,
  sortableGroups,
  shouldBypassUnsavedChangesGuard,
  acceptedSectionPolicy,
  compositionValidator,
  sectionCustomFieldDefinitionSets,
}: CrudFormProps<TValues, TSectionPayload> & {
  acceptedSectionPolicy?: ResolvedCrudFormSectionPolicy<CrudFormValues<TValues>, TSectionPayload>
}) {
  // Ensure module field components are registered (client-side)
  React.useEffect(() => { loadGeneratedFieldRegistrations().catch(() => {}) }, [])
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const router = useRouter()
  const t = useT()
  const resolvedSubmitLabel = submitLabel ?? t('ui.forms.actions.save')
  const resolvedLoadingMessage = loadingMessage ?? t('ui.forms.loading')
  const resolvedCustomFieldsLoadingMessage = customFieldsLoadingMessage ?? resolvedLoadingMessage
  const cancelLabel = t('ui.forms.actions.cancel')
  const deleteLabel = t('ui.forms.actions.delete')
  const savingLabel = t('ui.forms.status.saving')
  const backLabel = t('ui.navigation.back')
  const customFieldsLabel = t('entities.customFields.title')
  const fieldsetSelectorLabel = t('entities.customFields.fieldsetSelectorLabel', 'Fieldset')
  const emptyFieldsetMessage = t('entities.customFields.emptyFieldset', 'No fields defined for this fieldset.')
  const defaultFieldsetLabel = t('entities.customFields.defaultFieldset', 'Default')
  const manageFieldsetLabel = t('entities.customFields.manageFieldset', 'Manage fields')
  const fieldsetDialogTitle = t('entities.customFields.manageDialogTitle', 'Edit custom fields')
  const fieldsetDialogUnavailable = t('entities.customFields.manageDialogUnavailable', 'Field definitions page is unavailable.')
  const hasVersionHistory = Boolean(versionHistory?.resourceKind)
  const deleteConfirmMessage = hasVersionHistory
    ? t('ui.forms.confirmDeleteWithUndo', 'Delete this record? You can restore it using version history.')
    : t('ui.forms.confirmDelete')
  const deleteSuccessMessage = t('ui.forms.flash.deleteSuccess')
  const deleteErrorMessage = t('ui.forms.flash.deleteError')
  const saveErrorMessage = t('ui.forms.flash.saveError')
  const internalFormId = React.useId()
  const formId = providedFormId ?? internalFormId
  const recordAccessSource = (initialValues as Record<string, unknown> | undefined)?.[RECORD_ACCESS_META_KEY]
  const recordAccess = React.useMemo(
    () => (recordAccessSource === undefined ? null : readRecordAccessMeta({ [RECORD_ACCESS_META_KEY]: recordAccessSource })),
    [recordAccessSource],
  )
  const recordAccessDeniesEdit = recordAccess?.canEdit === false
  const fields = React.useMemo(() => applyRecordAccessToFields(fieldsProp, recordAccess), [fieldsProp, recordAccess])
  const groups = React.useMemo(() => applyRecordAccessToGroups(groupsProp, recordAccess), [groupsProp, recordAccess])
  const readOnly = readOnlyProp || recordAccessDeniesEdit
  const readOnlyDisplay = recordAccessDeniesEdit && !readOnlyProp ? 'fields' : readOnlyDisplayProp
  const recordAccessNotice = React.useMemo(
    () => (recordAccessDeniesEdit ? (
      <Alert status="information" size="sm" data-record-access-notice="">
        <AlertDescription>
          {t('ui.recordAccess.form.readOnlyNotice', 'You can view this record but you are not allowed to edit it.')}
        </AlertDescription>
      </Alert>
    ) : null),
    [recordAccessDeniesEdit, t],
  )
  const contentHeader = recordAccessNotice ? <>{recordAccessNotice}{contentHeaderProp}</> : contentHeaderProp
  const formReadOnly = Boolean(readOnly)
  const fieldsReadOnly = formReadOnly && readOnlyDisplay === 'fields'
  const readableReadOnly = formReadOnly && readOnlyDisplay === 'readable'
  const controlsReadOnly = fieldsReadOnly || readableReadOnly
  const formReadOnlyRef = React.useRef(formReadOnly)
  formReadOnlyRef.current = formReadOnly
  const controlsReadOnlyRef = React.useRef(controlsReadOnly)
  controlsReadOnlyRef.current = controlsReadOnly
  const hideCustomFieldManagement = customFieldsManageMode === 'hidden'
  const [values, setValues] = React.useState<CrudFormValues<TValues>>(
    () => ({ ...(initialValues ?? {}) } as CrudFormValues<TValues>)
  )
  const valuesRef = React.useRef(values)
  const pendingFieldChangeEventsRef = React.useRef<Array<{
    eventId: number
    fieldId: string
    fieldValue: unknown
    fieldRevision: number
    fieldRevisionsAtEnqueue: Map<string, number>
    formGeneration: number
  }>>([])
  const nextFieldChangeEventIdRef = React.useRef(0)
  const fieldChangeRevisionByFieldRef = React.useRef(new Map<string, number>())
  const fieldChangeFormGenerationRef = React.useRef(0)
  const fieldChangeFormSnapshotRef = React.useRef<string | undefined>(undefined)
  const fieldChangeDispatcherMountedRef = React.useRef(false)
  const activeFieldChangeDispatchRef = React.useRef<{ eventId: number; formGeneration: number } | null>(null)
  const [fieldChangeDispatchVersion, setFieldChangeDispatchVersion] = React.useState(0)
  const [errors, setErrors] = React.useState<Record<string, string>>({})
  // Mirrors the last committed `errors` so event handlers can read them synchronously.
  // A `setErrors` updater may run only during the next render, so values collected
  // inside it are not available to the code that follows the `setErrors` call.
  const errorsRef = React.useRef(errors)
  const [pending, setPending] = React.useState(false)
  // Synchronous guard against re-entrant submit/delete invocations (e.g. rapid
  // double-clicks of "Save" while validation and network IO are still running).
  // React state is async, so `pending` cannot block a click that fires before
  // the next render; a ref flips on the first call and rejects duplicates.
  const submittingRef = React.useRef(false)
  const deletingRef = React.useRef(false)
  const isMountedRef = React.useRef(true)
  const draftRevisionRef = React.useRef(0)
  const formGenerationRef = React.useRef(0)
  const fieldRevisionByIdRef = React.useRef<Map<string, number>>(new Map())
  const validationRunByFieldRef = React.useRef<Map<string, number>>(new Map())
  const pendingFollowUpRef = React.useRef<{
    coreSubmitValues: TValues
    submitResult: CrudFormSubmitResult | void
    draftRevision: number
    formGeneration: number
    hasNewerEdits: boolean
    pendingPostSave: boolean
    pendingRedirect: boolean
  } | null>(null)
  const [followUpFailure, setFollowUpFailure] = React.useState<{
    message: string
    detail: string
  } | null>(null)
  const [identityResetVersion, setIdentityResetVersion] = React.useState(0)
  const [formError, setFormError] = React.useState<string | {
    fieldSummary: string
    inlineFieldsAtSubmit: ReadonlySet<string>
  } | null>(null)
  const [rejectedSubmit, setRejectedSubmit] = React.useState<object | null>(null)
  const rejectionRef = React.useRef<HTMLDivElement>(null)
  const [activeRejection, setActiveRejection] = React.useState(false)
  const [dynamicOptions, setDynamicOptions] = React.useState<Record<string, CrudFieldOption[]>>({})
  const [loadedCfDefinitions, setCfDefinitions] = React.useState<CustomFieldDefDto[]>([])
  const [sectionDefinitionsSettled, setSectionDefinitionsSettled] = React.useState<{ key: string; failed: boolean } | null>(null)
  const [cfMetadata, setCfMetadata] = React.useState<CustomFieldDefinitionsPayload | null>(null)
  const [cfFieldsetSelections, setCfFieldsetSelections] = React.useState<Record<string, string | null>>({})
  const [isLoadingCustomFields, setIsLoadingCustomFields] = React.useState(false)
  const [customFieldDefsVersion, setCustomFieldDefsVersion] = React.useState(0)
  const [fieldsetEditorTarget, setFieldsetEditorTarget] = React.useState<{ entityId: string; fieldsetCode: string | null; view: 'entity' | 'fieldset' } | null>(null)
  const [isInDialog, setIsInDialog] = React.useState(false)
  const [scrolledByPaddedDialog, setScrolledByPaddedDialog] = React.useState(false)
  const rootRef = React.useRef<HTMLDivElement | null>(null)

  // Collapsible groups support
  const collapsibleGroupsEnabled = Boolean(collapsibleGroups)
  const collapsiblePageType = typeof collapsibleGroups === 'object' ? collapsibleGroups.pageType : formId
  const collapsibleChevronPosition = typeof collapsibleGroups === 'object' ? collapsibleGroups.chevronPosition : undefined
  const groupCollapseRefs = React.useRef(new Map<string, CollapsibleGroupHandle>())

  // Sortable groups support
  const sortableGroupsEnabled = Boolean(sortableGroups)
  const sortablePageType = typeof sortableGroups === 'object' ? sortableGroups.pageType : formId
  const fieldsetManagerRef = React.useRef<FieldDefinitionsManagerHandle | null>(null)
  const resolvedEntityIdsKey = React.useMemo(() => buildResolvedEntityIdsKey(entityId, entityIds), [entityId, entityIds])
  const resolvedEntityIds = React.useMemo(
    () => (resolvedEntityIdsKey ? resolvedEntityIdsKey.split('\0') : []),
    [resolvedEntityIdsKey],
  )
  useRevealError(rejectionRef, activeRejection ? rejectedSubmit : null, isLoadingCustomFields,
    JSON.stringify([resolvedEntityIdsKey, customEntity, customFieldDefsVersion]))
  const primaryEntityId = resolvedEntityIds.length ? resolvedEntityIds[0] : null
  const sectionCustomFields = React.useMemo(() => acceptedSectionPolicy && projectCrudFormSectionCustomFields({
    surface: acceptedSectionPolicy.surface, descriptors: acceptedSectionPolicy.descriptors,
    definitions: loadedCfDefinitions, entityIds: resolvedEntityIds, definitionSets: sectionCustomFieldDefinitionSets,
  }), [acceptedSectionPolicy, loadedCfDefinitions, resolvedEntityIds, sectionCustomFieldDefinitionSets])
  const filterFormDefinitions = React.useCallback((definitions: CustomFieldDefDto[]) => {
    const hidden = groups?.flatMap((group) => group.kind === 'customFields' ? group.hiddenCustomFieldKeys ?? [] : [])
    return hidden?.length ? definitions.filter((definition) => !hidden.includes(definition.key)) : definitions
  }, [groups])
  const cfDefinitions = React.useMemo(
    () => sectionCustomFields?.definitions ?? filterFormDefinitions(loadedCfDefinitions),
    [sectionCustomFields, filterFormDefinitions, loadedCfDefinitions],
  )
  const bareCustomFieldIds = React.useMemo(
    () => customEntity ? new Set(cfDefinitions.map((definition) => definition.key)) : null,
    [customEntity, cfDefinitions],
  )
  const sectionDefinitionsKey = sectionCustomFields?.needsDefinitions && resolvedEntityIds.length
    ? JSON.stringify([resolvedEntityIdsKey, customFieldDefsVersion, customEntity]) : undefined
  const sectionDefinitionsPending = Boolean(sectionDefinitionsKey && sectionDefinitionsSettled?.key !== sectionDefinitionsKey)
  const sectionDefinitionsInvalid = Boolean(sectionCustomFields && (
    !sectionCustomFields.valid || (sectionDefinitionsKey && sectionDefinitionsSettled?.key === sectionDefinitionsKey && sectionDefinitionsSettled.failed)
  ))



  // Injection spot events for widget lifecycle management
  const resolvedInjectionSpotId = React.useMemo(() => {
    if (injectionSpotId) return injectionSpotId
    if (resolvedEntityIds.length) {
      const normalized = resolvedEntityIds[0].replace(/[:]+/g, '.')
      return crudFormExtensionSpotId(normalized)
    }
    return undefined
  }, [injectionSpotId, resolvedEntityIds])
  const resolvedReplacementHandle = React.useMemo(() => {
    if (replacementHandle) return replacementHandle
    if (resolvedEntityIds.length) return ComponentReplacementHandles.crudForm(resolvedEntityIds[0].replace(/[:]+/g, '.'))
    return ComponentReplacementHandles.crudForm('unknown')
  }, [replacementHandle, resolvedEntityIds])
  const headerInjectionSpotId = resolvedInjectionSpotId
    ? extensionSpotChildId(resolvedInjectionSpotId, 'header')
    : undefined
  const legacyHeaderInjectionSpotId = legacyInjectionSpotId
    ? extensionSpotChildId(legacyInjectionSpotId, 'header')
    : undefined

  const recordId = React.useMemo(() => {
    if (acceptedSectionPolicy) return acceptedSectionPolicy.identity.resourceId
    const raw = values.id
    if (typeof raw === 'string') return raw
    if (typeof raw === 'number') return String(raw)
    return undefined
  }, [values, acceptedSectionPolicy])
  const explicitResourceId = resourceId?.trim() || undefined
  const fallbackRecordId = acceptedSectionPolicy ? recordId : explicitResourceId || recordId || (
    versionHistory?.resourceId === undefined || versionHistory.resourceId === null
      ? undefined
      : String(versionHistory.resourceId).trim() || undefined
  )

  const operation = acceptedSectionPolicy?.identity.formOperation ?? (explicitResourceId || recordId ? 'update' : 'create')

  // Resolve the optimistic-lock version used to build the extension header.
  // Explicit `optimisticLockUpdatedAt` (including `null`) always wins. When the
  // prop is absent, auto-derive from the loaded record's `updatedAt`/`updated_at`
  // so every edit CrudForm enforces optimistic locking by default without
  // per-form wiring. Presence of a loaded `updatedAt` — NOT the create/update
  // heuristic — drives this: some edit pages keep the record id outside form
  // values (so `operation` reads as `create`), while a genuine create has no
  // `updatedAt` in `initialValues`. Even a "duplicate"-style create that carries
  // one is harmless — the server ignores the header on inserts (no candidate id).
  // `disableOptimisticLock` always wins; an explicit prop (incl. `null`) wins next.
  const [acknowledgedOptimisticLock, setAcknowledgedOptimisticLock] = React.useState<{
    base: string | null | undefined
    updatedAt: string
  } | null>(null)
  const propOptimisticLockUpdatedAt = React.useMemo<string | null | undefined>(() => {
    if (disableOptimisticLock) return null
    if (optimisticLockUpdatedAt !== undefined) return optimisticLockUpdatedAt
    const source = initialValues as Record<string, unknown> | undefined
    const camel = source?.updatedAt
    if (typeof camel === 'string' && camel.length > 0) return camel
    const snake = source?.updated_at
    if (typeof snake === 'string' && snake.length > 0) return snake
    return null
  }, [disableOptimisticLock, optimisticLockUpdatedAt, initialValues])
  const resolvedOptimisticLockUpdatedAt = React.useMemo<string | null | undefined>(() => {
    if (disableOptimisticLock) return null
    if (acknowledgedOptimisticLock && acknowledgedOptimisticLock.base === propOptimisticLockUpdatedAt) {
      return acknowledgedOptimisticLock.updatedAt
    }
    return propOptimisticLockUpdatedAt
  }, [acknowledgedOptimisticLock, disableOptimisticLock, propOptimisticLockUpdatedAt])
  const { sectionMutationClient, canSubmit, canDelete: sectionCanDelete, runSectionMutation } = useCrudFormSectionMutation(
    acceptedSectionPolicy, operation === 'create' && acceptedSectionPolicy
      ? (disableOptimisticLock ? undefined : optimisticLockUpdatedAt) : resolvedOptimisticLockUpdatedAt, formId, formReadOnly,
  )

  const setInjectedFormValue = React.useCallback((id: string, value: unknown) => {
    if (formReadOnlyRef.current) return
    const current = valuesRef.current
    if (!Object.is(current[id], value)) {
      draftRevisionRef.current += 1
      fieldRevisionByIdRef.current.set(id, (fieldRevisionByIdRef.current.get(id) ?? 0) + 1)
      pendingFollowUpRef.current = null
      setFollowUpFailure(null)
      submitNavigationBypassRef.current = false
      if (typeof window !== 'undefined' && submitNavigationBypassTimeoutRef.current !== null) {
        window.clearTimeout(submitNavigationBypassTimeoutRef.current)
        submitNavigationBypassTimeoutRef.current = null
      }
    }
    const nextValues = { ...current, [id]: value } as CrudFormValues<TValues>
    valuesRef.current = nextValues
    setValues(nextValues)
  }, [])

  const injectionContext = React.useMemo(() => ({
    formId,
    setFormValue: setInjectedFormValue,
    t,
    entityId: entityId ?? primaryEntityId,
    resourceKind: acceptedSectionPolicy?.hostResourceKind ?? resourceKind ?? versionHistory?.resourceKind,
    resourceId: acceptedSectionPolicy ? recordId : explicitResourceId ?? recordId ?? versionHistory?.resourceId,
    recordId: fallbackRecordId,
    isLoading,
    pending,
    operation,
    ...(runSectionMutation ? { runSectionMutation } : {}),
  }), [formId, setInjectedFormValue, t, entityId, primaryEntityId, resourceKind, explicitResourceId, versionHistory?.resourceKind, versionHistory?.resourceId, recordId, fallbackRecordId, isLoading, pending, operation, acceptedSectionPolicy, runSectionMutation])
  const injectionContextRef = React.useRef(injectionContext)
  React.useEffect(() => {
    injectionContextRef.current = injectionContext
  }, [injectionContext])
  React.useLayoutEffect(() => {
    valuesRef.current = values
  }, [values])
  React.useLayoutEffect(() => {
    errorsRef.current = errors
  }, [errors])
  const fieldChangeFormSnapshot = React.useMemo(
    () => createDirtySnapshot((initialValues ?? {}) as Record<string, unknown>),
    [initialValues],
  )
  React.useLayoutEffect(() => {
    const fieldChangeRevisions = fieldChangeRevisionByFieldRef.current
    fieldChangeDispatcherMountedRef.current = true
    return () => {
      fieldChangeDispatcherMountedRef.current = false
      fieldChangeFormGenerationRef.current += 1
      pendingFieldChangeEventsRef.current = []
      fieldChangeRevisions.clear()
      activeFieldChangeDispatchRef.current = null
    }
  }, [])
  React.useLayoutEffect(() => {
    if (fieldChangeFormSnapshotRef.current === fieldChangeFormSnapshot) return
    fieldChangeFormSnapshotRef.current = fieldChangeFormSnapshot
    fieldChangeFormGenerationRef.current += 1
    pendingFieldChangeEventsRef.current = []
    fieldChangeRevisionByFieldRef.current.clear()
    activeFieldChangeDispatchRef.current = null
  }, [fieldChangeFormSnapshot])

  const isDirtyRef = React.useRef(false)
  const navigationPromptBypassRef = React.useRef(false)
  const navigationConfirmPendingRef = React.useRef(false)
  const submitNavigationBypassRef = React.useRef(false)
  const submitNavigationBypassTimeoutRef = React.useRef<number | null>(null)
  const [hasUnsavedChanges, setHasUnsavedChangesState] = React.useState(false)
  const hasUnsavedChangesRef = React.useRef(false)
  // Writing a state hook the value it already holds still re-runs this whole
  // component once before React bails out. The dirty check runs on every edit,
  // so the flag is only written when it actually flips.
  const setHasUnsavedChanges = React.useCallback((next: boolean) => {
    if (hasUnsavedChangesRef.current === next) return
    hasUnsavedChangesRef.current = next
    setHasUnsavedChangesState(next)
  }, [])
  const popStateRollbackRef = React.useRef(false)
  const historyLeaveConfirmedRef = React.useRef(false)
  const shouldBypassUnsavedChangesGuardRef = React.useRef(shouldBypassUnsavedChangesGuard)
  React.useEffect(() => {
    shouldBypassUnsavedChangesGuardRef.current = shouldBypassUnsavedChangesGuard
  }, [shouldBypassUnsavedChangesGuard])

  React.useEffect(() => {
    // Preserve pre-existing behavior: embedded forms do not track dirty state by default.
    // Opt-in via `trackDirtyWhenEmbedded` when the parent actually needs the callback.
    if (embedded && !trackDirtyWhenEmbedded) {
      isDirtyRef.current = false
      setHasUnsavedChanges(false)
      return
    }
    const snapshot = dirtyBaselineSnapshotRef.current
    if (!snapshot) {
      isDirtyRef.current = false
      setHasUnsavedChanges(false)
      return
    }
    const currentSnapshot = createDirtySnapshot(values as Record<string, unknown>)
    const dirty = currentSnapshot !== snapshot
    isDirtyRef.current = dirty
    setHasUnsavedChanges(dirty)
  }, [embedded, trackDirtyWhenEmbedded, values, setHasUnsavedChanges])

  React.useEffect(() => {
    onDirtyChange?.(hasUnsavedChanges)
  }, [hasUnsavedChanges, onDirtyChange])

  const allowNextNavigation = React.useCallback(() => {
    navigationPromptBypassRef.current = true
    if (typeof window !== 'undefined') {
      window.setTimeout(() => {
        navigationPromptBypassRef.current = false
      }, 0)
    }
  }, [])

  const clearSubmitNavigationBypass = React.useCallback(() => {
    submitNavigationBypassRef.current = false
    if (typeof window !== 'undefined' && submitNavigationBypassTimeoutRef.current !== null) {
      window.clearTimeout(submitNavigationBypassTimeoutRef.current)
      submitNavigationBypassTimeoutRef.current = null
    }
  }, [])

  const keepSubmitNavigationBypassAlive = React.useCallback(() => {
    if (typeof window === 'undefined') return
    submitNavigationBypassRef.current = true
    if (submitNavigationBypassTimeoutRef.current !== null) {
      window.clearTimeout(submitNavigationBypassTimeoutRef.current)
    }
    submitNavigationBypassTimeoutRef.current = window.setTimeout(() => {
      submitNavigationBypassRef.current = false
      submitNavigationBypassTimeoutRef.current = null
    }, 1500)
  }, [])

  React.useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      clearSubmitNavigationBypass()
    }
  }, [clearSubmitNavigationBypass])

  const clearDirtyState = React.useCallback((snapshotSource?: Record<string, unknown>) => {
    const source = snapshotSource ?? (valuesRef.current as Record<string, unknown>)
    pendingDirtyBaselineCommitRef.current = null
    dirtyBaselineSnapshotRef.current = createDirtySnapshot(source)
    dirtyBaselineValuesRef.current = { ...source }
    userEditedFieldIdsRef.current.clear()
    everEditedFieldIdsRef.current.clear()
    isDirtyRef.current = false
    setHasUnsavedChanges(false)
  }, [setHasUnsavedChanges])

  const confirmUnsavedChanges = React.useCallback(async (): Promise<boolean> => {
    if (!isDirtyRef.current || typeof window === 'undefined') return true
    if (navigationPromptBypassRef.current || submitNavigationBypassRef.current) return true
    if (navigationConfirmPendingRef.current) return false
    navigationConfirmPendingRef.current = true
    try {
      const confirmed = await confirm({
        title: t('ui.forms.unsavedChangesTitle', 'Discard unsaved changes?'),
        description: t('ui.forms.unsavedChangesDescription', 'Your edits will be lost if you leave now.'),
        confirmText: t('ui.forms.unsavedChangesDiscard', 'Discard changes'),
        cancelText: t('ui.forms.unsavedChangesKeep', 'Keep editing'),
        variant: 'destructive',
      })
      if (confirmed) allowNextNavigation()
      return confirmed
    } finally {
      navigationConfirmPendingRef.current = false
    }
  }, [allowNextNavigation, confirm, t])

  React.useEffect(() => {
    return registerOrganizationSwitchGuard(async () => {
      if (!isDirtyRef.current || submitNavigationBypassRef.current) return true
      return confirm({
        title: t('ui.forms.unsavedChangesTitle', 'Discard unsaved changes?'),
        description: t('ui.forms.organizationSwitch.unsavedChangesDescription', 'Your edits will be lost if you switch the organization now.'),
        confirmText: t('ui.forms.organizationSwitch.discardAndSwitch', 'Discard and switch'),
        cancelText: t('ui.forms.unsavedChangesKeep', 'Keep editing'),
        variant: 'destructive',
      })
    }, { priority: 10 })
  }, [confirm, t])

  React.useEffect(() => {
    // Navigation protection runs when the form is tracking dirty state.
    // Embedded hosts must opt in via `trackDirtyWhenEmbedded` so parent pages that manage
    // their own protection (or have none by design) keep their pre-existing behavior.
    if ((embedded && !trackDirtyWhenEmbedded) || !hasUnsavedChanges) return
    const beforeUnloadHandler = (event: BeforeUnloadEvent) => {
      if (!isDirtyRef.current || submitNavigationBypassRef.current) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', beforeUnloadHandler)

    const clickHandler = (event: MouseEvent) => {
      if (event.defaultPrevented) return
      if (!isDirtyRef.current) return
      const anchor = (event.target as HTMLElement)?.closest?.('a[href]') as HTMLAnchorElement | null
      if (!anchor) return
      const href = anchor.getAttribute('href')
      if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:')) return
      if (anchor.target === '_blank' || event.metaKey || event.ctrlKey || event.shiftKey) return
      const target = resolveInternalNavigationTarget(href)
      if (!target) return
      if (anchor.hasAttribute('data-crud-form-cancel')) {
        if (event.altKey) return
        clearDirtyState()
        allowNextNavigation()
        return
      }
      if (shouldBypassUnsavedChangesGuardRef.current?.(target)) return
      const baselineSnapshot = dirtyBaselineSnapshotRef.current
      if (baselineSnapshot && createDirtySnapshot(valuesRef.current as Record<string, unknown>) === baselineSnapshot) {
        isDirtyRef.current = false
        setHasUnsavedChanges(false)
        return
      }
      event.preventDefault()
      event.stopPropagation()
      if (navigationConfirmPendingRef.current) return
      void confirmUnsavedChanges().then((confirmed) => {
        if (!confirmed) return
        clearDirtyState()
        router.push(target)
      })
    }
    document.addEventListener('click', clickHandler, true)

    const originalPushState = window.history.pushState.bind(window.history)
    const originalReplaceState = window.history.replaceState.bind(window.history)

    const createHistoryInterceptor = (original: History['pushState']): History['pushState'] =>
      ((data: unknown, unused: string, url?: string | URL | null) => {
        const target = resolveInternalNavigationTarget(url ?? null)
        if (!target || navigationPromptBypassRef.current || submitNavigationBypassRef.current) {
          return original(data, unused, url)
        }
        if (!isDirtyRef.current) {
          return original(data, unused, url)
        }
        if (shouldBypassUnsavedChangesGuardRef.current?.(target)) {
          return original(data, unused, url)
        }
        const baselineSnapshot = dirtyBaselineSnapshotRef.current
        if (baselineSnapshot && createDirtySnapshot(valuesRef.current as Record<string, unknown>) === baselineSnapshot) {
          isDirtyRef.current = false
          setHasUnsavedChanges(false)
          return original(data, unused, url)
        }
        if (navigationConfirmPendingRef.current) {
          return undefined
        }
        void confirmUnsavedChanges().then((confirmed) => {
          if (!confirmed) return
          clearDirtyState()
          original(data, unused, url)
        })
        return undefined
      }) as History['pushState']

    historyLeaveConfirmedRef.current = false
    popStateRollbackRef.current = false

    // The Navigation API reports the real traversal distance before `popstate`
    // fires, so Forward and multi-entry jumps can be reversed and replayed
    // exactly. Without it, assume a single Back step.
    const navigationApi = readNavigationApi()
    let pendingTraverseDelta: number | null = null
    const navigateHandler = (event: Event) => {
      pendingTraverseDelta = readTraverseDelta(event, navigationApi)
    }
    navigationApi?.addEventListener('navigate', navigateHandler)

    // Registered through the shared early-installed popstate dispatcher so it runs
    // ahead of Next.js AppRouter's `popstate` listener in real Chromium (where
    // AT_TARGET listeners on `window` execute in registration order).
    const popStateHandler = (_event: PopStateEvent): boolean => {
      const traverseDelta = pendingTraverseDelta ?? -1
      pendingTraverseDelta = null
      if (popStateRollbackRef.current) {
        popStateRollbackRef.current = false
        return true
      }
      if (historyLeaveConfirmedRef.current) {
        historyLeaveConfirmedRef.current = false
        return false
      }
      if (!isDirtyRef.current || navigationPromptBypassRef.current || submitNavigationBypassRef.current) return false
      if (traverseDelta === 0) return false
      popStateRollbackRef.current = true
      window.history.go(-traverseDelta)
      if (navigationConfirmPendingRef.current) return true
      void confirmUnsavedChanges().then((confirmed) => {
        if (!confirmed) return
        clearDirtyState()
        historyLeaveConfirmedRef.current = true
        window.history.go(traverseDelta)
      })
      return true
    }

    window.history.pushState = createHistoryInterceptor(originalPushState)
    window.history.replaceState = createHistoryInterceptor(originalReplaceState)
    const unregisterPopStateGuard = registerPopStateGuard(popStateHandler)

    return () => {
      window.removeEventListener('beforeunload', beforeUnloadHandler)
      document.removeEventListener('click', clickHandler, true)
      unregisterPopStateGuard()
      navigationApi?.removeEventListener('navigate', navigateHandler)
      window.history.pushState = originalPushState
      window.history.replaceState = originalReplaceState
    }
  }, [allowNextNavigation, clearDirtyState, confirmUnsavedChanges, embedded, hasUnsavedChanges, router, trackDirtyWhenEmbedded, setHasUnsavedChanges])

  const { widgets: primaryInjectionWidgets, loading: primaryInjectionLoading } = useInjectionWidgets(resolvedInjectionSpotId, {
    context: injectionContext,
    triggerOnLoad: false,
  })
  const { widgets: legacyInjectionWidgets, loading: legacyInjectionLoading } = useInjectionWidgets(legacyInjectionSpotId, {
    context: injectionContext,
    triggerOnLoad: false,
  })
  const injectionWidgets = React.useMemo(
    () => mergeByKey(primaryInjectionWidgets, legacyInjectionWidgets, (w) => w.widgetId),
    [primaryInjectionWidgets, legacyInjectionWidgets],
  )
  const { widgets: primaryFieldWidgets, isLoading: primaryFieldsLoading } = useInjectionDataWidgets(
    resolvedInjectionSpotId
      ? extensionSpotChildId(resolvedInjectionSpotId, 'fields')
      : '__disabled__:fields'
  )
  const { widgets: legacyFieldWidgets, isLoading: legacyFieldsLoading } = useInjectionDataWidgets(
    legacyInjectionSpotId
      ? extensionSpotChildId(legacyInjectionSpotId, 'fields')
      : '__disabled__:fields'
  )
  const injectedFieldWidgets = React.useMemo(
    () => mergeByKey(primaryFieldWidgets, legacyFieldWidgets, (w) => w.metadata.id),
    [primaryFieldWidgets, legacyFieldWidgets],
  )

  const injectionParticipants = React.useMemo(
    () => mergeInjectionEventParticipants(injectionWidgets, injectedFieldWidgets),
    [injectionWidgets, injectedFieldWidgets],
  )
  const injectionWidgetsLoading = primaryInjectionLoading || legacyInjectionLoading || primaryFieldsLoading || legacyFieldsLoading
  const recordGuardsLoading = Boolean(resolvedInjectionSpotId && injectionContext.resourceKind && injectionContext.resourceId) && injectionWidgetsLoading
  const canDelete = sectionCanDelete && !recordGuardsLoading
  const { triggerEvent: triggerInjectionEvent } = useInjectionSpotEvents(resolvedInjectionSpotId ?? '', injectionParticipants, {
    context: injectionContext,
    triggerOnLoad: !isLoading && !injectionWidgetsLoading,
  })
  const deferredSubmit = React.useRef<{
    form: HTMLFormElement
    resourceKind: typeof injectionContext.resourceKind
    resourceId: typeof injectionContext.resourceId
    scopeVersion: number
    generation: number
    draftRevision: number
  } | null>(null)
  React.useEffect(() => {
    const intent = deferredSubmit.current
    if (!intent) return
    const isCurrentDraft = intent.form.isConnected
      && intent.resourceKind === injectionContext.resourceKind
      && intent.resourceId === injectionContext.resourceId
      && intent.scopeVersion === getCurrentOrganizationScopeVersion()
      && intent.generation === fieldChangeFormGenerationRef.current
      && intent.draftRevision === draftRevisionRef.current
    if (!canSubmit || formReadOnly || !isCurrentDraft) {
      deferredSubmit.current = null
      return
    }
    if (recordGuardsLoading) return
    deferredSubmit.current = null
    intent.form.requestSubmit()
  }, [canSubmit, formReadOnly, injectionContext.resourceKind, injectionContext.resourceId, recordGuardsLoading])
  const extendedInjectionEventsEnabled = CRUDFORM_EXTENDED_EVENTS_ENABLED && Boolean(resolvedInjectionSpotId)

  // Fields that active injection widgets declare as required (e.g. the SEO helper
  // enforcing a description). The host renders a visual required marker for these;
  // enforcement stays in the widget's own onBeforeSave validation.
  const widgetRequiredFieldIds = React.useMemo(() => {
    const ids = new Set<string>()
    for (const widget of injectionParticipants) {
      const metadata = widget.module?.metadata
      if (!metadata || metadata.enabled === false) continue
      for (const fieldId of metadata.requiredFields ?? []) ids.add(fieldId)
    }
    return ids
  }, [injectionParticipants])

  const transformValidationErrors = React.useCallback(
    async (fieldErrors: Record<string, string>): Promise<Record<string, string>> => {
      if (!extendedInjectionEventsEnabled || !Object.keys(fieldErrors).length) return fieldErrors
      try {
        const result = await triggerInjectionEvent(
          'transformValidation',
          fieldErrors as unknown as TValues,
          injectionContextRef.current,
          { originalData: valuesRef.current as TValues },
        )
        const transformed = result.data
        if (!transformed || typeof transformed !== 'object' || Array.isArray(transformed)) return fieldErrors
        return Object.fromEntries(
          Object.entries(transformed as Record<string, unknown>).map(([key, value]) => [key, String(value)]),
        )
      } catch (err) {
        logger.error('Error in transformValidation', { err })
        return fieldErrors
      }
    },
    [extendedInjectionEventsEnabled, triggerInjectionEvent],
  )

  const translateValidationMessage = React.useCallback(
    (message: string | null | undefined): string => {
      if (typeof message !== 'string') return ''
      const trimmed = message.trim()
      if (!trimmed) return ''
      return t(trimmed, trimmed)
    },
    [t],
  )

  const translateValidationErrors = React.useCallback(
    (fieldErrors: Record<string, string>, fieldIssues?: CrudServerFieldIssues): Record<string, string> =>
      Object.fromEntries(
        Object.entries(fieldErrors).map(([fieldId, message]) => {
          // Only trust the structured issue's code/params when the message it was
          // extracted from still matches — a `transformValidation` widget may have
          // rewritten `message` into something the issue's params no longer describe.
          const issue = fieldIssues?.[fieldId]
          const translation = issue && issue.message === message
            ? resolveFieldIssueTranslation(issue, message)
            : { key: '', fallback: message, params: undefined }
          const translated = translation.key
            ? t(translation.key, translation.fallback, translation.params)
            : translateValidationMessage(message)
          return [fieldId, translated]
        }),
      ),
    [t, translateValidationMessage],
  )

  const mapDefsForValidation = React.useCallback(
    (definitions: CustomFieldDefDto[]): CustomFieldDefLike[] =>
      definitions.map((definition) => ({
        key: definition.key,
        kind: definition.kind,
        configJson: {
          validation: Array.isArray(definition.validation) ? definition.validation : [],
        },
      })),
    [],
  )

  const canNavigateTo = React.useCallback(
    async (target: string): Promise<boolean> => {
      if (!extendedInjectionEventsEnabled) return true
      try {
        const result = await triggerInjectionEvent(
          'onBeforeNavigate',
          valuesRef.current as TValues,
          injectionContextRef.current,
          { target },
        )
        if (!result.ok) {
          flash(result.message || t('ui.forms.flash.saveBlocked', 'Save blocked by validation'), 'error')
          return false
        }
        return true
      } catch (err) {
        const message = err instanceof Error && err.message ? err.message : t('ui.forms.flash.saveBlocked', 'Save blocked by validation')
        flash(message, 'error')
        return false
      }
    },
    [extendedInjectionEventsEnabled, t, triggerInjectionEvent],
  )

  const navigateWithGuard = React.useCallback(
    async (target: string): Promise<boolean> => {
      if (!target) return false
      const allowed = await canNavigateTo(target)
      if (allowed) {
        allowNextNavigation()
        router.push(target)
        return true
      }
      return false
    },
    [allowNextNavigation, canNavigateTo, router],
  )

  React.useEffect(() => {
    if (!extendedInjectionEventsEnabled || typeof window === 'undefined') return
    const handleEvent = (event: Event) => {
      const customEvent = event as CustomEvent<unknown>
      void triggerInjectionEvent('onAppEvent', valuesRef.current as TValues, injectionContextRef.current, {
        appEvent: customEvent.detail,
      }).catch((err) => {
        logger.error('Error in onAppEvent', { err })
      })
    }
    window.addEventListener('om:event', handleEvent as EventListener)
    return () => {
      window.removeEventListener('om:event', handleEvent as EventListener)
    }
  }, [extendedInjectionEventsEnabled, triggerInjectionEvent])

  React.useEffect(() => {
    if (!extendedInjectionEventsEnabled || typeof document === 'undefined') return
    const emitVisibility = () => {
      void triggerInjectionEvent('onVisibilityChange', valuesRef.current as TValues, injectionContextRef.current, {
        visible: document.visibilityState === 'visible',
      }).catch((err) => {
        logger.error('Error in onVisibilityChange', { err })
      })
    }
    document.addEventListener('visibilitychange', emitVisibility)
    emitVisibility()
    return () => {
      document.removeEventListener('visibilitychange', emitVisibility)
    }
  }, [extendedInjectionEventsEnabled, triggerInjectionEvent])

  React.useEffect(() => {
    if (!extendedInjectionEventsEnabled) return
    const root = rootRef.current
    if (!root || typeof window === 'undefined') return
    const handleClickCapture = (event: MouseEvent) => {
      if (event.defaultPrevented) return
      if (event.button !== 0) return
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      const targetElement = event.target instanceof Element ? event.target : null
      const linkElement = targetElement?.closest('a[href]')
      if (!(linkElement instanceof HTMLAnchorElement)) return
      if (!root.contains(linkElement)) return
      if (linkElement.target && linkElement.target !== '_self') return
      const rawHref = linkElement.getAttribute('href')
      if (!rawHref || rawHref.startsWith('#')) return
      let target = rawHref
      if (rawHref.startsWith('http://') || rawHref.startsWith('https://')) {
        try {
          const parsed = new URL(rawHref)
          if (parsed.origin !== window.location.origin) return
          target = `${parsed.pathname}${parsed.search}${parsed.hash}`
        } catch {
          return
        }
      } else if (!rawHref.startsWith('/')) {
        return
      }
      event.preventDefault()
      void navigateWithGuard(target)
    }
    root.addEventListener('click', handleClickCapture, true)
    return () => {
      root.removeEventListener('click', handleClickCapture, true)
    }
  }, [extendedInjectionEventsEnabled, navigateWithGuard])
  
  React.useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const dialog = root.closest<HTMLElement>('[data-dialog-content]')
    setIsInDialog(Boolean(dialog))
    setScrolledByPaddedDialog(dialog ? isScrolledByPaddedDialog(root, dialog) : false)
  }, [])
  // Sticky offsets resolve against the scroll container's content box, so when the
  // padded `DialogContent` (`p-6`, `overflow-y-auto`) is the scroller a `bottom-0`
  // footer parks 24px above the dialog edge and scrolled fields stay visible in that
  // padding strip (#7497). Pull the footer down by the dialog padding (`-bottom-6`),
  // let its own padding paint that strip (`pb-8` = `py-2` + 24px) and cancel the extra
  // height in normal flow (`-mb-6`) so a short form gets no blank band below the
  // buttons. A nested, unpadded scroller has no such strip: there `bottom-0` is flush
  // and the compensation would hang the footer below the scrollport.
  const dialogFooterClass = !isInDialog
    ? ''
    : scrolledByPaddedDialog
      ? 'sticky -bottom-6 left-0 right-0 z-20 -mx-6 -mb-6 px-6 pt-2 pb-8 bg-card border-t border-border/70 sm:-mx-6 sm:px-6'
      : 'sticky bottom-0 left-0 right-0 z-20 -mx-6 px-6 bg-card border-t border-border/70 py-2 sm:-mx-6 sm:px-6'
  // No bottom padding on the dialog form. The previous `pb-20` left an 80px gap below
  // the sticky footer in every dialog whose content fit the viewport (the form sized to
  // content + 80px with the footer as its last child) — visible as empty white space at
  // the bottom of Quick deal, Add stage, Activity composer, etc. The sticky footer
  // handles the overflow case on its own: when content scrolls, the footer stays pinned
  // to the dialog's bottom and the user can scroll fields above it.
  const dialogFormPadding = ''
  // One step down the DS scale each, never an arbitrary value. `default` returns
  // the exact strings that were inline before this prop existed.
  const isCompactDensity = density === 'compact'
  const densityStackLg = 'space-y-field-stack'
  const densityStackMd = isCompactDensity ? 'space-y-2' : 'space-y-3'
  const densityCardPadding = 'p-panel'
  const densityGroupCardPadding = isCompactDensity ? 'px-panel py-2' : 'px-panel py-3'

  const buildCustomFieldsManageHref = React.useCallback(
    (targetEntityId: string | null) => {
      if (!targetEntityId || hideCustomFieldManagement) return null
      try {
        const encoded = encodeURIComponent(targetEntityId)
        return customEntity ? `/backend/entities/user/${encoded}` : `/backend/entities/system/${encoded}`
      } catch {
        return null
      }
    },
    [customEntity, hideCustomFieldManagement],
  )

  const refreshCustomFieldDefinitions = React.useCallback(() => {
    setCustomFieldDefsVersion((prev) => prev + 1)
  }, [])

  // Unified delete handler with confirmation
  const handleDelete = React.useCallback(async () => {
    if (formReadOnlyRef.current || !onDelete || !canDelete) return
    if (deletingRef.current) return
    deletingRef.current = true
    const deletePayload = values as TValues
    try {
      const confirmed = await confirm({
        title: deleteConfirmMessage,
        variant: 'destructive',
      })
      if (!confirmed) return

      let injectionRequestHeaders: Record<string, string> | undefined
      if (resolvedInjectionSpotId) {
        try {
          const result = await triggerInjectionEvent('onBeforeDelete', deletePayload, injectionContext)
          if (!result.ok) {
            try {
              if (typeof window !== 'undefined') {
                dispatchBackendMutationError({
                  contextId: formId,
                  formId,
                  error: result.details ?? result,
                })
                window.dispatchEvent(new CustomEvent('om:crud-save-error', {
                  detail: {
                    formId,
                    error: result.details ?? result,
                  },
                }))
              }
            } catch {
              // ignore event dispatch failures
            }
            if (result.fieldErrors && Object.keys(result.fieldErrors).length) {
              const transformedErrors = await transformValidationErrors(result.fieldErrors)
              setErrors(translateValidationErrors(transformedErrors))
            }
            const message = result.message || t('ui.forms.flash.saveBlocked', 'Save blocked by validation')
            flash(message, 'error')
            return
          }
          injectionRequestHeaders = result.requestHeaders
        } catch (err) {
          logger.error('Error in onBeforeDelete', { err })
          flash(t('ui.forms.flash.saveBlocked', 'Save blocked by validation'), 'error')
          return
        }
      }

      setPending(true)
      if (resolvedInjectionSpotId) {
        try {
          await triggerInjectionEvent('onDelete', deletePayload, injectionContext)
        } catch (err) {
          logger.error('Error in onDelete', { err })
          flash(t('ui.forms.flash.saveBlocked', 'Save blocked by validation'), 'error')
          return
        }
      }

      if (sectionMutationClient) {
        const mutation = sectionMutationClient.parent('delete', injectionRequestHeaders)
        if (!mutation) throw new Error('[internal] CrudForm delete mutation is unavailable')
        await onDelete({ mutation })
      } else if (requestLocalMutations) {
        await onDelete({ mutation: bindCrudFormMutation(injectionRequestHeaders ?? {}, resolvedOptimisticLockUpdatedAt) })
      } else {
        const mergedDeleteHeaders = { ...injectionRequestHeaders, ...buildOptimisticLockHeader(resolvedOptimisticLockUpdatedAt) }
        if (Object.keys(mergedDeleteHeaders).length > 0) {
          await withScopedApiRequestHeaders(mergedDeleteHeaders, async () => { await onDelete() })
        } else {
          await onDelete()
        }
      }

      if (resolvedInjectionSpotId) {
        try {
          await triggerInjectionEvent('onAfterDelete', deletePayload, injectionContext)
        } catch (err) {
          logger.error('Error in onAfterDelete', { err })
        }
      }
      try { flash(deleteSuccessMessage, 'success') } catch {}
      // Redirect if requested by caller
      if (typeof deleteRedirect === 'string' && deleteRedirect) {
        await navigateWithGuard(deleteRedirect)
      }
    } catch (err) {
      if (resolvedInjectionSpotId) {
        try {
          await triggerInjectionEvent('onDeleteError', deletePayload, injectionContext, { error: err })
        } catch (hookError) {
          logger.error('Error in onDeleteError', { err: hookError })
        }
      }
      try {
        if (typeof window !== 'undefined') {
          dispatchBackendMutationError({
            contextId: formId,
            formId,
            error: err,
          })
          window.dispatchEvent(new CustomEvent('om:crud-save-error', {
            detail: {
              formId,
              error: err,
            },
          }))
        }
      } catch {
        // ignore event dispatch failures
      }
      const optimisticLockConflict = extractOptimisticLockConflict(err)
      if (optimisticLockConflict) {
        // Surface on the unified, persistent conflict bar instead of a toast.
        try { surfaceRecordConflict(err, t) } catch {}
      } else {
        const message = err instanceof Error && err.message ? err.message : deleteErrorMessage
        try { flash(message, 'error') } catch {}
      }
    } finally {
      deletingRef.current = false
      setPending(false)
    }
  }, [
    confirm,
    canDelete,
    sectionMutationClient,
    deleteConfirmMessage,
    deleteErrorMessage,
    deleteRedirect,
    deleteSuccessMessage,
    formId,
    injectionContext,
    onDelete,
    requestLocalMutations,
    resolvedOptimisticLockUpdatedAt,
    resolvedInjectionSpotId,
    navigateWithGuard,
    t,
    transformValidationErrors,
    triggerInjectionEvent,
    values,
  ])
  
  // Determine whether this form is creating a new record (no `id` yet)
  const isNewRecord = React.useMemo(() => {
    if (explicitResourceId) return false
    const rawId = values.id
    if (rawId === undefined || rawId === null) return true
    return typeof rawId === 'string' ? rawId.trim().length === 0 : false
  }, [explicitResourceId, values])
  const showDelete = canDelete && Boolean(onDelete) && (typeof deleteVisible === 'boolean' ? deleteVisible : !isNewRecord)
  const versionHistoryEnabled = Boolean(versionHistory?.resourceId && String(versionHistory.resourceId).trim().length > 0)
  const versionHistoryAction = (
    <VersionHistoryAction
      config={versionHistoryEnabled ? versionHistory! : null}
      t={t}
      canUndoRedo={versionHistory?.canUndoRedo}
      autoCheckAcl={versionHistory?.autoCheckAcl}
    />
  )
  const headerInjectionContent = (headerInjectionSpotId || legacyHeaderInjectionSpotId) ? (
    <>
      {headerInjectionSpotId ? (
        <InjectionSpot
          spotId={headerInjectionSpotId}
          context={injectionContext}
          data={values}
          onDataChange={(newData) => {
            if (formReadOnlyRef.current) return
            setValues(newData as CrudFormValues<TValues>)
          }}
          disabled={pending || formReadOnly}
        />
      ) : null}
      {legacyHeaderInjectionSpotId ? (
        <InjectionSpot
          spotId={legacyHeaderInjectionSpotId}
          context={injectionContext}
          data={values}
          onDataChange={(newData) => {
            if (formReadOnlyRef.current) return
            setValues(newData as CrudFormValues<TValues>)
          }}
          disabled={pending || formReadOnly}
        />
      ) : null}
    </>
  ) : null
  const headerInjectionAction = headerInjectionContent
    ? readableReadOnly
      ? <span className="inline-flex items-center gap-2" inert>{headerInjectionContent}</span>
      : headerInjectionContent
    : null
  const headerExtraActions = versionHistoryEnabled || headerInjectionAction || extraActions ? (
    <>
      {versionHistoryEnabled ? versionHistoryAction : null}
      {headerInjectionAction}
      {extraActions}
    </>
  ) : undefined
  const renderFooterActions = !hideFooterActions && !formReadOnly
  const embeddedExtraActions = renderFooterActions ? undefined : extraActions
  const embeddedHeaderActions = versionHistoryEnabled || headerInjectionAction || embeddedExtraActions ? (
    <>
      {versionHistoryEnabled ? versionHistoryAction : null}
      {headerInjectionAction}
      {embeddedExtraActions}
    </>
  ) : undefined

  // Auto-append custom fields for this entityId
  React.useEffect(() => {
    let cancelled = false
    async function load() {
      if (!resolvedEntityIds.length || (acceptedSectionPolicy && !sectionDefinitionsKey)) {
        setCfDefinitions([])
        setCfMetadata(null)
        setIsLoadingCustomFields(false)
        return 
      }
      
      setIsLoadingCustomFields(true)
      try {
        const mod = await import('./utils/customFieldForms')
        const { definitions, metadata } = await mod.fetchCustomFieldFormStructure(resolvedEntityIds, undefined, { bareIds: customEntity })
        if (!cancelled) {
          setCfDefinitions(definitions)
          setCfMetadata(metadata)
          if (sectionDefinitionsKey) setSectionDefinitionsSettled({ key: sectionDefinitionsKey, failed: false })
          setCfFieldsetSelections((prev) => {
            const next: Record<string, string | null> = {}
            let changed = false
            resolvedEntityIds.forEach((entityId) => {
              const existing = prev[entityId]
              const fieldsets = metadata.fieldsetsByEntity?.[entityId] ?? []
              const defaultSelection = fieldsets[0]?.code ?? null
              const value = existing !== undefined ? existing : defaultSelection
              next[entityId] = value
              if (existing !== value) changed = true
            })
            if (Object.keys(prev).length !== Object.keys(next).length) changed = true
            return changed ? next : prev
          })
          setIsLoadingCustomFields(false)
        }
      } catch {
        if (!cancelled) {
          setCfDefinitions([])
          setCfMetadata(null)
          if (sectionDefinitionsKey) setSectionDefinitionsSettled({ key: sectionDefinitionsKey, failed: true })
          setIsLoadingCustomFields(false)
        }
      }
    }
    load()
    return () => { cancelled = true }
  }, [resolvedEntityIds, customEntity, customFieldDefsVersion, acceptedSectionPolicy, sectionDefinitionsKey])

  React.useEffect(() => {
    if (!customFieldsetBindings) return
    setCfFieldsetSelections((prev) => {
      let changed = false
      const next = { ...prev }
      resolvedEntityIds.forEach((entityId) => {
        const binding = customFieldsetBindings[entityId]
        if (!binding) return
        const raw = values[binding.valueKey]
        if (typeof raw === 'string' && raw.trim().length > 0) {
          const normalized = raw.trim()
          if (next[entityId] !== normalized) {
            next[entityId] = normalized
            changed = true
          }
        }
      })
      return changed ? next : prev
    })
  }, [customFieldsetBindings, resolvedEntityIds, values])

  const { cfFields, customFieldLayout } = React.useMemo(() => {
    if (!cfDefinitions.length) return { cfFields: [], customFieldLayout: [] as CustomFieldEntityLayout[] }
    const fieldsetsByEntity = cfMetadata?.fieldsetsByEntity ?? {}
    const entitySettings = cfMetadata?.entitySettings ?? {}
    const aggregated: CrudField[] = []
    const layout: CustomFieldEntityLayout[] = []
    const defsByEntity = new globalThis.Map<string, CustomFieldDefDto[]>()
    cfDefinitions.forEach((def) => {
      const entityId = typeof def.entityId === 'string' && def.entityId.trim().length
        ? def.entityId.trim()
        : resolvedEntityIds[0]
      if (!entityId) return
      const bucket = defsByEntity.get(entityId) ?? []
      bucket.push(def)
      defsByEntity.set(entityId, bucket)
    })

    const buildSection = (
      entityId: string,
      fieldsetCode: string | null,
      defList: CustomFieldDefDto[],
      fieldset?: CustomFieldsetDto,
    ): CustomFieldSectionLayout | null => {
      if (!defList.length) return null
      const groupsMap = new globalThis.Map<string, CustomFieldGroupLayout>()
      const order: string[] = []
      const fieldsetGroupMap = new globalThis.Map<string, { title?: string; hint?: string; code: string }>()
      if (Array.isArray(fieldset?.groups)) {
        fieldset.groups.forEach((group) => {
          if (!group?.code) return
          fieldsetGroupMap.set(group.code, { code: group.code, title: group.title, hint: group.hint })
        })
      }
      const sortedDefs = [...defList]
        .filter((definition) => isDefVisible(definition, acceptedSectionPolicy ? 'section-form' : 'form'))
        .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))
      const ensureBucket = (code: string | null, def: CustomFieldDefDto): CustomFieldGroupLayout => {
        const key = code ?? '__default__'
        let bucket = groupsMap.get(key)
        if (!bucket) {
          const fallbackMeta = code ? fieldsetGroupMap.get(code) : undefined
          const directMeta = code ? def.group : undefined
          const label =
            code === null
              ? undefined
              : directMeta?.title || fallbackMeta?.title || directMeta?.code || fallbackMeta?.code || code
          const hint = directMeta?.hint || fallbackMeta?.hint
          bucket = { code, label, hint, fields: [] }
          groupsMap.set(key, bucket)
          order.push(key)
        } else if (code && !bucket.label) {
          const fallbackMeta = fieldsetGroupMap.get(code)
          const directMeta = def.group ?? undefined
          bucket.label = directMeta?.title || fallbackMeta?.title || directMeta?.code || fallbackMeta?.code || bucket.label
          bucket.hint = directMeta?.hint || fallbackMeta?.hint || bucket.hint
        }
        return bucket
      }
      sortedDefs.forEach((definition) => {
        const builtField = buildFormFieldFromCustomFieldDef(definition, { bareIds: customEntity })
        const field = builtField ? applyRecordAccessToField(builtField, recordAccess) : null
        if (!field) return
        aggregated.push(field)
        const bucket = ensureBucket(definition.group?.code ?? null, definition)
        bucket.fields.push(field)
      })
      const groups = order
        .map((key) => groupsMap.get(key)!)
        .filter((group) => group.fields.length > 0)
      if (!groups.length) return null
      return {
        entityId,
        fieldsetCode,
        fieldset,
        title: fieldset?.label ?? customFieldsLabel,
        description: fieldset?.description,
        groups,
      }
    }

    const entityIds = resolvedEntityIds.length ? resolvedEntityIds : Array.from(defsByEntity.keys())
    entityIds.forEach((entityId) => {
      const resolveText = (text: string | undefined, path: string) =>
        text && resolveCustomFieldText ? resolveCustomFieldText(text, { entityId, path }) : text
      const defsForEntity = (defsByEntity.get(entityId) ?? []).map((definition) => ({
        ...definition,
        label: resolveText(definition.label, `fields.${definition.key}.label`),
        description: resolveText(definition.description, `fields.${definition.key}.description`),
        group: definition.group ? {
          ...definition.group,
          title: resolveText(definition.group.title, `fields.${definition.key}.group.title`),
          hint: resolveText(definition.group.hint, `fields.${definition.key}.group.hint`),
        } : undefined,
      }))
      if (!defsForEntity.length) return
      const availableFieldsets = (fieldsetsByEntity[entityId] ?? []).map((fieldset) => ({
        ...fieldset,
        label: resolveText(fieldset.label, `fieldsets.${fieldset.code}.label`) ?? fieldset.label,
        description: resolveText(fieldset.description, `fieldsets.${fieldset.code}.description`),
        groups: fieldset.groups?.map((group) => ({
          ...group,
          title: resolveText(group.title, `fieldsets.${fieldset.code}.groups.${group.code}.title`),
          hint: resolveText(group.hint, `fieldsets.${fieldset.code}.groups.${group.code}.hint`),
        })),
      }))
      const hasFieldsets = availableFieldsets.length > 0
      const singleFieldsetPerRecord =
        entitySettings[entityId]?.singleFieldsetPerRecord !== false
      const defsByFieldset = new globalThis.Map<string | null, CustomFieldDefDto[]>()
      defsForEntity.forEach((def) => {
        const memberships = Array.isArray(def.fieldsets)
          ? def.fieldsets
              .filter((entry): entry is string => typeof entry === 'string')
              .map((entry) => entry.trim())
              .filter((entry) => entry.length > 0)
          : []
        if (memberships.length > 0) {
          memberships.forEach((code) => {
            const bucket = defsByFieldset.get(code) ?? []
            bucket.push(def)
            defsByFieldset.set(code, bucket)
          })
          return
        }
        const code = typeof def.fieldset === 'string' && def.fieldset.trim().length > 0 ? def.fieldset.trim() : null
        const bucket = defsByFieldset.get(code) ?? []
        bucket.push(def)
        defsByFieldset.set(code, bucket)
      })
      const sections: CustomFieldSectionLayout[] = []

      const createEmptySection = (code: string | null): CustomFieldSectionLayout => {
        const fieldset = code ? availableFieldsets.find((fs) => fs.code === code) : undefined
        return {
          entityId,
          fieldsetCode: code,
          fieldset,
          title: fieldset?.label ?? customFieldsLabel,
          description: fieldset?.description,
          groups: [],
        }
      }

      if (!hasFieldsets) {
        const fallbackDefs =
          defsByFieldset.get(null) ?? Array.from(defsByFieldset.values()).flat()
        const section = buildSection(entityId, null, fallbackDefs, undefined)
        if (section) sections.push(section)
      } else if (singleFieldsetPerRecord) {
        const availableCodes = availableFieldsets.map((fs) => fs.code)
        const activeFieldset =
          cfFieldsetSelections[entityId] && availableCodes.includes(cfFieldsetSelections[entityId]!)
            ? cfFieldsetSelections[entityId]
            : availableFieldsets[0]?.code ?? null
        const targetDefs = activeFieldset ? defsByFieldset.get(activeFieldset) ?? [] : defsByFieldset.get(null) ?? []
        const targetSection = activeFieldset
          ? buildSection(
              entityId,
              activeFieldset,
              targetDefs,
              availableFieldsets.find((fs) => fs.code === activeFieldset),
            )
          : buildSection(entityId, null, targetDefs, undefined)
        if (targetSection) {
          sections.push(targetSection)
        } else if (activeFieldset) {
          sections.push(createEmptySection(activeFieldset))
        }
        const unassigned = defsByFieldset.get(null)
        if (unassigned?.length && activeFieldset) {
          const generalSection = buildSection(entityId, null, unassigned, undefined)
          if (generalSection) sections.push(generalSection)
        }
      } else {
        availableFieldsets.forEach((fieldset) => {
          const list = defsByFieldset.get(fieldset.code) ?? []
          const section = buildSection(entityId, fieldset.code, list, fieldset)
          if (section) sections.push(section)
        })
        const unassigned = defsByFieldset.get(null)
        if (unassigned?.length) {
          const section = buildSection(entityId, null, unassigned, undefined)
          if (section) sections.push(section)
        }
      }

      if (!sections.length && hasFieldsets) {
        const fallbackCode = availableFieldsets[0]?.code ?? null
        sections.push(createEmptySection(fallbackCode))
      }

      layout.push({
        entityId,
        sections,
        availableFieldsets,
        singleFieldsetPerRecord,
        hasFieldsets,
        activeFieldset: cfFieldsetSelections[entityId] ?? availableFieldsets[0]?.code ?? null,
      })
    })

    return { cfFields: aggregated, customFieldLayout: layout }
  }, [
    cfDefinitions, acceptedSectionPolicy,
    cfFieldsetSelections,
    customEntity,
    resolveCustomFieldText,
    customFieldsLabel,
    cfMetadata,
    resolvedEntityIds,
    recordAccess,
  ])

  const injectedFieldDefinitions = React.useMemo<InjectionFieldDefinition[]>(() => {
    const definitions: InjectionFieldDefinition[] = []
    for (const widget of injectedFieldWidgets) {
      if (!('fields' in widget) || widget.metadata?.enabled === false) continue
      for (const field of widget.fields ?? []) {
        definitions.push({ ...field, group: injectionGroupAliases?.[field.group] ?? field.group })
      }
    }
    return definitions
  }, [injectedFieldWidgets, injectionGroupAliases])

  const injectedFieldPlacements = React.useMemo(() => {
    const placements = new Map<string, InjectedFieldWidgetPlacement | undefined>()
    for (const widget of injectedFieldWidgets) {
      if (!('fields' in widget)) continue
      for (const field of widget.fields ?? []) {
        placements.set((field as InjectionFieldDefinition).id, widget.placement)
      }
    }
    return placements
  }, [injectedFieldWidgets])

  const groupsWithInjectedFields = React.useMemo(() => {
    if (!groups || groups.length === 0 || injectedFieldDefinitions.length === 0) return groups
    return placeInjectedFieldsInGroups(groups, injectedFieldDefinitions, injectedFieldPlacements, (definition) => {
      if (process.env.NODE_ENV !== 'production') {
        logger.warn('Injected field targets a group that does not exist; appended to the last plain-field group', { fieldId: definition.id, group: definition.group })
      }
    })
  }, [groups, injectedFieldDefinitions, injectedFieldPlacements])

  const injectedFieldContext = React.useMemo<FieldContext>(() => {
    const recordValues = values as Record<string, unknown>
    const organizationId = typeof recordValues.organizationId === 'string' ? recordValues.organizationId : null
    const tenantId = typeof recordValues.tenantId === 'string' ? recordValues.tenantId : null
    const userId = typeof recordValues.userId === 'string' ? recordValues.userId : null
    return {
      organizationId,
      tenantId,
      userId,
      record: recordValues,
    }
  }, [values])

  const hiddenBaseFieldIds = React.useMemo(() => {
    const hidden = new Set<string>()
    const recordValues = values as Record<string, unknown>
    for (const field of fields) {
      if (!evaluateFieldVisibility(field.visibleWhen, recordValues)) {
        hidden.add(field.id)
      }
    }
    return hidden
  }, [fields, values])

  // Joined key so a host passing a fresh array literal each render does not
  // invalidate every memo that depends on the resolved set.
  const hiddenGroupIdsKey = (hiddenGroupIds ?? []).join('\0')
  const hiddenGroupIdSet = React.useMemo(
    () => (hiddenGroupIdsKey ? new Set(hiddenGroupIdsKey.split('\0')) : EMPTY_HIDDEN_GROUP_IDS),
    [hiddenGroupIdsKey],
  )

  const placedCustomFieldIds = React.useMemo(() => {
    const placed = new Set<string>()
    for (const other of (groups ?? [])) {
      if (other.kind === 'customFields' || !other.fields) continue
      for (const entry of other.fields) {
        if (typeof entry === 'string') placed.add(entry)
        else if (entry && typeof (entry as CrudField).id === 'string') placed.add((entry as CrudField).id)
      }
    }
    return placed
  }, [groups])

  const getGroupCustomFieldControls = React.useCallback((groupId: string, available: CrudField[]) => {
    const owned = sectionCustomFields?.keysBySection.get(groupId)
    if (!sectionCustomFields && !placedCustomFieldIds.size) return available
    return available.filter(({ id }) => !placedCustomFieldIds.has(id)
      && (!sectionCustomFields || owned?.has(customEntity ? id : id.slice(3))))
  }, [sectionCustomFields, placedCustomFieldIds, customEntity])

  // Field ids that appear in a hidden group and in no visible one. Those controls
  // are never rendered, so gating submit on them would strand the user with an
  // error they cannot reach — the same reason `hiddenBaseFieldIds` exists for
  // `visibleWhen`. A field shared with a visible group stays validated.
  const hiddenGroupFieldIds = React.useMemo(() => {
    if (hiddenGroupIdSet.size === 0) return EMPTY_HIDDEN_GROUP_IDS
    const groupFieldIds = (group: CrudFormGroup): string[] => {
      if (group.kind === 'customFields') {
        return getGroupCustomFieldControls(group.id, cfFields).map((field) => field.id)
      }
      return (group.fields ?? []).map((entry) => (typeof entry === 'string' ? entry : entry.id))
    }
    const hidden = new Set<string>()
    const visible = new Set<string>()
    for (const group of groupsWithInjectedFields ?? []) {
      const target = hiddenGroupIdSet.has(group.id) ? hidden : visible
      for (const fieldId of groupFieldIds(group)) target.add(fieldId)
    }
    for (const fieldId of visible) hidden.delete(fieldId)
    return hidden
  }, [cfFields, groupsWithInjectedFields, hiddenGroupIdSet, getGroupCustomFieldControls])

  const hiddenInjectedFieldIds = React.useMemo(() => {
    const hidden = new Set<string>()
    for (const definition of injectedFieldDefinitions) {
      if (!evaluateInjectedVisibility(definition.visibleWhen, values as Record<string, unknown>, injectedFieldContext)) {
        hidden.add(definition.id)
      }
    }
    return hidden
  }, [injectedFieldContext, injectedFieldDefinitions, values])
  const injectedFieldIdSet = React.useMemo(
    () => new Set(injectedFieldDefinitions.map((definition) => definition.id)),
    [injectedFieldDefinitions],
  )
  // An injected field may reuse a host-declared field id to replace the host's built-in
  // input for that field (the later, injected entry wins in `fieldById`) — e.g.
  // `customer_groups`' `GroupPickerField` replacing catalog's plain-text `customerGroupId`.
  // Such a field is still a host schema field, so its value must reach `coreValues` and the
  // host `onSubmit` payload. Only an injected field with NO host-declared counterpart is an
  // "extra" field that is stripped before schema validation/submission (widgets still see
  // it via `onBeforeSave`/`onSave`). See UPGRADE_NOTES.md (0.8.1). Host fields declared
  // inline in `groups[].fields` count as host-declared too.
  const hostFieldIdSet = React.useMemo(() => {
    const ids = new Set(fields.map((field) => field.id))
    for (const group of groups ?? []) {
      for (const entry of group.fields ?? []) {
        if (typeof entry !== 'string') ids.add(entry.id)
      }
    }
    return ids
  }, [fields, groups])
  const injectedOnlyFieldIdSet = React.useMemo(
    () => new Set(Array.from(injectedFieldIdSet).filter((id) => !hostFieldIdSet.has(id))),
    [injectedFieldIdSet, hostFieldIdSet],
  )

  const projectWidgetValues = React.useCallback((source: Record<string, unknown>) => {
    const projected = { ...source }
    const updatePath = (record: Record<string, unknown>, segments: string[], value: unknown, remove: boolean): Record<string, unknown> => {
      const [segment, ...rest] = segments
      if (!segment || segments.some(isProtoPollutingKey)) return record
      const next = { ...record }
      if (!rest.length) {
        if (remove) delete next[segment]
        else next[segment] = value
      } else {
        const child = next[segment]
        next[segment] = updatePath(child && typeof child === 'object' && !Array.isArray(child) ? child as Record<string, unknown> : {}, rest, value, remove)
      }
      return next
    }
    for (const definition of injectedFieldDefinitions) {
      const hidden = hiddenInjectedFieldIds.has(definition.id)
      if (hidden) delete projected[definition.id]
      const segments = definition.id.split('.')
      if (segments.length < 2 || !isResponseEnricherNamespace(segments[0])) continue
      if (!hidden && !Object.prototype.hasOwnProperty.call(source, definition.id)) continue
      Object.assign(projected, updatePath(projected, segments, source[definition.id], hidden))
    }
    return projected
  }, [hiddenInjectedFieldIds, injectedFieldDefinitions])

  const injectedNamespaceSet = React.useMemo(() => new Set(
    Array.from(injectedOnlyFieldIdSet)
      .map((id) => id.split('.')[0])
      .filter((namespace) => isResponseEnricherNamespace(namespace) && !hostFieldIdSet.has(namespace)),
  ), [hostFieldIdSet, injectedOnlyFieldIdSet])

  const projectNativeValues = React.useCallback((source: Record<string, unknown>) => {
    const projected = { ...source }
    for (const key of Object.keys(projected)) {
      if (injectedNamespaceSet.has(key.split('.')[0]) || injectedOnlyFieldIdSet.has(key)) delete projected[key]
    }
    return projected
  }, [injectedNamespaceSet, injectedOnlyFieldIdSet])

  const injectedCrudFields = React.useMemo<CrudField[]>(() => {
    return injectedFieldDefinitions.map((definition) => {
      // InjectedField renders its own i18n-resolved <Label> for every field type
      // except a custom component (type 'custom' + customComponent). Suppress the
      // CrudForm row label in those cases so it is not rendered twice (#3047).
      const injectedFieldRendersOwnLabel = !(definition.type === 'custom' && definition.customComponent)
      return {
        id: definition.id,
        label: injectedFieldRendersOwnLabel ? '' : definition.label,
        type: 'custom',
        readOnly: definition.readOnly,
        component: ({ value, setValue, values: formValues }) => (
          <InjectedField
            field={definition}
            value={value}
            onChange={(_, nextValue) => setValue(nextValue)}
            context={injectedFieldContext}
            formData={(formValues ?? values) as Record<string, unknown>}
          />
        ),
      }
    })
  }, [injectedFieldContext, injectedFieldDefinitions, values])

  const allFields = React.useMemo(() => {
    const base = [...fields, ...injectedCrudFields]

    if (groups) {
      const provided = new Set(base.map(f => f.id))
      for (const group of groups) {
        if (!group.fields) continue
        for (const entry of group.fields) {
          if (typeof entry === 'string') continue
          if (!provided.has(entry.id)) {
            provided.add(entry.id)
            base.push(entry)
          }
        }
      }
    }
    if (!cfFields.length) return base
    const provided = new Set(base.map(f => f.id))
    const extras = cfFields.filter(f => !provided.has(f.id))
    return [...base, ...extras]
  }, [fields, injectedCrudFields, cfFields, groups])

  const fieldById = React.useMemo(() => {
    return new globalThis.Map(allFields.map((f) => [f.id, f]))
  }, [allFields])

  // Declared base fields whose id is a dot-path (e.g. `metadata.category`).
  // Injected-only and custom (cf) fields already get dot-path/cf-path hydration and
  // are excluded here so their dedicated handling is preserved; an injected field
  // that reuses a host field id stays a host field and is collapsed. CrudForm hydrates
  // these flat keys from nested initial values on load and projects them back into
  // nested objects before schema.safeParse on submit. See issue #2503.
  const dotPathBaseFieldIds = React.useMemo(() => {
    const ids = new Set<string>()
    const cfFieldIds = new Set(cfFields.map((field) => field.id))
    for (const field of allFields) {
      const fieldId = field.id
      if (!fieldId.includes('.')) continue
      if (injectedOnlyFieldIdSet.has(fieldId)) continue
      if (fieldId.startsWith('cf_') || fieldId.startsWith('cf:')) continue
      if (cfFieldIds.has(fieldId)) continue
      ids.add(fieldId)
    }
    return ids
  }, [allFields, injectedOnlyFieldIdSet, cfFields])

  const validateFieldOnBlur = React.useCallback(async (
    fieldId: string,
    sourceValues?: CrudFormValues<TValues>,
  ) => {
    if (formReadOnly) return
    const field = fieldById.get(fieldId)
    if (!field || field.disabled) return
    if (hiddenBaseFieldIds.has(fieldId) || hiddenInjectedFieldIds.has(fieldId)) return
    if (hiddenGroupFieldIds.has(fieldId)) return
    if (!everEditedFieldIdsRef.current.has(fieldId)) return

    const validationRunId = (validationRunByFieldRef.current.get(fieldId) ?? 0) + 1
    validationRunByFieldRef.current.set(fieldId, validationRunId)
    const validationFieldRevision = fieldRevisionByIdRef.current.get(fieldId) ?? 0
    const validationFormGeneration = formGenerationRef.current
    const isValidationCurrent = () =>
      isMountedRef.current &&
      formGenerationRef.current === validationFormGeneration &&
      validationRunByFieldRef.current.get(fieldId) === validationRunId &&
      (fieldRevisionByIdRef.current.get(fieldId) ?? 0) === validationFieldRevision

    const nextValues = sourceValues ?? valuesRef.current
    const nextFieldErrors: Record<string, string> = {}
    const requiredMessage = t('ui.forms.errors.required')
    const value = nextValues[fieldId]
    const isArray = Array.isArray(value)
    const isString = typeof value === 'string'
    const empty =
      value === undefined ||
      value === null ||
      (isString && value.trim() === '') ||
      (isArray && value.length === 0) ||
      (field.type === 'checkbox' && value !== true)

    if (!acceptedSectionPolicy && field.required && empty) {
      nextFieldErrors[fieldId] = requiredMessage
    } else if (hasInvalidNumericValue(field, value)) {
      nextFieldErrors[fieldId] = t('ui.forms.errors.invalidType')
    }

    const customFieldKey = customEntity
      ? cfDefinitions.some((definition) => definition.key === fieldId)
        ? fieldId
        : null
      : fieldId.startsWith('cf_')
        ? fieldId.replace(/^cf_/, '')
        : null

    if (!Object.keys(nextFieldErrors).length && customFieldKey) {
      const defsForField = cfDefinitions.filter((definition) => definition.key === customFieldKey)
      if (defsForField.length) {
        try {
          const { validateValuesAgainstDefs } = await import('@open-mercato/shared/modules/entities/validation')
          const validationResult = validateValuesAgainstDefs(
            { [customFieldKey]: value },
            mapDefsForValidation(defsForField),
          )
          if (!validationResult.ok) {
            const normalizedFieldErrors = customEntity
              ? Object.fromEntries(
                  Object.entries(validationResult.fieldErrors).map(([key, message]) => [
                    key.replace(/^cf_/, ''),
                    String(message),
                  ]),
                )
              : Object.fromEntries(
                  Object.entries(validationResult.fieldErrors).map(([key, message]) => [key, String(message)]),
                )
            const transformedErrors = await transformValidationErrors(normalizedFieldErrors)
            Object.assign(nextFieldErrors, translateValidationErrors(transformedErrors))
          }
        } catch {
          // ignore client-side custom field validation if helper is unavailable
        }
      }
    }

    if (!acceptedSectionPolicy && !Object.keys(nextFieldErrors).length && schema) {
      const widgetValues = { ...(nextValues as Record<string, unknown>) }
      for (const hiddenId of hiddenInjectedFieldIds) {
        delete widgetValues[hiddenId]
      }
      const coreValues = projectNativeValues(widgetValues)
      const result = schema.safeParse(collapseDotPathFields(coreValues, dotPathBaseFieldIds))
      if (!result.success) {
        const schemaFieldErrors: Record<string, string> = {}
        result.error.issues.forEach((issue) => {
          const path = serializeIssuePath(issue.path)
          if (!path) return
          if (
            path === fieldId ||
            path.startsWith(`${fieldId}.`) ||
            fieldId.startsWith(`${path}.`)
          ) {
            schemaFieldErrors[path] = issue.message
          }
        })
        if (Object.keys(schemaFieldErrors).length) {
          const transformedErrors = await transformValidationErrors(schemaFieldErrors)
          Object.assign(
            nextFieldErrors,
            translateValidationErrors(transformedErrors, collectSchemaFieldIssues(result.error.issues)),
          )
        }
      }
    }

    if (!isValidationCurrent()) return
    setErrors((prev) => {
      const next = Object.fromEntries(
        Object.entries(prev).filter(([existingFieldId]) => !(
          existingFieldId === fieldId ||
          existingFieldId.startsWith(`${fieldId}.`) ||
          fieldId.startsWith(`${existingFieldId}.`)
        )),
      )
      for (const [key, message] of Object.entries(nextFieldErrors)) {
        next[key] = message
      }
      const same =
        Object.keys(next).length === Object.keys(prev).length &&
        Object.entries(next).every(([key, message]) => prev[key] === message)
      return same ? prev : next
    })
  }, [
    acceptedSectionPolicy,
    cfDefinitions,
    customEntity,
    dotPathBaseFieldIds,
    fieldById,
    formReadOnly,
    hiddenBaseFieldIds,
    hiddenGroupFieldIds,
    hiddenInjectedFieldIds,
    injectedOnlyFieldIdSet,
    mapDefsForValidation,
    schema,
    t,
    transformValidationErrors,
    translateValidationErrors,
  ])

  const allFieldsRef = React.useRef(allFields)
  allFieldsRef.current = allFields

  const dynamicOptionLoaderKey = React.useMemo(() => {
    return allFields
      .filter(f => f.type !== 'custom' && typeof (f as CrudBuiltinField).loadOptions === 'function')
      .map(f => f.id)
      .join('\0')
  }, [allFields])

  const injectionGroupCards = React.useMemo<CrudFormGroup[]>(() => {
    if (!injectionWidgets || injectionWidgets.length === 0) return []
    const pairs = injectionWidgets
      .filter((widget) => (widget.placement?.kind ?? 'stack') === 'group')
      .map((widget) => {
        const priority = typeof widget.placement?.priority === 'number' ? widget.placement.priority : 0
        const group: CrudFormGroup = {
          id: `widget:${widget.widgetId}`,
          title: widget.placement?.groupLabel ?? widget.module.metadata.title,
          description: widget.placement?.groupDescription ?? widget.module.metadata.description,
          column: widget.placement?.column === 2 ? 2 : 1,
          component: () => (
            <widget.module.Widget
              context={injectionContext}
              data={values as unknown as CrudFormValues<TValues>}
              onDataChange={(next) => {
                if (formReadOnlyRef.current) return
                draftRevisionRef.current += 1
                pendingFollowUpRef.current = null
                setFollowUpFailure(null)
                clearSubmitNavigationBypass()
                setValues(next as CrudFormValues<TValues>)
              }}
              disabled={pending || formReadOnly}
            />
          ),
        }
        return { group, priority }
      })
    pairs.sort((a, b) => b.priority - a.priority)
    return pairs.map((p) => p.group)
  }, [clearSubmitNavigationBypass, formReadOnly, injectionWidgets, injectionContext, pending, setValues, values])
  
  const shouldAutoGroup = (!groupsWithInjectedFields || groupsWithInjectedFields.length === 0) && injectionGroupCards.length > 0
  const declaredGroupsForLayout = React.useMemo(() => {
    const baseGroups = groupsWithInjectedFields && groupsWithInjectedFields.length ? groupsWithInjectedFields : []
    const autoGroup = shouldAutoGroup ? [{ id: '__auto-fields__', fields: allFields }] as CrudFormGroup[] : []
    return [...(baseGroups.length ? baseGroups : autoGroup), ...injectionGroupCards]
  }, [allFields, groupsWithInjectedFields, injectionGroupCards, shouldAutoGroup])

  // Hiding is applied at this single chokepoint: the grouped layout, the sortable
  // order, collapsible auto-expand, the autofocus scan and both column renders all
  // derive from `resolvedGroupsForLayout`, so filtering here keeps hidden groups
  // out of every one of them without threading a flag through each call site.
  const resolvedGroupsForLayout = React.useMemo(() => {
    if (hiddenGroupIdSet.size === 0) return declaredGroupsForLayout
    return declaredGroupsForLayout.filter((group) => !hiddenGroupIdSet.has(group.id))
  }, [declaredGroupsForLayout, hiddenGroupIdSet])

  React.useEffect(() => {
    if (process.env.NODE_ENV === 'production' || hiddenGroupIdSet.size === 0) return
    const declaredIds = new Set(declaredGroupsForLayout.map((group) => group.id))
    for (const hiddenId of hiddenGroupIdSet) {
      if (!declaredIds.has(hiddenId)) {
        logger.warn('hiddenGroupIds names a group that does not exist on this form', { groupId: hiddenId })
      }
    }
  }, [declaredGroupsForLayout, hiddenGroupIdSet])

  // Keyed off the DECLARED groups, not the filtered ones: testing
  // `resolvedGroupsForLayout.length > 0` would drop a fully-hidden form into the
  // ungrouped branch and render every field flat — the opposite of hiding them.
  const useGroupedLayout = Boolean(acceptedSectionPolicy) || declaredGroupsForLayout.length > 0

  // Sortable group order. Keyed off the DECLARED ids, not the filtered ones:
  // `useGroupOrder` prunes every saved id missing from its defaults and writes the
  // pruned list back to localStorage on the next reorder, so passing the filtered
  // list would permanently erase a hidden group's saved position — a persisted side
  // effect from a presentation-only prop. Hidden ids are inert downstream: the
  // rendered order sorts `resolvedGroupsForLayout` by index into this list, and the
  // sortable context is built from the visible groups only.
  const defaultGroupIds = React.useMemo(() => declaredGroupsForLayout.map((g) => g.id), [declaredGroupsForLayout])
  const { orderedIds: sortedGroupIds, reorder: reorderGroups } = useGroupOrder(
    sortablePageType,
    defaultGroupIds, acceptedSectionPolicy && crudFormSectionScope(acceptedSectionPolicy.identity),
  )
  const sortableSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(GuardedKeyboardSensor),
  )
  const handleGroupDragEnd = React.useCallback((event: DragEndEvent) => {
    const { active, over } = event
    if (!over || active.id === over.id) return
    const oldIndex = sortedGroupIds.indexOf(String(active.id))
    const newIndex = sortedGroupIds.indexOf(String(over.id))
    if (oldIndex !== -1 && newIndex !== -1) reorderGroups(oldIndex, newIndex)
  }, [sortedGroupIds, reorderGroups])

  // Auto-expand collapsed groups that contain validation errors
  React.useEffect(() => {
    if (!collapsibleGroupsEnabled || Object.keys(errors).length === 0) return
    const errorFieldIds = new Set(Object.keys(errors))
    for (const g of resolvedGroupsForLayout) {
      const groupFieldIds = (g.fields ?? []).map((f) => (typeof f === 'string' ? f : f.id))
      const hasError = groupFieldIds.some((id) => errorFieldIds.has(id))
      if (hasError) {
        groupCollapseRefs.current.get(g.id)?.expand()
      }
    }
  }, [errors, collapsibleGroupsEnabled, resolvedGroupsForLayout])

  const stackedInjectionWidgets = React.useMemo(
    () => (injectionWidgets ?? []).filter((widget) => (widget.placement?.kind ?? 'stack') === 'stack'),
    [injectionWidgets],
  )

  const resolveGroupFields = React.useCallback((g: CrudFormGroup): CrudField[] => {
    if (g.kind === 'customFields') {
      return getGroupCustomFieldControls(g.id, cfFields)
    }

    const src = g.fields || []
    const result: CrudField[] = []

    for (const item of src) {
      if (typeof item === 'string') {
        const found = fieldById.get(item)
        if (found) result.push(found)
      } else if (item) {
        result.push(item as CrudField)
      }
    }

    return result
  }, [cfFields, fieldById, getGroupCustomFieldControls])

  const inlineErrorFieldIds = React.useMemo(() => {
    const layoutFields = useGroupedLayout
      ? resolvedGroupsForLayout.flatMap((group) => {
        if (group.kind === 'customFields') return isLoadingCustomFields ? [] : resolveGroupFields(group)
        return group.bare ? [] : resolveGroupFields(group)
      })
      : allFields
    return new Set(layoutFields.filter(({ id, disabled }) => (
      !disabled && !hiddenBaseFieldIds.has(id) && !hiddenInjectedFieldIds.has(id)
    )).map(({ id }) => id))
  }, [allFields, hiddenBaseFieldIds, hiddenInjectedFieldIds, isLoadingCustomFields, resolveGroupFields, resolvedGroupsForLayout, useGroupedLayout])

  const customFieldsManageHref = React.useMemo(() => buildCustomFieldsManageHref(primaryEntityId), [buildCustomFieldsManageHref, primaryEntityId])

  const customFieldsEmptyState = React.useMemo(() => {
    const text = t('entities.customFields.empty')
    const action = t('entities.customFields.addFirst')
    return (
      <div className="rounded-md border border-dashed border-muted-foreground/50 bg-muted/30 px-3 py-4 text-sm text-muted-foreground">
        <span>{text} </span>
        {hideCustomFieldManagement || formReadOnly ? null : customFieldsManageHref ? (
          <Link href={customFieldsManageHref} className="font-medium text-primary hover:underline">
            {action}
          </Link>
        ) : (
          <span className="font-medium text-foreground">{action}</span>
        )}
      </div>
    )
  }, [customFieldsManageHref, formReadOnly, hideCustomFieldManagement, t])

  const firstFieldId = React.useMemo(() => {
    if (useGroupedLayout) {
      const col1: CrudFormGroup[] = []
      const col2: CrudFormGroup[] = []

      for (const g of resolvedGroupsForLayout) {
        if ((g.column ?? 1) === 2) col2.push(g)
        else col1.push(g)
      }

      const scan = (list: CrudFormGroup[]) => {
        for (const group of list) {
          const resolved = resolveGroupFields(group)
          for (const field of resolved) {
            if (field?.id && !field.disabled) return field.id
          }
        }
        return null as string | null
      }

      const fromCol1 = scan(col1)
      if (fromCol1) return fromCol1
      const fromCol2 = scan(col2)
      if (fromCol2) return fromCol2
    }

    // `allFields` is unfiltered, so a form whose groups are all hidden would fall
    // through to a field that renders nowhere and hand autofocus a target the user
    // cannot reach.
    for (const field of allFields) {
      if (field?.id && !field.disabled && !hiddenGroupFieldIds.has(field.id)) return field.id
    }
    return null
  }, [allFields, hiddenGroupFieldIds, resolveGroupFields, resolvedGroupsForLayout, useGroupedLayout])

  const isFormSubmitDisabled = React.useCallback((form: HTMLFormElement | null): boolean => {
    if (!form) return false
    const controls = new Set<HTMLButtonElement | HTMLInputElement>()
    form.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button[type="submit"], input[type="submit"]').forEach((el) => {
      if (el.form === form || !el.getAttribute('form')) controls.add(el)
    })
    if (form.id && typeof document !== 'undefined') {
      const cssApi = typeof globalThis !== 'undefined'
        ? (globalThis as { CSS?: { escape?: (value: string) => string } }).CSS
        : undefined
      const escapedId = typeof cssApi?.escape === 'function'
        ? cssApi.escape(form.id)
        : form.id.replace(/["\\]/g, '\\$&')
      document.querySelectorAll<HTMLElement>(`[form="${escapedId}"]`).forEach((el) => {
        if (
          (el instanceof HTMLButtonElement && el.type === 'submit')
          || (el instanceof HTMLInputElement && el.type === 'submit')
        ) {
          controls.add(el)
        }
      })
    }
    if (controls.size === 0) return false
    return Array.from(controls).every((el) => (
      Boolean(el.disabled)
      || el.getAttribute('aria-disabled') === 'true'
    ))
  }, [])

  const requestSubmit = React.useCallback(() => {
    if (formReadOnlyRef.current || formReadOnly || !canSubmit || isLoading || isLoadingCustomFields) return
    if (typeof document === 'undefined') return
    const form = document.getElementById(formId) as HTMLFormElement | null
    if (!form || isFormSubmitDisabled(form)) return
    form.requestSubmit()
  }, [formId, formReadOnly, canSubmit, isLoading, isLoadingCustomFields, isFormSubmitDisabled])

  const handleFormKeyDown = React.useCallback((event: React.KeyboardEvent<HTMLFormElement>) => {
    if (event.defaultPrevented || event.repeat) return
    if (!(event.metaKey || event.ctrlKey) || event.key !== 'Enter') return
    if (event.nativeEvent.isComposing) return
    if (formReadOnly || !canSubmit || pending || isLoading || isLoadingCustomFields) return
    if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return
    if (isFormSubmitDisabled(event.currentTarget)) return
    if (event.target instanceof Element) {
      if (event.target.closest('a[href]')) return
      const button = event.target.closest('button')
      if (button && !button.hasAttribute('data-crud-focus-target') && button.type !== 'submit') return
    }
    event.preventDefault()
    event.stopPropagation()
    requestSubmit()
  }, [canSubmit, formReadOnly, isFormSubmitDisabled, isLoading, isLoadingCustomFields, pending, requestSubmit])

  const handleFormKeyDownCapture = React.useCallback((event: React.KeyboardEvent<HTMLFormElement>) => {
    if (event.defaultPrevented || event.repeat) return
    if (!(event.metaKey || event.ctrlKey) || event.key !== 'Enter') return
    if (event.nativeEvent.isComposing) return
    if (formReadOnly || !canSubmit || pending || isLoading || isLoadingCustomFields) return
    if (isFormSubmitDisabled(event.currentTarget)) return
    const target = event.target instanceof Element ? event.target.closest('[data-slot="select-trigger"]') : null
    if (!target || !event.currentTarget.contains(target)) return
    if (target.getAttribute('aria-expanded') !== 'false') return
    event.preventDefault()
    event.stopPropagation()
    requestSubmit()
  }, [canSubmit, formReadOnly, isFormSubmitDisabled, isLoading, isLoadingCustomFields, pending, requestSubmit])

  const lastFocusedFieldRef = React.useRef<string | null>(null)
  const lastFocusedElementRef = React.useRef<EventTarget | null>(null)

  React.useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return

    if (disableInitialFocus || isLoading || isLoadingCustomFields || formReadOnly) {
      lastFocusedFieldRef.current = null
      return
    }

    if (!firstFieldId) return
    if (lastFocusedFieldRef.current === firstFieldId) return

    const run = () => {
      const form = document.getElementById(formId)
      if (!form) return

      // Do not steal focus if the user is already interacting with any element inside the form
      const active = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null
      if (active && (form.contains(active) || active === lastFocusedElementRef.current)) {
        return
      }

      const container = form.querySelector<HTMLElement>(`[data-crud-field-id="${firstFieldId}"]`)
      const target =
        container?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR) ??
        form.querySelector<HTMLElement>(FOCUSABLE_SELECTOR)

      if (target && typeof target.focus === 'function') {
        target.focus({ preventScroll: true })
        if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
          try {
            target.select()
          } catch {}
        }
        lastFocusedFieldRef.current = firstFieldId
      }
    }

    const frame =
      typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame(run)
        : window.setTimeout(run, 0)

    return () => {
      if (typeof window === 'undefined') return
      if (typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(frame as number)
      } else {
        window.clearTimeout(frame as number)
      }
    }
  }, [disableInitialFocus, firstFieldId, formId, formReadOnly, isLoading, isLoadingCustomFields])

  const updateEditedFieldMarker = React.useCallback((
    id: string,
    nextValue: unknown,
    baselineSource: Record<string, unknown> | undefined = dirtyBaselineValuesRef.current,
  ) => {
    if (
      baselineSource &&
      createDirtyValueSnapshot(baselineSource[id]) === createDirtyValueSnapshot(nextValue)
    ) {
      userEditedFieldIdsRef.current.delete(id)
      return
    }
    userEditedFieldIdsRef.current.add(id)
    everEditedFieldIdsRef.current.add(id)
  }, [])

  const setValue = React.useCallback((id: string, nextValue: unknown) => {
    if (formReadOnlyRef.current || controlsReadOnlyRef.current || fieldsReadOnly || readableReadOnly) return
    const currentValues = valuesRef.current
    if (!Object.is(currentValues[id], nextValue)) {
      draftRevisionRef.current += 1
      fieldRevisionByIdRef.current.set(id, (fieldRevisionByIdRef.current.get(id) ?? 0) + 1)
      pendingFollowUpRef.current = null
      setFollowUpFailure(null)
      clearSubmitNavigationBypass()
      pendingDirtyBaselineCommitRef.current = null
      const baselineSource = dirtyBaselineValuesRef.current ?? (currentValues as Record<string, unknown>)
      updateEditedFieldMarker(id, nextValue, baselineSource)
      if (!(embedded && !trackDirtyWhenEmbedded)) {
        dirtyBaselineSnapshotRef.current ??= createDirtySnapshot(currentValues as Record<string, unknown>)
        dirtyBaselineValuesRef.current = baselineSource
      }
      if (extendedInjectionEventsEnabled) {
        const fieldRevision = (fieldChangeRevisionByFieldRef.current.get(id) ?? 0) + 1
        fieldChangeRevisionByFieldRef.current.set(id, fieldRevision)
        nextFieldChangeEventIdRef.current += 1
        pendingFieldChangeEventsRef.current.push({
          eventId: nextFieldChangeEventIdRef.current,
          fieldId: id,
          fieldValue: nextValue,
          fieldRevision,
          fieldRevisionsAtEnqueue: new Map(fieldChangeRevisionByFieldRef.current),
          formGeneration: fieldChangeFormGenerationRef.current,
        })
        setFieldChangeDispatchVersion((version) => version + 1)
      }
      const nextValues = { ...currentValues, [id]: nextValue } as CrudFormValues<TValues>
      valuesRef.current = nextValues
      setValues((prev) => Object.is(prev[id], nextValue)
        ? prev
        : ({ ...prev, [id]: nextValue } as CrudFormValues<TValues>))
    }
    const isClearedBy = (fieldId: string) =>
      fieldId === id ||
      fieldId.startsWith(`${id}.`) ||
      id.startsWith(`${fieldId}.`)
    // Collect the cleared messages from the committed errors, not inside the
    // `setErrors` updater: React defers that updater to the next render when this
    // component already has a pending update (e.g. the `setValues` call above).
    const currentErrors = errorsRef.current
    const clearedMessages = Object.entries(currentErrors)
      .filter(([fieldId]) => isClearedBy(fieldId))
      .map(([, message]) => message)
    if (clearedMessages.length) {
      errorsRef.current = Object.fromEntries(
        Object.entries(currentErrors).filter(([fieldId]) => !isClearedBy(fieldId)),
      )
    }
    setErrors((prev) => {
      if (!Object.keys(prev).length) return prev
      const nextEntries = Object.entries(prev).filter(([fieldId]) => !isClearedBy(fieldId))
      return nextEntries.length !== Object.keys(prev).length ? Object.fromEntries(nextEntries) : prev
    })
    if (clearedMessages.length) {
      const highlightedMessage = t('ui.forms.errors.highlighted')
      const translatedMessages = new Set(
        clearedMessages
          .map((message) => translateValidationMessage(message))
          .filter((message) => message.trim().length > 0),
      )
      setFormError((prev) => {
        if (typeof prev !== 'string' || !prev) return prev
        const normalized = prev.trim()
        if (!normalized) return null
        if (normalized === highlightedMessage || translatedMessages.has(normalized)) {
          return null
        }
        return prev
      })
    }
  }, [clearSubmitNavigationBypass, embedded, extendedInjectionEventsEnabled, fieldsReadOnly, readableReadOnly, t, trackDirtyWhenEmbedded, translateValidationMessage, updateEditedFieldMarker])

  React.useEffect(() => {
    if (!extendedInjectionEventsEnabled) {
      pendingFieldChangeEventsRef.current = []
      return
    }
    if (!fieldChangeDispatcherMountedRef.current || activeFieldChangeDispatchRef.current) return
    let pendingEvent = pendingFieldChangeEventsRef.current.shift()
    while (pendingEvent && pendingEvent.formGeneration !== fieldChangeFormGenerationRef.current) {
      pendingEvent = pendingFieldChangeEventsRef.current.shift()
    }
    if (!pendingEvent) return
    const dispatchToken = {
      eventId: pendingEvent.eventId,
      formGeneration: pendingEvent.formGeneration,
    }
    activeFieldChangeDispatchRef.current = dispatchToken
    void triggerInjectionEvent('onFieldChange', values as TValues, injectionContextRef.current, {
      fieldId: pendingEvent.fieldId,
      fieldValue: pendingEvent.fieldValue,
    }).then((result) => {
      const isCurrentEvent =
        fieldChangeDispatcherMountedRef.current &&
        fieldChangeFormGenerationRef.current === pendingEvent.formGeneration &&
        fieldChangeRevisionByFieldRef.current.get(pendingEvent.fieldId) === pendingEvent.fieldRevision
      if (!isCurrentEvent) return
      if (!result.ok) return
      const change = result.fieldChange
      if (!change) return
      const candidateUpdates: Record<string, unknown> = { ...(change.sideEffects ?? {}) }
      if (change.value !== undefined) {
        candidateUpdates[pendingEvent.fieldId] = change.value
      }
      const updates: Record<string, unknown> = {}
      for (const [fieldId, value] of Object.entries(candidateUpdates)) {
        if (
          fieldChangeRevisionByFieldRef.current.get(fieldId) !==
          pendingEvent.fieldRevisionsAtEnqueue.get(fieldId)
        ) continue
        updates[fieldId] = value
      }
      if (Object.keys(updates).length > 0) {
        pendingDirtyBaselineCommitRef.current = null
        setValues((prev) => {
          let changed = false
          const next = { ...prev } as Record<string, unknown>
          for (const [key, value] of Object.entries(updates)) {
            if (Object.is(next[key], value)) continue
            next[key] = value
            changed = true
          }
          return changed ? (next as CrudFormValues<TValues>) : prev
        })
      }
      for (const message of change.messages ?? []) {
        flash(message.text, message.severity)
      }
    }).catch((err) => {
      logger.error('Error in onFieldChange', { err })
    }).finally(() => {
      const activeDispatch = activeFieldChangeDispatchRef.current
      if (
        activeDispatch?.eventId === dispatchToken.eventId &&
        activeDispatch.formGeneration === dispatchToken.formGeneration
      ) {
        activeFieldChangeDispatchRef.current = null
      }
      // Re-run the dispatcher only when an edit queued behind this dispatch is
      // still waiting. Bumping unconditionally re-rendered the whole form a
      // second time for every keystroke, even with no widget listening.
      if (
        fieldChangeDispatcherMountedRef.current &&
        fieldChangeFormGenerationRef.current === dispatchToken.formGeneration &&
        pendingFieldChangeEventsRef.current.length > 0
      ) {
        setFieldChangeDispatchVersion((version) => version + 1)
      }
    })
  }, [extendedInjectionEventsEnabled, fieldChangeDispatchVersion, triggerInjectionEvent, values])

  // `validateFieldOnBlur` is rebuilt whenever the form values change. Passing
  // that identity down would invalidate every memoized field control on each
  // keystroke, so the fields get a stable callback that reads the latest one.
  const validateFieldOnBlurRef = React.useRef(validateFieldOnBlur)
  React.useLayoutEffect(() => {
    validateFieldOnBlurRef.current = validateFieldOnBlur
  }, [validateFieldOnBlur])
  const onBlurRequest = React.useCallback((fieldId: string) => {
    void validateFieldOnBlurRef.current(fieldId)
  }, [])

  const handleFieldsetSelectionChange = React.useCallback(
    (entityId: string, nextCode: string | null) => {
      if (formReadOnlyRef.current) return
      // The fieldset selector never renders an empty option, so a user can never
      // pick "no fieldset". An empty/null value here only comes from Radix's
      // hidden native <select>, which fires a spurious onChange when the
      // controlled value is changed programmatically after mount (e.g. when the
      // persisted customFieldsetCode arrives via async initialValues and the
      // binding hydrates the selection). Honoring that reset would wipe both the
      // selection and the bound value, collapsing the form back to the default
      // fieldset (#2646). Ignore it.
      if (!nextCode) return
      setCfFieldsetSelections((prev) => ({ ...prev, [entityId]: nextCode }))
      const bindingKey = customFieldsetBindings?.[entityId]?.valueKey
      if (bindingKey) {
        setValue(bindingKey, nextCode)
      }
    },
    [customFieldsetBindings, setValue],
  )

  const handleOpenFieldsetEditor = React.useCallback(
    (entityId: string, fieldsetCode: string | null, view: 'entity' | 'fieldset' = 'entity') => {
      if (formReadOnlyRef.current) return
      const href = buildCustomFieldsManageHref(entityId)
      if (!href) return
      if (customFieldsManageMode === 'page') {
        // End-user dialogs skip the nested quick-editor and go straight to the
        // full custom-fields editor page, keeping the unsaved form intact.
        const params = fieldsetCode ? `${href.includes('?') ? '&' : '?'}fieldset=${encodeURIComponent(fieldsetCode)}` : ''
        if (typeof window !== 'undefined') window.open(`${href}${params}`, '_blank', 'noopener')
        return
      }
      setFieldsetEditorTarget({ entityId, fieldsetCode, view })
    },
    [buildCustomFieldsManageHref, customFieldsManageMode],
  )

  const appliedInitialValuesSnapshotRef = React.useRef<string | undefined>(undefined)
  const initialValuesTransformMountedRef = React.useRef(true)
  const dirtyBaselineSnapshotRef = React.useRef<string | undefined>(undefined)
  const dirtyBaselineValuesRef = React.useRef<Record<string, unknown> | undefined>(undefined)
  const pendingDirtyBaselineCommitRef = React.useRef<{
    guardSnapshot?: string
    valuesSnapshot: string
    baselineValues: Record<string, unknown>
  } | null>(null)
  const userEditedFieldIdsRef = React.useRef<Set<string>>(new Set())
  const everEditedFieldIdsRef = React.useRef<Set<string>>(new Set())
  React.useLayoutEffect(() => {
    initialValuesTransformMountedRef.current = true
    return () => {
      initialValuesTransformMountedRef.current = false
    }
  }, [])
  React.useLayoutEffect(() => {
    const pendingBaseline = pendingDirtyBaselineCommitRef.current
    if (!pendingBaseline) return
    pendingDirtyBaselineCommitRef.current = null
    if (
      pendingBaseline.guardSnapshot !== undefined &&
      appliedInitialValuesSnapshotRef.current !== pendingBaseline.guardSnapshot
    ) return
    const committedValues = values as Record<string, unknown>
    if (createDirtySnapshot(committedValues) !== pendingBaseline.valuesSnapshot) return
    dirtyBaselineSnapshotRef.current = createDirtySnapshot(pendingBaseline.baselineValues)
    dirtyBaselineValuesRef.current = { ...pendingBaseline.baselineValues }
  }, [values])
  const incomingFormIdentity = React.useMemo<string | undefined>(() => {
    if (explicitResourceId) return explicitResourceId
    const rawId = (initialValues as Record<string, unknown> | undefined)?.id
    if (typeof rawId === 'string' && rawId.trim().length > 0) return rawId.trim()
    if (typeof rawId === 'number') return String(rawId)
    const vhId = versionHistory?.resourceId
    if (vhId !== undefined && vhId !== null && String(vhId).trim().length > 0) return String(vhId).trim()
    return undefined
  }, [explicitResourceId, initialValues, versionHistory?.resourceId])
  const activeFormIdentityRef = React.useRef<string | undefined>(incomingFormIdentity)

  React.useLayoutEffect(() => {
    if (!initialValues) return
    const snapshot = JSON.stringify({
      identity: incomingFormIdentity ?? null,
      initialValues,
      injectedFieldIds: injectedFieldDefinitions.map((definition) => definition.id),
      injectionWidgetIds: injectionWidgets.map((widget) => `${widget.moduleId}:${widget.widgetId}:${widget.key}`),
      injectionParticipantIds: injectionParticipants.map((widget) => `${widget.moduleId}:${widget.widgetId}:${widget.key}`),
      customFieldMappings: cfDefinitions.map((definition) => definition.key),
      dotPathBaseFieldIds: Array.from(dotPathBaseFieldIds),
    })
    if (appliedInitialValuesSnapshotRef.current === snapshot) return
    appliedInitialValuesSnapshotRef.current = snapshot
    const previousIdentity = activeFormIdentityRef.current
    const isIdentitySwitch = previousIdentity !== undefined && incomingFormIdentity !== previousIdentity
    activeFormIdentityRef.current = incomingFormIdentity
    const initialRecord = initialValues as Record<string, unknown>
    const currentValues = valuesRef.current
    const priorBaseline = dirtyBaselineSnapshotRef.current
    const editedFieldIds = userEditedFieldIdsRef.current
    const hadUnsavedEdits = !isIdentitySwitch && (
      editedFieldIds.size > 0 ||
      priorBaseline !== undefined &&
      createDirtySnapshot(currentValues as Record<string, unknown>) !== priorBaseline
    )
    const mergedValues = (isIdentitySwitch
      ? { ...initialRecord }
      : { ...currentValues }) as CrudFormValues<TValues>
    const mergedRecord = mergedValues as Record<string, unknown>
    if (isIdentitySwitch) {
      userEditedFieldIdsRef.current.clear()
      everEditedFieldIdsRef.current.clear()
      fieldRevisionByIdRef.current.clear()
      validationRunByFieldRef.current.clear()
      draftRevisionRef.current += 1
      formGenerationRef.current += 1
      pendingFollowUpRef.current = null
      setFollowUpFailure(null)
      setAcknowledgedOptimisticLock(null)
      clearSubmitNavigationBypass()
      setErrors({})
      setFormError(null)
      setActiveRejection(false)
      isDirtyRef.current = false
      setHasUnsavedChanges(false)
      setIdentityResetVersion((version) => version + 1)
    } else {
      for (const [key, value] of Object.entries(initialRecord)) {
        if (editedFieldIds.has(key)) continue
        mergedRecord[key] = value
      }
      // Drop untouched keys that existed in the prior baseline/initialValues
      // when they are newly absent from the refreshed record.
      const baselineRecord = dirtyBaselineValuesRef.current
      if (baselineRecord) {
        for (const key of Object.keys(baselineRecord)) {
          if (editedFieldIds.has(key)) continue
          if (Object.prototype.hasOwnProperty.call(initialRecord, key)) continue
          if (dotPathBaseFieldIds.has(key)) continue
          if (key.startsWith('cf_') || key.startsWith('cf:')) continue
          delete mergedRecord[key]
        }
      }
    }
    for (const definition of injectedFieldDefinitions) {
      if (!isIdentitySwitch && editedFieldIds.has(definition.id)) continue
      const extracted = readByDotPath(initialRecord, definition.id)
      if (extracted !== undefined) {
        mergedRecord[definition.id] = extracted
      } else if (isIdentitySwitch) {
        delete mergedRecord[definition.id]
      }
    }
    for (const definition of cfDefinitions) {
      const targetId = customEntity ? definition.key : `cf_${definition.key}`
      if (!targetId) continue
      if (!isIdentitySwitch && editedFieldIds.has(targetId)) continue
      const extracted = readInitialCustomFieldValue(initialRecord, definition.key)
      if (extracted !== undefined) {
        mergedRecord[targetId] = extracted
      } else if (isIdentitySwitch) {
        delete mergedRecord[targetId]
      }
    }
    for (const fieldId of dotPathBaseFieldIds) {
      if (!isIdentitySwitch && editedFieldIds.has(fieldId)) continue
      const extracted = readByDotPath(initialRecord, fieldId)
      if (extracted !== undefined) {
        mergedRecord[fieldId] = extracted
      } else {
        delete mergedRecord[fieldId]
      }
    }
    const previousBaseline = dirtyBaselineValuesRef.current
    if (!hadUnsavedEdits) {
      // Do not absorb an in-progress edit into the pristine baseline. This effect
      // re-runs whenever the snapshot changes — which includes custom-field
      // definitions and injected fields loading ASYNCHRONOUSLY after mount. If the
      // user has already started editing by the time they arrive, recomputing the
      // baseline from the current (merged) values would set the baseline equal to
      // the edited values, silently clearing dirty (header Save disables, the edit
      // looks pristine) and discarding the unsaved change. Re-establish the baseline
      // only when there are no pending edits; while dirty, keep the load-time
      // baseline so the edit stays dirty until save/discard. Root cause of the flaky
      // optimistic-lock stale-edit conflicts (#2055 / TC-LOCK-OSS-015 / TC-LOCK-OSS-029).
      const nextBaselineSnapshot = createDirtySnapshot(mergedValues as Record<string, unknown>)
      if (isIdentitySwitch) {
        dirtyBaselineSnapshotRef.current = nextBaselineSnapshot
        dirtyBaselineValuesRef.current = { ...mergedRecord }
      }
      pendingDirtyBaselineCommitRef.current = {
        guardSnapshot: snapshot,
        valuesSnapshot: nextBaselineSnapshot,
        baselineValues: { ...mergedRecord },
      }
    } else if (previousBaseline) {
      const baselineValues = { ...previousBaseline }
      for (const definition of cfDefinitions) {
        const targetId = customEntity ? definition.key : `cf_${definition.key}`
        if (!editedFieldIds.has(targetId) && readInitialCustomFieldValue(initialRecord, definition.key) !== undefined) {
          baselineValues[targetId] = mergedRecord[targetId]
        }
      }
      pendingDirtyBaselineCommitRef.current = {
        guardSnapshot: snapshot,
        valuesSnapshot: createDirtySnapshot(mergedRecord),
        baselineValues,
      }
    } else {
      pendingDirtyBaselineCommitRef.current = null
    }
    valuesRef.current = mergedValues
    setValues(mergedValues)
    if (!extendedInjectionEventsEnabled || hadUnsavedEdits) return
    const transformSourceSnapshot = createDirtySnapshot(mergedValues as Record<string, unknown>)
    const run = async () => {
      try {
        const result = await triggerInjectionEvent(
          'transformDisplayData',
          mergedValues as TValues,
          injectionContextRef.current,
        )
        const transformed = result.data
        if (
          !initialValuesTransformMountedRef.current ||
          appliedInitialValuesSnapshotRef.current !== snapshot ||
          !transformed
        ) return
        if (createDirtySnapshot(valuesRef.current as Record<string, unknown>) !== transformSourceSnapshot) return
        const transformedValues = transformed as CrudFormValues<TValues>
        pendingDirtyBaselineCommitRef.current = {
          guardSnapshot: snapshot,
          valuesSnapshot: createDirtySnapshot(transformedValues as Record<string, unknown>),
          baselineValues: { ...transformedValues },
        }
        setValues((current) => {
          if (createDirtySnapshot(current as Record<string, unknown>) !== transformSourceSnapshot) return current
          return transformedValues
        })
      } catch (err) {
        logger.error('Error in transformDisplayData', { err })
      }
    }
    void run()
  }, [
    cfDefinitions,
    clearSubmitNavigationBypass,
    customEntity,
    dotPathBaseFieldIds,
    extendedInjectionEventsEnabled,
    incomingFormIdentity,
    initialValues,
    injectedFieldDefinitions,
    injectionParticipants,
    injectionWidgets,
    setHasUnsavedChanges,
    triggerInjectionEvent,
  ])

  // Apply custom field defaults on create flows (one-time, ref-guarded).
  // Mode is determined from the host-provided initialValues prop, not from
  // the reactive values.id (which lags on async-loading edit pages).
  // We also wait for isLoading to settle so async edit pages that start with
  // initialValues={} don't get mis-detected as create flows.
  const cfDefaultsAppliedRef = React.useRef(false)
  const initialValuesHasId = React.useMemo(() => {
    if (explicitResourceId) return true
    if (!initialValues) return false
    const raw = (initialValues as Record<string, unknown>).id
    return raw !== undefined && raw !== null && raw !== ''
  }, [explicitResourceId, initialValues])

  React.useEffect(() => {
    // Do not fire while the host is still loading the record
    if (isLoading) return
    // Edit flow: initialValues contains an id — never apply defaults
    if (initialValuesHasId) return
    // Wait until custom field definitions have loaded
    if (!cfDefinitions.length) return
    // One-shot guard: do not reapply if already done
    if (cfDefaultsAppliedRef.current) return
    cfDefaultsAppliedRef.current = true

    const currentValues = valuesRef.current
    const initialized = readUninitializedCustomFieldValues(cfDefinitions, currentValues, customEntity, everEditedFieldIdsRef.current)
    if (Object.keys(initialized).length === 0) return
    const mergedValues = { ...currentValues, ...initialized } as CrudFormValues<TValues>

    // Update the dirty baseline only after the defaults commit so an interrupted
    // render cannot make the navigation guard observe values the user never saw.
    pendingDirtyBaselineCommitRef.current = {
      valuesSnapshot: createDirtySnapshot(mergedValues as Record<string, unknown>),
      baselineValues: { ...(dirtyBaselineValuesRef.current ?? currentValues), ...initialized },
    }
    setValues(mergedValues)
  }, [isLoading, initialValuesHasId, cfDefinitions, customEntity])

  const markFormAsClean = React.useCallback((snapshotSource?: Record<string, unknown>) => {
    clearDirtyState(snapshotSource)
  }, [clearDirtyState])

  const buildFieldsetEditorHref = React.useCallback(
    (includeViewParam: boolean) => {
      if (!fieldsetEditorTarget) return null
      const base = buildCustomFieldsManageHref(fieldsetEditorTarget.entityId)
      if (!base) return null
      const params: string[] = []
      if (fieldsetEditorTarget.fieldsetCode) {
        params.push(`fieldset=${encodeURIComponent(fieldsetEditorTarget.fieldsetCode)}`)
      }
      if (includeViewParam && fieldsetEditorTarget.view === 'fieldset') {
        params.push('view=fieldset')
      }
      if (!params.length) return base
      const connector = base.includes('?') ? '&' : '?'
      return `${base}${connector}${params.join('&')}`
    },
    [buildCustomFieldsManageHref, fieldsetEditorTarget],
  )

  const fieldsetEditorFullHref = React.useMemo(() => buildFieldsetEditorHref(false), [buildFieldsetEditorHref])

  const handleFieldsetDialogSave = React.useCallback(() => {
    if (formReadOnlyRef.current) return
    if (!fieldsetManagerRef.current) return
    void fieldsetManagerRef.current.submit()
  }, [])

  const runPostSaveFollowUps = React.useCallback(async (context: {
    coreSubmitValues: TValues
    submitResult: CrudFormSubmitResult | void
    draftRevision: number
    formGeneration: number
    hasNewerEdits: boolean
    pendingPostSave: boolean
    pendingRedirect: boolean
  }): Promise<boolean> => {
    if (!isMountedRef.current || formGenerationRef.current !== context.formGeneration) {
      return false
    }
    if (context.pendingPostSave) {
      if (onSubmitSuccess) {
        try {
          await onSubmitSuccess(context.coreSubmitValues, context.submitResult)
          context.pendingPostSave = false
        } catch (err) {
          logger.error('Error in onSubmitSuccess', { err })
          reportTelemetryError(err, { module: 'ui', code: 'ui.form_submit_success_failed' })
          const detail = err instanceof Error && err.message.trim()
            ? err.message.trim()
            : t('ui.forms.errors.unexpected', 'Unexpected error')
          const message = t(
            'ui.forms.flash.followUpFailed',
            'Changes were saved, but a follow-up step failed: {error}',
            { error: detail },
          )
          pendingFollowUpRef.current = context
          setFollowUpFailure({ message, detail })
          flash(message, 'warning')
          return false
        }
      } else {
        context.pendingPostSave = false
      }
    }

    if (
      context.pendingRedirect &&
      !context.hasNewerEdits &&
      draftRevisionRef.current === context.draftRevision &&
      !isDirtyRef.current
    ) {
      try {
        const successRedirectTarget = typeof successRedirect === 'function'
          ? successRedirect(context.coreSubmitValues, context.submitResult)
          : successRedirect
        if (successRedirectTarget) {
          const started = await navigateWithGuard(successRedirectTarget)
          context.pendingRedirect = false
          pendingFollowUpRef.current = null
          setFollowUpFailure(null)
          return started
        }
        context.pendingRedirect = false
      } catch (err) {
        logger.error('Error in successRedirect', { err })
        reportTelemetryError(err, { module: 'ui', code: 'ui.form_submit_redirect_failed' })
        const detail = err instanceof Error && err.message.trim()
          ? err.message.trim()
          : t('ui.forms.errors.unexpected', 'Unexpected error')
        const message = t(
          'ui.forms.flash.followUpFailed',
          'Changes were saved, but a follow-up step failed: {error}',
          { error: detail },
        )
        pendingFollowUpRef.current = context
        setFollowUpFailure({ message, detail })
        flash(message, 'warning')
        return false
      }
    }

    pendingFollowUpRef.current = null
    setFollowUpFailure(null)
    return false
  }, [navigateWithGuard, onSubmitSuccess, successRedirect, t])

  const retryPendingFollowUp = React.useCallback(async () => {
    const context = pendingFollowUpRef.current
    if (!context || submittingRef.current) return
    submittingRef.current = true
    setPending(true)
    let redirectStarted = false
    try {
      redirectStarted = await runPostSaveFollowUps(context)
    } finally {
      if (!redirectStarted) {
        setPending(false)
        submittingRef.current = false
      }
    }
  }, [runPostSaveFollowUps])

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    if (e.target !== e.currentTarget) return
    e.preventDefault()
    if (formReadOnlyRef.current || formReadOnly || !canSubmit) return
    if (submittingRef.current) return
    if (recordGuardsLoading) {
      deferredSubmit.current = {
        form: e.currentTarget,
        resourceKind: injectionContext.resourceKind,
        resourceId: injectionContext.resourceId,
        scopeVersion: getCurrentOrganizationScopeVersion(),
        generation: fieldChangeFormGenerationRef.current,
        draftRevision: draftRevisionRef.current,
      }
      return
    }
    const existingFollowUp = pendingFollowUpRef.current
    if (
      existingFollowUp &&
      existingFollowUp.draftRevision === draftRevisionRef.current &&
      existingFollowUp.formGeneration === formGenerationRef.current
    ) {
      await retryPendingFollowUp()
      return
    }
    submittingRef.current = true
    setActiveRejection(false)
    let saved = false
    let rejectionCause: unknown
    let redirectNavigationStarted = false
    try {
    setFormError(null)
    setFollowUpFailure(null)
    pendingFollowUpRef.current = null
    setErrors({})

    const requiredMessage = t('ui.forms.errors.required')
    const highlightedMessage = t('ui.forms.errors.highlighted')

    // Make sure inputs that commit on blur flush their local state before submit.
    try {
      if (typeof document !== 'undefined') {
        const activeElement = document.activeElement
        if (activeElement instanceof HTMLElement) {
          activeElement.blur()
          await new Promise<void>((resolve) => setTimeout(resolve, 0))
        }
      }
    } catch {
      // ignore focus cleanup errors
    }

    const submittedDraftRevision = draftRevisionRef.current
    const submittedFormGeneration = formGenerationRef.current
    const submittedFieldRevisions = new Map(fieldRevisionByIdRef.current)
    const submittedValuesForBaseline = { ...(valuesRef.current as Record<string, unknown>) }
    const setSaveLifecycleFormValue = (id: string, value: unknown) => {
      if (!isMountedRef.current || formGenerationRef.current !== submittedFormGeneration) return
      submittedValuesForBaseline[id] = value
      const current = valuesRef.current
      if (Object.is(current[id], value)) return
      const nextValues = { ...current, [id]: value } as CrudFormValues<TValues>
      valuesRef.current = nextValues
      setValues(nextValues)
    }
    const filterCurrentFieldErrors = (candidateErrors: Record<string, string>): Record<string, string> => {
      if (!isMountedRef.current || formGenerationRef.current !== submittedFormGeneration) return {}
      const changedFieldIds: string[] = []
      for (const [key, rev] of fieldRevisionByIdRef.current.entries()) {
        if (rev !== (submittedFieldRevisions.get(key) ?? 0)) {
          changedFieldIds.push(key)
        }
      }
      if (!changedFieldIds.length) return candidateErrors
      return Object.fromEntries(
        Object.entries(candidateErrors).filter(([errorFieldId]) => !changedFieldIds.some((changedId) => (
          errorFieldId === changedId ||
          errorFieldId.startsWith(`${changedId}.`) ||
          changedId.startsWith(`${errorFieldId}.`)
        ))),
      )
    }

    const readSectionValues = async () => {
      const widgetValues = projectWidgetValues(valuesRef.current)
      if (!acceptedSectionPolicy || !extendedInjectionEventsEnabled) return widgetValues
      const result = await triggerInjectionEvent('transformFormData', widgetValues as TValues, injectionContext)
      if (result.data === undefined || result.data === null) return widgetValues
      if (!isRecord(result.data)) throw new Error('[internal] Invalid CrudForm section transformer output')
      if (result.applyToForm) setValues(result.data as CrudFormValues<TValues>)
      return result.data
    }
    let sectionValues: Record<string, unknown> | undefined
    if (acceptedSectionPolicy) {
      if (sectionDefinitionsPending || sectionDefinitionsInvalid) {
        setFormError(saveErrorMessage)
        return
      }
      try {
        sectionValues = await readSectionValues()
      } catch (error) {
        reportTelemetryError(error, { module: 'ui', code: 'ui.form_section_transform_failed' })
        setFormError(saveErrorMessage)
        return
      }
    }

    // Basic required-field validation when no zod schema is provided
    const requiredErrors: Record<string, string> = {}
    for (const field of acceptedSectionPolicy ? [] : allFields) {
      if (field.disabled) continue
      if (hiddenBaseFieldIds.has(field.id) || hiddenInjectedFieldIds.has(field.id)) continue
      if (hiddenGroupFieldIds.has(field.id)) continue
      const v = values[field.id]
      const isArray = Array.isArray(v)
      const isString = typeof v === 'string'
      const empty =
        v === undefined ||
        v === null ||
        (isString && v.trim() === '') ||
        (isArray && v.length === 0) ||
        (field.type === 'checkbox' && v !== true)
      if (empty && field.required) requiredErrors[field.id] = requiredMessage
      else if (hasInvalidNumericValue(field, v)) requiredErrors[field.id] = t('ui.forms.errors.invalidType')
    }
    if (Object.keys(requiredErrors).length) {
      if (process.env.NODE_ENV !== 'production') {
        logger.debug('Required field errors prevented submit', { requiredErrors })
      }
      const transformedErrors = filterCurrentFieldErrors(await transformValidationErrors(requiredErrors))
      if (!isMountedRef.current || formGenerationRef.current !== submittedFormGeneration) return
      setErrors(transformedErrors)
      if (!Object.keys(transformedErrors).length) setFormError(highlightedMessage)
      flash(highlightedMessage, 'error')
      return
    }

    // Custom fields validation via definitions (rules)
    let submitDefinitions = cfDefinitions
    let legacySubmitValues: Record<string, unknown> | undefined
    if (resolvedEntityIds.length) {
      try {
        const needsCreateDefaults = !acceptedSectionPolicy && !isLoading && !initialValuesHasId && !cfDefaultsAppliedRef.current
        submitDefinitions = acceptedSectionPolicy || loadedCfDefinitions.length
          ? cfDefinitions
          : filterFormDefinitions(await import('./utils/customFieldDefs').then((mod) => mod.fetchCustomFieldDefs(resolvedEntityIds)))
        const { validateValuesAgainstDefs } = await import('@open-mercato/shared/modules/entities/validation')
        const currentValues = valuesRef.current
        const initialized = needsCreateDefaults
          ? readUninitializedCustomFieldValues(submitDefinitions, currentValues, customEntity, everEditedFieldIdsRef.current)
          : undefined
        const validationValues = initialized ? { ...currentValues, ...initialized } : currentValues
        if (!sectionValues) legacySubmitValues = validationValues
        // Build values keyed by def.key for validation
        const cfValues: Record<string, unknown> = {}
        if (sectionValues) {
          for (const { key } of submitDefinitions) cfValues[key] = readCrudFormSectionCustomFieldValue(sectionValues, key, customEntity)
        } else if (customEntity) {
          for (const { key } of submitDefinitions) {
            if (Object.hasOwn(validationValues, key)) {
              cfValues[key] = validationValues[key]
            }
          }
        } else {
          for (const [key, value] of Object.entries(validationValues)) {
            if (key.startsWith('cf_')) cfValues[key.slice(3)] = value
          }
        }
        const defsForValidation = mapDefsForValidation(submitDefinitions)
        const result = validateValuesAgainstDefs(cfValues, defsForValidation)
        if (!result.ok) {
          if (customEntity) {
            const mapped: Record<string, string> = {}
            for (const [ek, ev] of Object.entries(result.fieldErrors)) mapped[ek.replace(/^cf_/, '')] = String(ev)
            const transformedErrors = await transformValidationErrors(mapped)
            if (!isMountedRef.current || formGenerationRef.current !== submittedFormGeneration) return
            const currentErrors = filterCurrentFieldErrors(translateValidationErrors(transformedErrors))
            setErrors((prev) => ({ ...prev, ...currentErrors }))
            if (!Object.keys(currentErrors).length) setFormError(highlightedMessage)
          } else {
            const transformedErrors = await transformValidationErrors(
              Object.fromEntries(
                Object.entries(result.fieldErrors).map(([key, value]) => [key, String(value)]),
              ),
            )
            if (!isMountedRef.current || formGenerationRef.current !== submittedFormGeneration) return
            const currentErrors = filterCurrentFieldErrors(translateValidationErrors(transformedErrors))
            setErrors((prev) => ({ ...prev, ...currentErrors }))
            if (!Object.keys(currentErrors).length) setFormError(highlightedMessage)
          }
          flash(highlightedMessage, 'error')
          return
        }
      } catch (error) {
        if (acceptedSectionPolicy) {
          reportTelemetryError(error, { module: 'ui', code: 'ui.form_section_custom_fields_failed' })
          setFormError(saveErrorMessage)
          return
        }
      }
    }

    const widgetValues = sectionValues ?? projectWidgetValues(legacySubmitValues ?? valuesRef.current)
    const coreValues = projectNativeValues(widgetValues)
    if (customEntity) {
      const allowedKeys = new Set(submitDefinitions.map((definition) => definition.key).filter(Boolean))
      for (const key of Object.keys(coreValues)) {
        if (!allowedKeys.has(key)) delete coreValues[key]
      }
    }

    let parsedValues: TValues
    if (schema && !acceptedSectionPolicy) {
      const schemaInput = collapseDotPathFields(coreValues, dotPathBaseFieldIds)
      const fullResult = schema.safeParse(schemaInput)
      const restrictedFieldIds = recordAccess ? collectRestrictedFieldIds(recordAccess) : null
      const failsOnlyOnRestrictedFields = !fullResult.success && Boolean(restrictedFieldIds?.size)
        && fullResult.error.issues.every((issue) => isRestrictedIssuePath(issue.path, restrictedFieldIds!))
      const res = failsOnlyOnRestrictedFields
        ? parseOmittingRestrictedFields(schema, schemaInput, restrictedFieldIds!)
        : fullResult
      const relaxedFailsOnlyOnRestrictedFields = failsOnlyOnRestrictedFields && !res.success
        && res.error.issues.every((issue) => isRestrictedIssuePath(issue.path, restrictedFieldIds!))
      if (!res.success && !relaxedFailsOnlyOnRestrictedFields) {
        const fieldErrors: Record<string, string> = {}
        res.error.issues.forEach((issue) => {
          const path = serializeIssuePath(issue.path)
          if (path) fieldErrors[path] = issue.message
        })
        if (process.env.NODE_ENV !== 'production') {
          logger.debug('Schema validation failed', { issues: res.error.issues })
        }
        const transformedErrors = await transformValidationErrors(fieldErrors)
        if (!isMountedRef.current || formGenerationRef.current !== submittedFormGeneration) return
        const currentErrors = filterCurrentFieldErrors(
          translateValidationErrors(transformedErrors, collectSchemaFieldIssues(res.error.issues)),
        )
        setErrors(currentErrors)
        if (!Object.keys(currentErrors).length) {
          setFormError(translateValidationMessage(res.error.issues[0]?.message ?? highlightedMessage))
        }
        flash(highlightedMessage, 'error')
        return
      }
      parsedValues = res.success ? res.data : (coreValues as TValues)
    } else {
      parsedValues = coreValues as TValues
    }
    let submitValues = widgetValues as TValues
    let coreSubmitValues = parsedValues
    if (extendedInjectionEventsEnabled && !acceptedSectionPolicy) {
      try {
        const result = await triggerInjectionEvent('transformFormData', submitValues, injectionContext)
        if (result.data) {
          submitValues = result.data as TValues
          const projectedCoreValues = projectNativeValues(result.data as Record<string, unknown>)
          if (customEntity) {
            const allowedKeys = new Set(submitDefinitions.map((definition) => definition.key).filter(Boolean))
            for (const key of Object.keys(projectedCoreValues)) {
              if (!allowedKeys.has(key)) delete projectedCoreValues[key]
            }
          }
          coreSubmitValues = schema
            ? schema.parse(collapseDotPathFields(projectedCoreValues, dotPathBaseFieldIds))
            : (projectedCoreValues as TValues)
          if (result.applyToForm) {
            setValues(result.data as CrudFormValues<TValues>)
          }
        }
      } catch (err) {
        logger.error('Error in transformFormData', { err })
      }
    }

    let sectionPayload: CrudFormSubmitContext<TSectionPayload>['sectionPayload']
    if (acceptedSectionPolicy && sectionCustomFields) {
      const projection = projectCrudFormSectionSubmission({
        values: widgetValues as CrudFormValues<TValues>, surface: acceptedSectionPolicy.surface, descriptors: acceptedSectionPolicy.descriptors,
        customFields: sectionCustomFields, bareCustomFields: customEntity, compositionValidator,
      })
      if (projection.state !== 'ready') {
        if (projection.state === 'invalid') {
          const visibleErrors = Object.fromEntries(Object.entries(projection.fieldErrors).filter(([id]) =>
            !hiddenBaseFieldIds.has(id) && !hiddenGroupFieldIds.has(id) && !hiddenInjectedFieldIds.has(id) && !fieldById.get(id)?.disabled,
          ))
          setErrors(translateValidationErrors(visibleErrors))
          setFormError(Object.keys(visibleErrors).length ? highlightedMessage : saveErrorMessage)
        } else {
          logger.warn('Invalid CrudForm section payload projection', { hostId: acceptedSectionPolicy.identity.hostId })
          setFormError(saveErrorMessage)
        }
        return
      }
      sectionPayload = projection.payload
      coreSubmitValues = projection.activeValues as TValues
      submitValues = structuredClone(coreSubmitValues)
    }
    coreSubmitValues = omitRecordAccessRestrictedValues(coreSubmitValues, recordAccess)
    submitValues = omitRecordAccessRestrictedValues(submitValues, recordAccess)

    // Trigger onBeforeSave event for injection widgets
    let injectionRequestHeaders: Record<string, string> | undefined
    if (resolvedInjectionSpotId) {
      try {
        const result = await triggerInjectionEvent('onBeforeSave', submitValues, injectionContext)
        if (!result.ok) {
          try {
            if (typeof window !== 'undefined') {
              dispatchBackendMutationError({
                contextId: formId,
                formId,
                error: result.details ?? result,
              })
              window.dispatchEvent(new CustomEvent('om:crud-save-error', {
                detail: {
                  formId,
                  error: result.details ?? result,
                },
              }))
            }
          } catch {
            // ignore event dispatch failures
          }
          let firstFieldError: string | undefined
          if (result.fieldErrors && Object.keys(result.fieldErrors).length) {
            const transformedErrors = await transformValidationErrors(result.fieldErrors)
            if (!isMountedRef.current || formGenerationRef.current !== submittedFormGeneration) return
            const translatedErrors = filterCurrentFieldErrors(translateValidationErrors(transformedErrors))
            setErrors(translatedErrors)
            firstFieldError = Object.values(translatedErrors).find((message) => message.length > 0)
          }
          const message = translateValidationMessage(result.message)
            || firstFieldError
            || t('ui.forms.flash.saveBlocked', 'Save blocked by validation')
          flash(message, 'error')
          setFormError(message)
          setPending(false)
          return
        }
        injectionRequestHeaders = result.requestHeaders
      } catch (err) {
        logger.error('Error in onBeforeSave', { err })
        const message = err instanceof Error && err.message
          ? translateValidationMessage(err.message)
          : t('ui.forms.flash.saveBlocked', 'Save blocked by validation')
        setFormError(message)
        flash(message, 'error')
        setPending(false)
        return
      }
    }

    setPending(true)

    const nativeSubmitter = 'nativeEvent' in e ? (e.nativeEvent as SubmitEvent).submitter : null
    let submitContext: CrudFormSubmitContext<TSectionPayload> | undefined =
      nativeSubmitter instanceof HTMLElement
        ? {
            submitter: {
              id: nativeSubmitter.id || undefined,
              name:
                'name' in nativeSubmitter && typeof nativeSubmitter.name === 'string' && nativeSubmitter.name.trim().length > 0
                  ? nativeSubmitter.name
                  : undefined,
              value:
                'value' in nativeSubmitter && typeof nativeSubmitter.value === 'string' && nativeSubmitter.value.trim().length > 0
                  ? nativeSubmitter.value
                  : undefined,
              dataset: Object.fromEntries(
                Object.entries(nativeSubmitter.dataset).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
              ),
            },
          }
        : undefined
    
    if (includeInjectedFieldsInSubmitContext && !acceptedSectionPolicy) {
      const entries = Object.entries(submitValues).filter(([id, value]) =>
        injectedOnlyFieldIdSet.has(id) && !hiddenInjectedFieldIds.has(id) && value !== undefined,
      )
      if (entries.length) submitContext = { ...submitContext, injectedFields: Object.fromEntries(entries) }
    }

    // Trigger onSave event for injection widgets
    if (resolvedInjectionSpotId) {
      try {
        await triggerInjectionEvent('onSave', submitValues, {
          ...injectionContext,
          setFormValue: setSaveLifecycleFormValue,
        })
      } catch (err) {
        logger.error('Error in onSave', { err })
        const message = err instanceof Error && err.message
          ? translateValidationMessage(err.message)
          : t('ui.forms.flash.saveBlocked', 'Save blocked by validation')
        setFormError(message)
        flash(message, 'error')
        setPending(false)
        return
      }
    }
    
    try {
      submitNavigationBypassRef.current = true
      const optimisticLockHeader = buildOptimisticLockHeader(resolvedOptimisticLockUpdatedAt)
      const mergedSubmitHeaders = {
        ...(injectionRequestHeaders ?? {}),
        ...optimisticLockHeader,
      }
      let observedUpdatedAt: string | null = null
      const observeResponse = (obs: { ok: boolean; response: Response; result: unknown }) => {
        if (!obs.ok) return
        const fromHeader = obs.response?.headers?.get?.(OPTIMISTIC_LOCK_RESPONSE_HEADER_NAME)?.trim()
        if (fromHeader) {
          observedUpdatedAt = fromHeader
          return
        }
        if (obs.result && typeof obs.result === 'object') {
          const rec = obs.result as Record<string, unknown>
          const candidate = rec.updatedAt ?? rec.updated_at
          if (typeof candidate === 'string' && candidate.trim().length > 0) {
            observedUpdatedAt = candidate.trim()
          }
        }
      }
      const invokeOnSubmit = async () => (
        sectionMutationClient
          ? await onSubmit?.(coreSubmitValues, {
              ...submitContext, sectionPayload,
              mutation: sectionMutationClient.parent(operation, injectionRequestHeaders),
            })
          : requestLocalMutations
          ? await onSubmit?.(coreSubmitValues, {
              ...submitContext,
              ...createCrudFormSubmitMutations(injectionRequestHeaders, resolvedOptimisticLockUpdatedAt),
            })
          : Object.keys(mergedSubmitHeaders).length > 0
          ? await withScopedApiRequestHeaders(mergedSubmitHeaders, async () => onSubmit?.(coreSubmitValues, submitContext))
          : await onSubmit?.(coreSubmitValues, submitContext)
      )
      const submitResult = typeof withApiResponseObserver === 'function'
        ? await withApiResponseObserver(observeResponse, invokeOnSubmit)
        : await invokeOnSubmit()
      if (observedUpdatedAt && !disableOptimisticLock) {
        setAcknowledgedOptimisticLock({
          base: propOptimisticLockUpdatedAt,
          updatedAt: observedUpdatedAt,
        })
      }
      const createdResourceId = operation === 'create' && submitResult?.resourceId?.trim()
      const afterSaveContext = createdResourceId
        ? { ...injectionContext, setFormValue: setSaveLifecycleFormValue, recordId: createdResourceId, resourceId: createdResourceId }
        : { ...injectionContext, setFormValue: setSaveLifecycleFormValue }
      
      // Trigger onAfterSave event for injection widgets
      if (resolvedInjectionSpotId) {
        try {
          await triggerInjectionEvent('onAfterSave', submitValues, afterSaveContext)
        } catch (err) {
          logger.error('Error in onAfterSave', { err })
        }
      }

      saved = true
      if (!isMountedRef.current || formGenerationRef.current !== submittedFormGeneration) {
        return
      }
      const hasNewerEdits = draftRevisionRef.current !== submittedDraftRevision
      if (!hasNewerEdits) {
        markFormAsClean(submittedValuesForBaseline)
        keepSubmitNavigationBypassAlive()
      } else {
        pendingDirtyBaselineCommitRef.current = null
        dirtyBaselineSnapshotRef.current = createDirtySnapshot(submittedValuesForBaseline)
        dirtyBaselineValuesRef.current = { ...submittedValuesForBaseline }
        const liveValues = valuesRef.current as Record<string, unknown>
        const remainingEdited = new Set<string>()
        const allKeys = new Set([...Object.keys(submittedValuesForBaseline), ...Object.keys(liveValues)])
        for (const key of allKeys) {
          if (createDirtyValueSnapshot(submittedValuesForBaseline[key]) !== createDirtyValueSnapshot(liveValues[key])) {
            remainingEdited.add(key)
          }
        }
        userEditedFieldIdsRef.current = remainingEdited
        const stillDirty = createDirtySnapshot(liveValues) !== dirtyBaselineSnapshotRef.current
        isDirtyRef.current = stillDirty
        setHasUnsavedChanges(stillDirty)
        clearSubmitNavigationBypass()
      }
      redirectNavigationStarted = await runPostSaveFollowUps({
        coreSubmitValues,
        submitResult,
        draftRevision: submittedDraftRevision,
        formGeneration: submittedFormGeneration,
        hasNewerEdits,
        pendingPostSave: Boolean(onSubmitSuccess),
        pendingRedirect: Boolean(successRedirect),
      })
    } catch (err: unknown) {
      if (!isMountedRef.current || formGenerationRef.current !== submittedFormGeneration) {
        return
      }
      rejectionCause = err
      clearSubmitNavigationBypass()
      try {
        if (typeof window !== 'undefined') {
          dispatchBackendMutationError({
            contextId: formId,
            formId,
            error: err,
          })
          window.dispatchEvent(new CustomEvent('om:crud-save-error', {
            detail: {
              formId,
              error: err,
            },
          }))
        }
      } catch {
        // ignore event dispatch failures
      }
      const { message: helperMessage, fieldErrors: serverFieldErrors, fieldIssues: serverFieldIssues } =
        mapCrudServerErrorToFormErrors(err, { customEntity, sectionDescriptors: acceptedSectionPolicy?.descriptors })
      const combinedFieldErrors = serverFieldErrors ?? {}
      const hasFieldErrors = Object.keys(combinedFieldErrors).length > 0
      let hasDisplayableFieldErrors = false
      let appliedFieldErrorCount = 0
      if (hasFieldErrors) {
        const transformedErrors = await transformValidationErrors({ ...combinedFieldErrors })
        const translatedErrors = filterCurrentFieldErrors(translateValidationErrors(transformedErrors, serverFieldIssues))
        appliedFieldErrorCount = Object.keys(translatedErrors).length
        hasDisplayableFieldErrors = Object.values(translatedErrors).some(Boolean)
        setErrors(translatedErrors)
        if (process.env.NODE_ENV !== 'production') {
          logger.debug('Submission failed with field errors', { fieldErrors: transformedErrors })
        }
      }

      const optimisticLockConflict = extractOptimisticLockConflict(err)
      let displayMessage = optimisticLockConflict
        ? t('ui.forms.flash.recordModified', 'This record was modified by someone else. Refresh and try again.')
        : typeof helperMessage === 'string' && helperMessage.trim() ? helperMessage.trim() : ''
      let summarizeFieldErrors = false
      if (hasFieldErrors && !optimisticLockConflict) {
        const lowered = displayMessage.toLowerCase()
        const highlightedLower = highlightedMessage.toLowerCase()
        // When the only message we have is one that already duplicates a field's
        // own text (or is empty/generic), fall back to the generic summary instead
        // of repeating the same sentence in both the banner and under the field.
        const matchesFieldMessage = Object.values(combinedFieldErrors).some(
          (fieldMessage) => fieldMessage.trim().toLowerCase() === lowered,
        )
        const isSectionFieldRejection = acceptedSectionPolicy && (
          lowered === 'mutation_guard_rejected' || lowered === 'validation_failed'
        )
        if (
          !displayMessage || lowered === 'invalid input' || lowered === highlightedLower
          || matchesFieldMessage || isSectionFieldRejection
        ) {
          summarizeFieldErrors = hasDisplayableFieldErrors
          displayMessage = summarizeFieldErrors
            ? highlightedMessage
            : Object.values(translateValidationErrors(combinedFieldErrors, serverFieldIssues)).find(Boolean) || saveErrorMessage
        }
      }
      if (!displayMessage && err instanceof Error && typeof err.message === 'string' && err.message.trim()) {
        displayMessage = err.message.trim()
      }
      if (!displayMessage) {
        displayMessage = hasFieldErrors ? highlightedMessage : saveErrorMessage
      }
      // Translate the top-level submit error the same way field errors are translated above.
      // Server commands return stable i18n keys (e.g. `warranty_claims.errors.*`) in the error
      // body; without this they leaked to the UI as raw keys. `t(msg, msg)` is a no-op for
      // already-localized strings, so this only affects unresolved keys.
      displayMessage = acceptedSectionPolicy && displayMessage === 'crud_form_section_external_unavailable'
        ? t('ui.forms.errors.externalDeliveryUnavailable', 'External delivery is unavailable. Try again later.')
        : translateValidationMessage(parseServerMessage(displayMessage))
      if (optimisticLockConflict) {
        // Primary surface for the conflict is the persistent, error-styled
        // RecordConflictBanner (unified across all forms). Keep the inline
        // form error too, but suppress the redundant transient toast.
        try { surfaceRecordConflict(err, t) } catch {}
      } else if (!hasFieldErrors || appliedFieldErrorCount === 0) {
        flash(displayMessage, 'error')
      }
      setFormError(summarizeFieldErrors
        ? { fieldSummary: displayMessage, inlineFieldsAtSubmit: inlineErrorFieldIds }
        : displayMessage)
    } finally {
      // A successful submit that kicks off the success-redirect keeps the form
      // "pending"/locked until it actually unmounts, so a second submit fired
      // during router navigation (which resolves well before unmount) doesn't
      // re-run onSubmit and create a duplicate record.
      if (!redirectNavigationStarted) setPending(false)
    }
    } finally {
      if (!redirectNavigationStarted) submittingRef.current = false
      if (!saved) {
        setRejectedSubmit(createErrorRevealAttempt(rejectionCause))
        setActiveRejection(true)
      }
    }
  }

  // Tracks the last loader function observed per field id so we can invalidate cached
  // options when callers rebuild loaders that capture different state (e.g. a tenant id).
  const dynamicOptionLoadersRef = React.useRef<
    Map<string, ((query?: string) => Promise<CrudFieldOption[]>) | undefined>
  >(new Map())

  // Ref mirror of dynamicOptions so loadFieldOptions keeps a stable identity; a state-dep
  // callback re-created per cache write re-fired every field's init effect and cascaded
  // refetch loops across loader fields (same loop class as #814).
  const dynamicOptionsRef = React.useRef<Record<string, CrudFieldOption[]>>({})

  const storeDynamicOptions = React.useCallback((fieldId: string, fetched: CrudFieldOption[]) => {
    const current = dynamicOptionsRef.current[fieldId]
    if (current && areOptionListsEqual(current, fetched)) return
    dynamicOptionsRef.current = { ...dynamicOptionsRef.current, [fieldId]: fetched }
    setDynamicOptions(dynamicOptionsRef.current)
  }, [])

  // Stable key prevents infinite re-render loop (see #814) — do not depend on allFields directly.
  React.useEffect(() => {
    let cancelled = false
    const loadAll = async () => {
      const loaders = allFieldsRef.current
        .filter(
          (f): f is CrudBuiltinField & { loadOptions: NonNullable<CrudBuiltinField['loadOptions']> } =>
            f.type !== 'custom' && typeof f.loadOptions === 'function'
        )
        .map(async (f) => {
          try {
            dynamicOptionLoadersRef.current.set(f.id, f.loadOptions)
            const opts = await f.loadOptions()
            if (!cancelled && dynamicOptionLoadersRef.current.get(f.id) === f.loadOptions) storeDynamicOptions(f.id, opts)
          } catch {
            // ignore
          }
        })
      await Promise.all(loaders)
    }
    loadAll()
    return () => {
      cancelled = true
    }
  }, [dynamicOptionLoaderKey, storeDynamicOptions])

  const loadFieldOptions = React.useCallback(async (field: CrudField, query?: string): Promise<CrudFieldOption[]> => {
    if (!('type' in field) || field.type === 'custom') return EMPTY_OPTIONS
    const builtin = field as CrudBuiltinField
    const loader = builtin.loadOptions
    if (typeof loader === 'function') {
      const previousLoader = dynamicOptionLoadersRef.current.get(field.id)
      const loaderChanged = previousLoader !== loader
      dynamicOptionLoadersRef.current.set(field.id, loader)
      const cached = dynamicOptionsRef.current[field.id]
      if (query === undefined && !loaderChanged && Array.isArray(cached)) {
        return cached
      }
      try {
        const fetched = await loader(query)
        if (query === undefined && dynamicOptionLoadersRef.current.get(field.id) === loader) {
          storeDynamicOptions(field.id, fetched)
        }
        return fetched
      } catch (error) {
        if (builtin.type === 'select') throw error
        return builtin.options ?? EMPTY_OPTIONS
      }
    }
    return dynamicOptionsRef.current[field.id] || builtin.options || EMPTY_OPTIONS
  }, [storeDynamicOptions])

  const fieldOptionsById = React.useMemo(() => {
    const map = new globalThis.Map<string, CrudFieldOption[]>()
    for (const f of allFields) {
      if (!('type' in f) || f.type === 'custom') continue
      const builtin = f as CrudBuiltinField
      const staticOptions = builtin.options ?? EMPTY_OPTIONS
      const dynamic = !builtin.loadOptions || dynamicOptionLoadersRef.current.get(f.id) === builtin.loadOptions
        ? dynamicOptions[f.id]
        : undefined
      if (dynamic && dynamic.length) {
        const merged: CrudFieldOption[] = []
        const seen = new Set<string>()
        for (const opt of staticOptions) {
          if (seen.has(opt.value)) continue
          seen.add(opt.value)
          merged.push(opt)
        }
        for (const opt of dynamic) {
          if (seen.has(opt.value)) continue
          seen.add(opt.value)
          merged.push(opt)
        }
        map.set(f.id, merged)
      } else if (staticOptions.length) {
        map.set(f.id, staticOptions)
      } else if (dynamic) {
        map.set(f.id, dynamic)
      }
    }
    return map
  }, [allFields, dynamicOptions])

  // no auto-focus; let the browser/user manage focus

  const usesResponsiveLayout = allFields.some(
    (field) => field.layout === 'half' || field.layout === 'third'
  )
  const grid = twoColumn
    ? 'grid grid-cols-1 lg:grid-cols-[7fr_3fr] gap-gutter'
    : usesResponsiveLayout
      ? 'grid grid-cols-1 gap-x-gutter gap-y-field-stack md:grid-cols-6'
      : 'grid grid-cols-1 gap-y-field-stack'

  // Helper to render a list of field configs
  const resolveLayoutClass = (layout?: CrudFieldBase['layout']) => {
    switch (layout) {
      case 'half':
        return 'md:col-span-3'
      case 'third':
        return 'md:col-span-2'
      default:
        return 'md:col-span-6'
    }
  }

  const FieldGrid = fieldsReadOnly ? 'fieldset' : 'div'
  const renderFields = (fieldList: CrudField[]) => {
    const visibleFieldList = fieldList.filter(
      (field) => !hiddenBaseFieldIds.has(field.id) && !hiddenInjectedFieldIds.has(field.id)
    )
    const usesResponsive = visibleFieldList.some(
      (field) => field.layout === 'half' || field.layout === 'third'
    )
    const gridClass = usesResponsive ? 'grid grid-cols-1 gap-x-gutter gap-y-field-stack md:grid-cols-6' : 'grid grid-cols-1 gap-y-field-stack'
    return (
      <FieldGrid className={cn(gridClass, fieldsReadOnly && 'min-w-0')} disabled={fieldsReadOnly || undefined}>
        {visibleFieldList.map((f) => {
          const layout = f.layout ?? 'full'
          const wrapperClassName = usesResponsive ? resolveLayoutClass(layout) : undefined
          return (
            <FieldControl
              key={f.id}
              field={controlsReadOnly ? { ...f, disabled: true } : f}
              value={readRenderedFieldValue(values as Record<string, unknown>, f.id)}
              error={errors[f.id]}
              options={fieldOptionsById.get(f.id) || EMPTY_OPTIONS}
              setValue={setValue}
              onBlurRequest={onBlurRequest}
              values={values}
              loadFieldOptions={loadFieldOptions}
                autoFocus={!disableInitialFocus && !formReadOnly && Boolean(firstFieldId && f.id === firstFieldId)}
              onSubmitRequest={canSubmit ? requestSubmit : undefined}
              wrapperClassName={wrapperClassName}
              entityIdForField={primaryEntityId ?? undefined}
              recordId={explicitResourceId ?? recordId}
              markRequired={widgetRequiredFieldIds.has(f.id)}
              formId={formId}
              accessLevel={recordAccess?.fields?.[f.id]}
              bareCustomField={bareCustomFieldIds?.has(f.id) ?? false}
              readableReadOnly={readableReadOnly}
            />
          )
        })}
      </FieldGrid>
    )
  }

  const renderCustomFieldsContent = React.useCallback((groupId: string): React.ReactNode[] => {
    if (!customFieldLayout.length) {
      return [
        <div key="custom-fields-empty" className="rounded-lg border bg-card p-4">
          {customFieldsEmptyState}
        </div>,
      ]
    }

    const nodes: React.ReactNode[] = []
    const multipleEntities = customFieldLayout.length > 1

    customFieldLayout.forEach((entityLayout) => {
      const manageHref = buildCustomFieldsManageHref(entityLayout.entityId)
      const showSelector =
        entityLayout.hasFieldsets &&
        entityLayout.singleFieldsetPerRecord &&
        entityLayout.availableFieldsets.length > 0

      if (multipleEntities) {
        nodes.push(
          <div
            key={`custom-fields-entity-${entityLayout.entityId}`}
            className="px-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground"
          >
            {entityLayout.entityId}
          </div>,
        )
      }

      if (showSelector) {
        nodes.push(
          <div key={`custom-fields-selector-${entityLayout.entityId}`} className="rounded-lg border bg-card p-4">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <label className="text-xs uppercase tracking-wide text-muted-foreground">
                {fieldsetSelectorLabel}
              </label>
              <Select
                value={entityLayout.activeFieldset || undefined}
                disabled={controlsReadOnly}
                onValueChange={(value) =>
                  handleFieldsetSelectionChange(
                    entityLayout.entityId,
                    value || null,
                  )}
              >
                <SelectTrigger className="w-auto min-w-[10rem]">
                  <SelectValue placeholder={defaultFieldsetLabel} />
                </SelectTrigger>
                <SelectContent>
                  {entityLayout.availableFieldsets.map((fs) => (
                    <SelectItem key={fs.code} value={fs.code}>
                      {fs.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {!hideCustomFieldManagement ? <IconButton
                variant="outline"
                className="text-muted-foreground hover:text-foreground"
                onClick={() =>
                  handleOpenFieldsetEditor(entityLayout.entityId, entityLayout.activeFieldset ?? null, 'fieldset')}
                disabled={!manageHref || formReadOnly}
                title={manageFieldsetLabel}
              >
                <Settings className="size-4" />
              </IconButton> : null}
            </div>
          </div>,
        )
      }

      if (entityLayout.sections.length) {
        entityLayout.sections.forEach((section) => {
          const FieldsetIcon = section.fieldset?.icon
            ? FIELDSET_ICON_COMPONENTS[section.fieldset.icon]
            : null
          const sectionKey = `${entityLayout.entityId}:${section.fieldsetCode ?? 'default'}`
          const manageDisabled = !manageHref || formReadOnly
          nodes.push(
            <div key={sectionKey} className={`rounded-lg border bg-card ${densityCardPadding} ${densityStackLg}`}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex items-start gap-2">
                  {FieldsetIcon ? (
                    <FieldsetIcon className="size-5 text-muted-foreground" />
                  ) : null}
                  <div>
                    <div className="text-sm font-medium">{section.title}</div>
                    {section.description ? (
                      <div className="text-xs text-muted-foreground">
                        {section.description}
                      </div>
                    ) : null}
                  </div>
                </div>
                {!hideCustomFieldManagement ? <Button
                  type="button"
                  variant="muted"
                  size="sm"
                  className="text-xs"
                  onClick={() => handleOpenFieldsetEditor(entityLayout.entityId, section.fieldsetCode, 'fieldset')}
                  disabled={manageDisabled}
                >
                  <Settings className="size-4" />
                  {manageFieldsetLabel}
                </Button> : null}
              </div>
              {section.groups.map((group) => {
                const groupKey = `${section.fieldsetCode ?? 'default'}:${group.code ?? 'default'}`
                const visibleFields = getGroupCustomFieldControls(groupId, group.fields)
                if (!visibleFields.length) return null
                return (
                  <div key={groupKey} className="space-y-2">
                    {group.label ? (
                      <div>
                        <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                          {group.label}
                        </div>
                        {group.hint ? (
                          <div className="text-xs text-muted-foreground">{group.hint}</div>
                        ) : null}
                      </div>
                    ) : null}
                    {renderFields(visibleFields)}
                  </div>
                )
              })}
              {!section.groups.length ? (
                <div className="text-xs text-muted-foreground">{emptyFieldsetMessage}</div>
              ) : null}
            </div>,
          )
        })
      } else {
        nodes.push(
          <div key={`custom-fields-empty-${entityLayout.entityId}`} className="rounded-lg border bg-card p-4">
            {customFieldsEmptyState}
          </div>,
        )
      }
    })

    return nodes
  }, [
    buildCustomFieldsManageHref,
    customFieldLayout,
    customFieldsEmptyState,
    defaultFieldsetLabel,
    emptyFieldsetMessage,
    fieldsetSelectorLabel,
    controlsReadOnly,
    formReadOnly,
    handleFieldsetSelectionChange,
    handleOpenFieldsetEditor,
    hideCustomFieldManagement,
    manageFieldsetLabel,
    getGroupCustomFieldControls,
    renderFields,
    t,
  ])

  let rejectionMessage: string | undefined
  if (formError && typeof formError !== 'string') {
    const applicableErrors = Object.entries(errors).filter(([id, message]) => (
      message && (!formError.inlineFieldsAtSubmit.has(id) || inlineErrorFieldIds.has(id))
    ))
    const unmarkedError = applicableErrors.find(([id]) => !inlineErrorFieldIds.has(id))
    rejectionMessage = unmarkedError?.[1] ?? (applicableErrors.length ? formError.fieldSummary : undefined)
  } else {
    rejectionMessage = formError || (rejectedSubmit ? Object.values(errors)[0] : undefined)
  }
  const rejectionBanner = (rejectionMessage || followUpFailure) ? (
    <div ref={rejectionRef} tabIndex={-1} className="scroll-mt-24 space-y-2" data-crud-form-error>
      {rejectionMessage ? <ErrorMessage label={rejectionMessage} /> : null}
      {followUpFailure ? (
        <div
          role="alert"
          data-crud-form-followup-error=""
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-status-warning-border bg-status-warning-bg px-3 py-2 text-sm text-status-warning-fg"
        >
          <span>{followUpFailure.message}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={() => { void retryPendingFollowUp() }}
          >
            {t('ui.forms.actions.retry', 'Retry')}
          </Button>
        </div>
      ) : null}
    </div>
  ) : null
  const fieldsetManagerDialog = hideCustomFieldManagement ? null : (
    <Dialog open={fieldsetEditorTarget !== null} onOpenChange={(open) => { if (!open) setFieldsetEditorTarget(null) }}>
      <DialogContent
        className="max-w-5xl w-full"
        aria-describedby={undefined}
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault()
            handleFieldsetDialogSave()
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{fieldsetDialogTitle}</DialogTitle>
        </DialogHeader>
        {fieldsetEditorTarget ? (
          <FieldDefinitionsManagerErrorBoundary
            onClose={() => setFieldsetEditorTarget(null)}
            unavailableMessage={fieldsetDialogUnavailable}
          >
            <FieldDefinitionsManager
              ref={fieldsetManagerRef}
              entityId={fieldsetEditorTarget.entityId}
              initialFieldset={fieldsetEditorTarget.fieldsetCode}
              fullEditorHref={fieldsetEditorFullHref ?? undefined}
              onSaved={refreshCustomFieldDefinitions}
              onClose={() => setFieldsetEditorTarget(null)}
            />
          </FieldDefinitionsManagerErrorBoundary>
        ) : (
          <div className="flex h-full items-center justify-center text-sm text-muted-foreground px-4 text-center">
            {fieldsetDialogUnavailable}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )

  const handleReadOnlyFocusCapture = React.useCallback((event: React.FocusEvent<HTMLDivElement>) => {
    if (!formReadOnly) return
    const target = event.target
    if (target instanceof HTMLElement) target.blur()
  }, [formReadOnly])

  const handleReadOnlyKeyDownCapture = React.useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!formReadOnly) return
    event.preventDefault()
  }, [formReadOnly])

  const wrapFormBody = React.useCallback((children: React.ReactNode, className?: string) => {
    if (!formReadOnly || fieldsReadOnly) return children
    if (readableReadOnly) {
      const shouldRenderNotice =
        readOnlyOverlay !== null &&
        readOnlyOverlay !== undefined &&
        readOnlyOverlay !== false &&
        readOnlyOverlay !== recordAccessNotice &&
        readOnlyOverlay !== contentHeaderProp
      return (
        <div className={cn('space-y-4', className)} data-crud-readonly-display="readable">
          {shouldRenderNotice ? readOnlyOverlay : null}
          {children}
        </div>
      )
    }
    return (
      <div
        className={cn('relative', className)}
        onFocusCapture={handleReadOnlyFocusCapture}
        onKeyDownCapture={handleReadOnlyKeyDownCapture}
      >
        <div className="pointer-events-none select-none opacity-70">
          {children}
        </div>
        <div className="absolute inset-0 z-10 flex items-start justify-center rounded-lg bg-background/80 p-4 backdrop-blur-[1px] sm:p-6">
          {readOnlyOverlay ?? <div className="rounded-xl border border-border/70 bg-background/95 px-4 py-3 shadow-sm" />}
        </div>
      </div>
    )
  }, [contentHeaderProp, fieldsReadOnly, formReadOnly, handleReadOnlyFocusCapture, handleReadOnlyKeyDownCapture, readableReadOnly, readOnlyOverlay, recordAccessNotice])

  if (sectionDefinitionsPending) return <LoadingMessage label={resolvedCustomFieldsLoadingMessage} />
  if (sectionDefinitionsInvalid) return <CrudFormSectionPolicyError />

  // If groups are provided, render the two-column grouped layout
  if (useGroupedLayout) {

    // Sort groups by user-preferred order when sortable is enabled
    const sortedGroups = sortableGroupsEnabled
      ? [...resolvedGroupsForLayout].sort((a, b) => {
          const ai = sortedGroupIds.indexOf(a.id)
          const bi = sortedGroupIds.indexOf(b.id)
          return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi)
        })
      : resolvedGroupsForLayout

    const col1: CrudFormGroup[] = []
    const col2: CrudFormGroup[] = []
    for (const g of sortedGroups) {
      if ((g.column ?? 1) === 2) col2.push(g)
      else col1.push(g)
    }

    const sectionScope = acceptedSectionPolicy && crudFormSectionScope(acceptedSectionPolicy.identity)
    const activeSectionIds = acceptedSectionPolicy && new Set(acceptedSectionPolicy.surface.orderedSectionIds)
    const wrapSectionContent = (id: string, children: React.ReactNode) => sectionScope && activeSectionIds?.has(id)
      ? <CrudFormSectionBody handle={ComponentReplacementHandles.section(sectionScope, id)}
          values={values} setValue={setValue} errors={errors} requiredFieldIds={widgetRequiredFieldIds}
          runSectionMutation={runSectionMutation}>
          {children}
        </CrudFormSectionBody>
      : children
    const renderGroupedCards = (items: CrudFormGroup[]) => {
      const nodes: React.ReactNode[] = []
      for (const g of items) {
        const isCustomFieldsGroup = g.kind === 'customFields'
        if (isCustomFieldsGroup) {
          if (isLoadingCustomFields) {
            const loadingContent = (
              <div key={`${g.id}-loading`} className="rounded-lg border bg-card p-4">
                <DataLoader
                  isLoading
                  loadingMessage={resolvedCustomFieldsLoadingMessage}
                  spinnerSize="md"
                  className="min-h-[1px]"
                >
                  <div />
                </DataLoader>
              </div>
            )
            if (collapsibleGroupsEnabled && g.title) {
              nodes.push(
                <CollapsibleGroup
                  key={`${g.id}-loading-collapsible`}
                  groupId={g.id}
                  title={t(g.title, g.title)}
                  pageType={collapsiblePageType}
                  chevronPosition={collapsibleChevronPosition}
                >
                  {loadingContent}
                </CollapsibleGroup>,
              )
            } else {
              nodes.push(loadingContent)
            }
            continue
          }

          const customFieldsInnerNodes: React.ReactNode[] = []
          if (g.component) {
            customFieldsInnerNodes.push(
              <div key={`${g.id}-component`} className="rounded-lg border bg-card px-4 py-3" inert={readableReadOnly || undefined}>
                {renderCrudFormSectionGroupComponent(g.component, activeSectionIds?.has(g.id), { values, setValue, errors, requiredFieldIds: widgetRequiredFieldIds,
                  ...(runSectionMutation ? { runSectionMutation } : {}),
                })}
              </div>,
            )
          }
          const renderedSections = renderCustomFieldsContent(g.id)
          if (renderedSections.length) customFieldsInnerNodes.push(...renderedSections)

          if (collapsibleGroupsEnabled && g.title) {
            const customFieldErrors = customFieldLayout.reduce(
              (sum, entity) => sum + entity.sections.reduce(
                (sSum, section) => sSum + section.groups.reduce(
                  (gSum, group) => gSum + (acceptedSectionPolicy ? getGroupCustomFieldControls(g.id, group.fields) : group.fields)
                    .filter((f) => errors[f.id]).length, 0,
                ), 0,
              ), 0,
            )
            nodes.push(
              <CollapsibleGroup
                key={g.id}
                ref={(handle) => {
                  if (handle) groupCollapseRefs.current.set(g.id, handle)
                  else groupCollapseRefs.current.delete(g.id)
                }}
                groupId={g.id}
                title={t(g.title, g.title)}
                pageType={collapsiblePageType}
                errorCount={customFieldErrors}
                chevronPosition={collapsibleChevronPosition}
              >
                <div className={densityStackMd}>
                  {wrapSectionContent(g.id, customFieldsInnerNodes)}
                </div>
              </CollapsibleGroup>,
            )
          } else {
            nodes.push(acceptedSectionPolicy
              ? <React.Fragment key={g.id}>{wrapSectionContent(g.id, customFieldsInnerNodes)}</React.Fragment>
              : customFieldsInnerNodes)
          }
          continue
        }

        const componentNode = g.component ? renderCrudFormSectionGroupComponent(g.component, activeSectionIds?.has(g.id), {
          values,
          setValue,
          errors,
          requiredFieldIds: widgetRequiredFieldIds,
          ...(runSectionMutation ? { runSectionMutation } : {}),
          injectedFields: g.bare ? renderFields(resolveGroupFields(g).filter((field) => injectedOnlyFieldIdSet.has(field.id))) : undefined,
        }) : null
        if (g.bare) {
          if (componentNode) {
            const guardedNode = readableReadOnly ? <div inert>{componentNode}</div> : componentNode
            nodes.push(<React.Fragment key={g.id}>{wrapSectionContent(g.id, guardedNode)}</React.Fragment>)
          }
          continue
        }
        const groupFields = resolveGroupFields(g)
        const groupFieldIds = (g.fields ?? []).map((f) => (typeof f === 'string' ? f : f.id))
        const groupErrorCount = groupFieldIds.filter((id) => errors[id]).length

        const groupContent = (
          <>
            {g.description ? <div className="text-xs text-muted-foreground">{t(g.description, g.description)}</div> : null}
            {componentNode ? (
              <div inert={readableReadOnly || undefined}>{componentNode}</div>
            ) : null}
            <DataLoader
              isLoading={false}
              loadingMessage={resolvedLoadingMessage}
              spinnerSize="md"
              className="min-h-[1px]"
            >
              {groupFields.length > 0 ? renderFields(groupFields) : <div className="min-h-[1px]" />}
            </DataLoader>
          </>
        )

        if (collapsibleGroupsEnabled && g.title) {
          nodes.push(
            <CollapsibleGroup
              key={g.id}
              ref={(handle) => {
                if (handle) groupCollapseRefs.current.set(g.id, handle)
                else groupCollapseRefs.current.delete(g.id)
              }}
              groupId={g.id}
              title={t(g.title, g.title)}
              pageType={collapsiblePageType}
              errorCount={groupErrorCount}
              chevronPosition={collapsibleChevronPosition}
            >
              <div className={densityStackMd}>
                {wrapSectionContent(g.id, groupContent)}
              </div>
            </CollapsibleGroup>,
          )
        } else {
          nodes.push(
            <div
              key={g.id}
              className={`rounded-lg border bg-card ${groupErrorCount > 0 ? 'border-status-error-border' : ''} ${densityGroupCardPadding} ${densityStackMd}`}
            >
              {g.title ? (
                <div className="text-sm font-medium">{t(g.title, g.title)}</div>
              ) : null}
              {wrapSectionContent(g.id, groupContent)}
            </div>,
          )
        }
      }
      return nodes
    }

    // Wrap group by group: a bare group can render nothing, so nodes and groups do not line up by index.
    const col1Sortable = sortableGroupsEnabled
      ? col1.flatMap((group) => {
          const nodes = renderGroupedCards([group])
          return nodes.length ? [{ id: group.id, nodes }] : []
        })
      : []
    const col1Content = sortableGroupsEnabled
      ? col1Sortable.map(({ id, nodes }) => (
          <SortableGroupItem key={id} id={id}>
            {nodes}
          </SortableGroupItem>
        ))
      : renderGroupedCards(col1)
    const col2Content = renderGroupedCards(col2)
    const hasSecondaryColumn = col2Content.length > 0

    return (
      <div className="space-y-4" ref={rootRef} data-density={density} data-component-handle={resolvedReplacementHandle}
        onFocusCapture={(event) => { lastFocusedElementRef.current = event.target }}>
        {!embedded ? (
          <FormHeader
            mode="edit"
            backHref={backHref}
            backLabel={backLabel}
            title={title}
            titleHeadingLevel={titleHeadingLevel}
            actions={{
              extraActions: headerExtraActions,
              showDelete: !formReadOnly && showDelete,
              onDelete: handleDelete, // NOSONAR — async→void assignment is valid TypeScript
              deleteLabel,
              cancelHref,
              cancelLabel,
              submit: formReadOnly || !canSubmit ? undefined : { formId, pending: pending, label: resolvedSubmitLabel, pendingLabel: savingLabel, icon: submitIcon },
            }}
          />
        ) : embeddedHeaderActions ? (
          <div className="flex justify-end gap-2 mb-2">{embeddedHeaderActions}</div>
        ) : null}
        {contentHeader}
        <DataLoader
          isLoading={isLoading}
          loadingMessage={resolvedLoadingMessage}
          spinnerSize="md"
          className={embedded ? 'min-h-[1px]' : 'min-h-[400px]'}
        >
          {wrapFormBody(
            <form
              key={identityResetVersion}
              id={formId}
              aria-busy={recordGuardsLoading || isLoadingCustomFields || undefined}
              onSubmit={handleSubmit}
              onKeyDownCapture={handleFormKeyDownCapture}
              onKeyDown={handleFormKeyDown}
              className={`${densityStackLg} ${dialogFormPadding}`}
            >
            {resolvedInjectionSpotId ? (
              <div inert={readableReadOnly || undefined}>
                <InjectionSpot
                  spotId={resolvedInjectionSpotId}
                  context={injectionContext}
                  data={values}
                  onDataChange={(newData) => {
                    if (formReadOnlyRef.current) return
                    draftRevisionRef.current += 1
                    pendingFollowUpRef.current = null
                    setFollowUpFailure(null)
                    clearSubmitNavigationBypass()
                    setValues(newData as CrudFormValues<TValues>)
                  }}
                  disabled={pending || formReadOnly}
                  widgetsOverride={stackedInjectionWidgets}
                />
              </div>
            ) : null}
            <div
              className={hasSecondaryColumn
                ? 'grid grid-cols-1 lg:grid-cols-[7fr_3fr] gap-gutter'
                : 'grid grid-cols-1 gap-gutter'}
            >
              {sortableGroupsEnabled ? (
                <DndContext sensors={sortableSensors} collisionDetection={closestCenter} onDragEnd={handleGroupDragEnd}>
                  <SortableContext items={col1Sortable.map(({ id }) => id)} strategy={verticalListSortingStrategy}>
                    <div className={`min-w-0 ${densityStackMd}`}>{col1Content}</div>
                  </SortableContext>
                </DndContext>
              ) : (
                <div className={`min-w-0 ${densityStackMd}`}>{col1Content}</div>
              )}
              {hasSecondaryColumn ? <div className={`min-w-0 ${densityStackMd}`} data-crud-injection-region>{col2Content}</div> : null}
            </div>
            {rejectionBanner}
            {renderFooterActions ? (
              <FormFooter
                embedded={embedded}
                className={dialogFooterClass}
                actions={{
                  extraActions,
                  showDelete: !embedded && showDelete,
                  onDelete: handleDelete, // NOSONAR — async→void assignment is valid TypeScript
                  deleteLabel,
                  cancelHref: !embedded ? cancelHref : undefined,
                  cancelLabel,
                  submit: canSubmit ? { pending: pending, label: resolvedSubmitLabel, pendingLabel: savingLabel, icon: submitIcon } : undefined,
                }}
              />
            ) : null}
            </form>,
          )}
        </DataLoader>
        {fieldsetManagerDialog}
        {ConfirmDialogElement}
      </div>
    )
  }

  // Default single-card layout (compatible with previous API)
  return (
    <div className="space-y-4" ref={rootRef} data-density={density} data-component-handle={resolvedReplacementHandle}
      onFocusCapture={(event) => { lastFocusedElementRef.current = event.target }}>
      {!embedded ? (
        <FormHeader
          mode="edit"
          backHref={backHref}
          backLabel={backLabel}
          title={title}
          titleHeadingLevel={titleHeadingLevel}
          actions={{
            extraActions: headerExtraActions,
            showDelete: !formReadOnly && showDelete,
            onDelete: handleDelete, // NOSONAR — async→void assignment is valid TypeScript
            deleteLabel,
            cancelHref,
            cancelLabel,
            submit: formReadOnly || !canSubmit ? undefined : { formId, pending: pending, label: resolvedSubmitLabel, pendingLabel: savingLabel, icon: submitIcon },
          }}
        />
      ) : embeddedHeaderActions ? (
        <div className="flex justify-end gap-2 mb-2">{embeddedHeaderActions}</div>
      ) : null}
      {contentHeader}
      <DataLoader
        isLoading={isLoading}
        loadingMessage={resolvedLoadingMessage}
        spinnerSize="md"
        className={embedded ? 'min-h-[1px]' : 'min-h-[400px]'}
      >
        {wrapFormBody(
          <div>
          <form
            key={identityResetVersion}
            id={formId}
            aria-busy={recordGuardsLoading || isLoadingCustomFields || undefined}
            onSubmit={handleSubmit}
            onKeyDownCapture={handleFormKeyDownCapture}
            onKeyDown={handleFormKeyDown}
            className={`${embedded ? densityStackLg : `rounded-lg border bg-card ${densityCardPadding} ${densityStackLg}`} ${dialogFormPadding}`}
          >
            {resolvedInjectionSpotId ? (
              <div inert={readableReadOnly || undefined}>
                <InjectionSpot
                  spotId={resolvedInjectionSpotId}
                  context={injectionContext}
                  data={values}
                  onDataChange={(newData) => {
                    if (formReadOnlyRef.current) return
                    draftRevisionRef.current += 1
                    pendingFollowUpRef.current = null
                    setFollowUpFailure(null)
                    clearSubmitNavigationBypass()
                    setValues(newData as CrudFormValues<TValues>)
                  }}
                  disabled={pending || formReadOnly}
                  widgetsOverride={stackedInjectionWidgets}
                />
              </div>
            ) : null}
            <FieldGrid className={cn(grid, fieldsReadOnly && 'min-w-0')} disabled={fieldsReadOnly || undefined}>
              {allFields.map((f) => {
                if (hiddenBaseFieldIds.has(f.id) || hiddenInjectedFieldIds.has(f.id)) return null
                const layout = f.layout ?? 'full'
                const wrapperClassName = usesResponsiveLayout ? resolveLayoutClass(layout) : undefined
                return (
                  <FieldControl
                    key={f.id}
                    field={controlsReadOnly ? { ...f, disabled: true } : f}
                    value={readRenderedFieldValue(values as Record<string, unknown>, f.id)}
                    error={errors[f.id]}
                    options={fieldOptionsById.get(f.id) || EMPTY_OPTIONS}
                    setValue={setValue}
                    onBlurRequest={onBlurRequest}
                    values={values}
                    loadFieldOptions={loadFieldOptions}
                    autoFocus={!disableInitialFocus && !formReadOnly && Boolean(firstFieldId && f.id === firstFieldId)}
                    onSubmitRequest={canSubmit ? requestSubmit : undefined}
                    wrapperClassName={wrapperClassName}
                    entityIdForField={primaryEntityId ?? undefined}
                    recordId={explicitResourceId ?? recordId}
                    markRequired={widgetRequiredFieldIds.has(f.id)}
                    formId={formId}
                    accessLevel={recordAccess?.fields?.[f.id]}
                    bareCustomField={bareCustomFieldIds?.has(f.id) ?? false}
                    readableReadOnly={readableReadOnly}
                  />
                )
              })}
            </FieldGrid>
            {rejectionBanner}
            {renderFooterActions ? (
              <FormFooter
                embedded={embedded}
                className={dialogFooterClass}
                actions={{
                  extraActions,
                  showDelete: !embedded && showDelete,
                  onDelete: handleDelete, // NOSONAR — async→void assignment is valid TypeScript
                  deleteLabel,
                  cancelHref: !embedded ? cancelHref : undefined,
                  cancelLabel,
                  submit: canSubmit ? { pending: pending, label: resolvedSubmitLabel, pendingLabel: savingLabel, icon: submitIcon } : undefined,
                }}
              />
            ) : null}
          </form>
          </div>,
        )}
      </DataLoader>
      {fieldsetManagerDialog}
      {ConfirmDialogElement}
    </div>
  )
}

function RelationSelect({
  id,
  value,
  onChange,
  options,
  placeholder,
  autoFocus,
  disabled = false,
}: {
  id?: string
  value: string
  onChange: (v: string) => void
  options: CrudFieldOption[]
  placeholder?: string
  autoFocus?: boolean
  disabled?: boolean
}) {
  const t = useT()
  const [query, setQuery] = React.useState('')
  const inputRef = React.useRef<HTMLInputElement | null>(null)

  const filtered = React.useMemo(() => {
    const q = query.toLowerCase().trim()
    if (!q) return options
    return options.filter((o) => o.label.toLowerCase().includes(q) || o.value.toLowerCase().includes(q))
  }, [query, options])

  return (
    <div className="space-y-1">
      <Input
        id={id}
        ref={inputRef}
        placeholder={placeholder || t('ui.forms.listbox.searchPlaceholder', 'Search...')}
        value={query}
        onChange={(e) => {
          if (disabled) return
          setQuery(e.target.value)
        }}
        autoFocus={autoFocus}
        disabled={disabled}
        data-crud-focus-target=""
      />
      <div className="max-h-40 overflow-auto rounded border">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          className="w-full justify-start rounded-none font-normal"
          onClick={() => {
            if (disabled) return
            onChange('')
          }}
        >
          —
        </Button>
        {filtered.map((opt) => (
          <Button
            key={opt.value}
            type="button"
            variant="ghost"
            size="sm"
            disabled={disabled}
            className={`w-full justify-start rounded-none font-normal ${
              value === opt.value ? 'bg-muted' : ''
            }`}
            onClick={() => {
              if (disabled) return
              onChange(opt.value)
            }}
          >
            {opt.label}
          </Button>
        ))}
      </div>
    </div>
  )
}
// Local-buffer text input to avoid focus loss when parent re-renders
function TextInput({
  id,
  value,
  onChange,
  placeholder,
  autoFocus,
  onSubmit,
  disabled,
  readOnly,
  suggestions,
  inputType = 'text',
  bubbleModifiedEnter,
  autoComplete,
  describedBy,
  required,
}: {
  id?: string
  value: string
  onChange: (v: string) => void
  placeholder?: string
  autoFocus?: boolean
  onSubmit?: () => void
  disabled?: boolean
  readOnly?: boolean
  suggestions?: string[]
  inputType?: 'text' | 'password'
  bubbleModifiedEnter?: boolean
  autoComplete?: React.ComponentProps<'input'>['autoComplete']
  required?: boolean
  describedBy?: string
}) {
  const [local, setLocal] = React.useState<string>(value)
  const isFocusedRef = React.useRef(false)
  const userTypingRef = React.useRef(false)
  const datalistId = React.useId()
  const commitIfChanged = React.useCallback(() => {
    if (local === value) return
    onChange(local)
  }, [local, onChange, value])

  React.useEffect(() => {
    // Sync from props whenever the input is unfocused or the user hasn't typed yet.
    if (!isFocusedRef.current || !userTypingRef.current) {
      setLocal(value)
    }
  }, [value])

  const handleChange = React.useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    if (disabled || readOnly) return
    const next = e.target.value
    userTypingRef.current = true
    setLocal(next)
    onChange(next)
  }, [disabled, readOnly, onChange])

  const handleKeyDown = React.useCallback((e: React.KeyboardEvent<HTMLInputElement>) => {
    if (disabled) return
    if (bubbleModifiedEnter && (e.metaKey || e.ctrlKey) && e.key === 'Enter') return
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      commitIfChanged()
      onSubmit?.()
    }
  }, [bubbleModifiedEnter, commitIfChanged, disabled, onSubmit])

  const handleFocus = React.useCallback(() => {
    isFocusedRef.current = true
  }, [])

  const handleBlur = React.useCallback(() => {
    isFocusedRef.current = false
    userTypingRef.current = false
    commitIfChanged()
  }, [commitIfChanged])

  if (inputType === 'password') {
    return (
      <PasswordInput
        id={id}
        autoComplete={autoComplete}
        aria-describedby={describedBy}
        placeholder={placeholder}
        value={local}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        onFocus={handleFocus}
        onBlur={handleBlur}
        spellCheck={false}
        autoFocus={autoFocus}
        data-crud-focus-target=""
        disabled={disabled}
        readOnly={readOnly}
      />
    )
  }
  return (
    <>
      <Input
        id={id}
        type={inputType}
        aria-required={required || undefined}
        placeholder={placeholder}
        value={local}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        onFocus={handleFocus}
        onBlur={handleBlur}
        spellCheck={false}
        autoFocus={autoFocus}
        data-crud-focus-target=""
        disabled={disabled}
        readOnly={readOnly}
        list={suggestions && suggestions.length > 0 ? datalistId : undefined}
      />
      {suggestions && suggestions.length > 0 && (
        <datalist id={datalistId}>
          {suggestions.map((suggestion) => (
            <option key={suggestion} value={suggestion} />
          ))}
        </datalist>
      )}
    </>
  )
}

// The box must keep showing the separator the rest of the UI displays, which is
// the application locale's — not the dot String() always emits (issues #5552, #7387).
function formatForLocaleInput(value: number | string | null | undefined, locale?: string): string {
  if (value === undefined || value === null) return ''
  if (!isDecimalInput(value)) return String(value)
  const { decimal } = resolveLocaleNumberSeparators(locale)
  return decimal === '.' ? String(value) : String(value).replace('.', decimal)
}

// Local-buffer number input to avoid focus loss when parent re-renders
function NumberInput({
  id,
  value,
  onChange,
  placeholder,
  autoFocus,
  onSubmit,
  exact = false,
  parseValue,
  disabled,
  readOnly,
  bubbleModifiedEnter,
}: {
  id?: string
  value: number | string | null | undefined
  onChange: (v: number | string | undefined) => void
  placeholder?: string
  autoFocus?: boolean
  onSubmit?: () => void
  exact?: boolean
  parseValue?: (raw: string, locale?: string) => number | string | undefined
  disabled?: boolean
  readOnly?: boolean
  bubbleModifiedEnter?: boolean
}) {
  const locale = useOptionalLocale()
  const serializedValue = React.useMemo(() => formatForLocaleInput(value, locale), [value, locale])
  const [local, setLocal] = React.useState<string>(serializedValue)
  const isFocusedRef = React.useRef(false)
  // Users type the separator the surrounding UI displays, which follows the application
  // locale — `110,70` under Polish. `Number()` only ever accepted `.` (issue #5552).
  const parse = React.useCallback(
    (raw: string): number | string | undefined => {
      if (raw === '') return undefined
      if (parseValue) return parseValue(raw, locale)
      return (exact ? parseLocaleDecimal(raw, locale) : parseLocaleNumber(raw, locale)) ?? raw
    },
    [exact, locale, parseValue],
  )
  const commitIfChanged = React.useCallback(() => {
    if (local === serializedValue) return
    onChange(parse(local))
  }, [local, onChange, parse, serializedValue])
  
  React.useEffect(() => {
    // Only sync from props when not focused to avoid caret jumps
    if (!isFocusedRef.current) {
      setLocal(serializedValue)
    }
  }, [serializedValue])
  
  const handleChange = React.useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const next = e.target.value
    setLocal(next)
    onChange(parse(next))
  }, [onChange, parse])

  const handleKeyDown = React.useCallback((e: React.KeyboardEvent<HTMLInputElement>) => {
    if (bubbleModifiedEnter && (e.metaKey || e.ctrlKey) && e.key === 'Enter') return
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      commitIfChanged()
      onSubmit?.()
      return
    }
    // A text input has no native spinner, so keep the step affordance the previous
    // type="number" field offered.
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault()
      // Binary floating point puts 8.2 - 1 at 7.199999999999999; the native spinner
      // re-serialized against the step rather than committing that to form state.
      const parsedBase = parse(local)
      const base = exact
        ? (isDecimalInput(parsedBase) ? parsedBase : 0)
        : (typeof parsedBase === 'number' && Number.isFinite(parsedBase)
            ? parsedBase
            : (parseLocaleNumber(local, locale) ?? 0))
      const step = e.key === 'ArrowUp' ? 1 : -1
      const stepped = exact
        ? decimalToString(addDecimals(base, step))
        : Number((Number(base) + step).toFixed(10))
      setLocal(formatForLocaleInput(stepped, locale))
      onChange(stepped)
    }
  }, [bubbleModifiedEnter, commitIfChanged, exact, local, locale, onChange, onSubmit, parse])
  
  const handleFocus = React.useCallback(() => {
    isFocusedRef.current = true
  }, [])
  
  const handleBlur = React.useCallback(() => {
    isFocusedRef.current = false
    commitIfChanged()
  }, [commitIfChanged])
  
  return (
    // type="text" rather than type="number": the browser sanitizes a type="number" value
    // against the BROWSER locale, so it discards the separator the app locale displays
    // before React ever sees it (issue #5552). inputMode keeps the mobile numeric keypad.
    <Input
      id={id}
      type="text"
      inputMode="decimal"
      // A text input is eligible for autofill and spellcheck; a number field is not.
      autoComplete="off"
      spellCheck={false}
      placeholder={placeholder}
      value={local}
      onChange={handleChange}
      onKeyDown={handleKeyDown}
      onFocus={handleFocus}
      onBlur={handleBlur}
      autoFocus={autoFocus}
      disabled={disabled}
      readOnly={readOnly}
      data-crud-focus-target=""
    />
  )
}

// Local-buffer textarea to avoid form-wide re-renders while typing
function TextAreaInput({
  id,
  value,
  onChange,
  placeholder,
  autoFocus,
  maxLength,
  showCount,
  rows,
  disabled,
  readOnly,
}: {
  id?: string
  value: string
  onChange: (v: string) => void
  placeholder?: string
  autoFocus?: boolean
  maxLength?: number
  showCount?: boolean
  rows?: number
  disabled?: boolean
  readOnly?: boolean
}) {
  const [local, setLocal] = React.useState<string>(value)
  const isFocusedRef = React.useRef(false)
  const commitIfChanged = React.useCallback(() => {
    if (local === value) return
    onChange(local)
  }, [local, onChange, value])

  React.useEffect(() => {
    if (!isFocusedRef.current) setLocal(value)
  }, [value])

  const handleChange = React.useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    if (disabled || readOnly) return
    const next = e.target.value
    setLocal(next)
    onChange(next)
  }, [disabled, readOnly, onChange])

  const handleFocus = React.useCallback(() => { isFocusedRef.current = true }, [])
  const handleBlur = React.useCallback(() => {
    isFocusedRef.current = false
    commitIfChanged()
  }, [commitIfChanged])

  return (
    <Textarea
      id={id}
      placeholder={placeholder}
      value={local}
      onChange={handleChange}
      onFocus={handleFocus}
      onBlur={handleBlur}
      autoFocus={autoFocus}
      maxLength={maxLength}
      showCount={showCount}
      rows={rows}
      disabled={disabled}
      readOnly={readOnly}
      data-crud-focus-target=""
    />
  )
}

// Markdown editor — WYSIWYG MDXEditor (Lexical) wired to the CrudForm value/onChange contract.
type RichTextFieldProps = {
  id?: string
  ariaLabelledBy?: string
  value?: string
  onChange: (content: string) => void
  readOnly: boolean
}

const MarkdownEditor = React.memo(function MarkdownEditor({ id, ariaLabelledBy, value = '', onChange, readOnly }: RichTextFieldProps) {
  return <MarkdownField id={id} ariaLabelledBy={ariaLabelledBy} value={value} onChange={onChange} readOnly={readOnly} />
}, (prev, next) =>
  prev.id === next.id &&
  prev.ariaLabelledBy === next.ariaLabelledBy &&
  prev.value === next.value &&
  prev.readOnly === next.readOnly,
)

// HTML Rich Text editor wrapper for the CrudForm builtin `editor: 'html'`.
// Maps the existing `ui.forms.richtext.*` i18n keys onto the `RichEditor`
// `labels` contract and pins the `standard` toolbar variant — heading
// dropdown + B/I/U + lists + link, matching the legacy behaviour plus
// the Figma `164611:20259` heading selector.
const HtmlRichEditorField = React.memo(function HtmlRichEditorField({ id, ariaLabelledBy, value = '', onChange, readOnly }: RichTextFieldProps) {
  const t = useT()
  const labels = React.useMemo<Partial<RichEditorLabels>>(() => ({
    bold: t('ui.forms.richtext.bold'),
    italic: t('ui.forms.richtext.italic'),
    underline: t('ui.forms.richtext.underline'),
    unorderedList: t('ui.forms.richtext.list'),
    orderedList: t('ui.forms.richtext.orderedList', 'Numbered list'),
    heading: t('ui.forms.richtext.heading', 'Heading'),
    heading1: t('ui.forms.richtext.heading1', 'Heading 1'),
    heading2: t('ui.forms.richtext.heading2', 'Heading 2'),
    heading3: t('ui.forms.richtext.heading3'),
    paragraph: t('ui.forms.richtext.paragraph', 'Paragraph'),
    link: t('ui.forms.richtext.link'),
    linkUrlPrompt: t('ui.forms.richtext.linkUrlPrompt'),
    placeholder: t('ui.forms.richtext.placeholder'),
    comment: t('ui.forms.richtext.comment', 'Add comment'),
    mention: t('ui.forms.richtext.mention', 'Mention'),
    more: t('ui.forms.richtext.more', 'More'),
  }), [t])
  return <RichEditor id={id} aria-labelledby={ariaLabelledBy} value={value} onChange={onChange} disabled={readOnly} variant="full" labels={labels} />
}, (prev, next) =>
  prev.id === next.id &&
  prev.ariaLabelledBy === next.ariaLabelledBy &&
  prev.value === next.value &&
  prev.readOnly === next.readOnly,
)

// Very simple markdown editor with Bold/Italic/Underline + shortcuts.
const SimpleMarkdownEditor = React.memo(function SimpleMarkdownEditor({ id, value = '', onChange, readOnly, commitOnChange }: RichTextFieldProps & { commitOnChange?: boolean }) {
  const t = useT()
  const boldLabel = t('ui.forms.richtext.bold')
  const italicLabel = t('ui.forms.richtext.italic')
  const underlineLabel = t('ui.forms.richtext.underline')
  const markdownPlaceholder = t('ui.forms.richtext.placeholder')
  const sampleText = t('ui.forms.richtext.sampleText')
  const taRef = React.useRef<HTMLTextAreaElement | null>(null)
  const [local, setLocal] = React.useState<string>(value)
  const typingRef = React.useRef(false)

  React.useEffect(() => {
    if (!typingRef.current) setLocal(value)
  }, [value])

  const wrap = (before: string, after: string = before) => {
    const el = taRef.current
    if (!el || readOnly) return
    const start = el.selectionStart ?? 0
    const end = el.selectionEnd ?? 0
    const sel = value.slice(start, end) || sampleText
    const next = value.slice(0, start) + before + sel + after + value.slice(end)
    onChange(next)
    queueMicrotask(() => {
      const caret = start + before.length + sel.length + after.length
      el.focus()
      el.setSelectionRange(caret, caret)
    })
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const isMod = e.metaKey || e.ctrlKey
    if (!isMod) return
    const key = e.key.toLowerCase()
    if (key === 'b') { e.preventDefault(); wrap('**') }
    if (key === 'i') { e.preventDefault(); wrap('_') }
    if (key === 'u') { e.preventDefault(); wrap('__') }
  }

  return (
    <div className="w-full rounded border">
      <div className="flex items-center gap-1 px-2 py-1 border-b">
        <Button variant="ghost" size="sm" disabled={readOnly} className="h-auto px-2 py-0.5 text-xs" onMouseDown={(e) => e.preventDefault()} onClick={() => wrap('**')}>{boldLabel}</Button>
        <Button variant="ghost" size="sm" disabled={readOnly} className="h-auto px-2 py-0.5 text-xs" onMouseDown={(e) => e.preventDefault()} onClick={() => wrap('_')}>{italicLabel}</Button>
        <Button variant="ghost" size="sm" disabled={readOnly} className="h-auto px-2 py-0.5 text-xs" onMouseDown={(e) => e.preventDefault()} onClick={() => wrap('__')}>{underlineLabel}</Button>
      </div>
      <textarea
        id={id}
        ref={taRef}
        readOnly={readOnly}
        className="w-full min-h-[100px] sm:min-h-[160px] resize-y px-2 py-2 font-mono text-sm outline-none"
        spellCheck={false}
        value={local}
        onChange={(event) => {
          const next = event.target.value
          typingRef.current = !commitOnChange
          setLocal(next)
          if (commitOnChange) onChange(next)
        }}
        onBlur={() => { if (typingRef.current) { typingRef.current = false; onChange(local) } }}
        onKeyDown={onKeyDown}
        placeholder={markdownPlaceholder}
      />
    </div>
  )
}, (prev, next) => prev.id === next.id && prev.value === next.value && prev.readOnly === next.readOnly && prev.commitOnChange === next.commitOnChange)

type FieldControlProps = {
  field: CrudField
  value: unknown
  error?: string
  options: CrudFieldOption[]
  setValue: (id: string, v: unknown) => void
  onBlurRequest: (fieldId: string) => void
  values: Record<string, unknown>
  loadFieldOptions: (field: CrudField, query?: string) => Promise<CrudFieldOption[]>
  autoFocus: boolean
  onSubmitRequest?: () => void
  wrapperClassName?: string
  entityIdForField?: string
  recordId?: string
  markRequired?: boolean
  formId: string
  accessLevel?: FieldAccessLevel
  embeddedField?: boolean
  bareCustomField?: boolean
  readableReadOnly?: boolean
}

function ReadableFieldValue({
  id,
  ariaLabelledBy,
  ariaDescribedBy,
  value,
  multiline,
  emptyPlaceholder,
}: {
  id: string
  ariaLabelledBy?: string
  ariaDescribedBy?: string
  value: unknown
  multiline: boolean
  emptyPlaceholder: string
}) {
  const rawText =
    typeof value === 'string'
      ? value
      : typeof value === 'number' || typeof value === 'boolean'
        ? String(value)
        : ''
  const isEmpty = rawText.length === 0
  return (
    <div
      id={id}
      role="group"
      aria-labelledby={ariaLabelledBy}
      aria-describedby={ariaDescribedBy}
      data-crud-readable-value=""
      className={cn(
        'w-full min-w-0 max-w-full select-text rounded-md border border-border/70 bg-muted/30 px-3 py-2 text-sm text-foreground break-words wrap-anywhere',
        multiline ? 'whitespace-pre-wrap' : 'whitespace-normal',
        isEmpty && 'text-muted-foreground',
      )}
    >
      {isEmpty ? emptyPlaceholder : rawText}
    </div>
  )
}

const ignoreEmbeddedFieldEvent = () => {}

const ignoreMaskedFieldChange = () => {}

export function EmbeddedCrudField({
  field,
  values,
  onChange,
  entityId,
  recordId,
  error,
  disabled = false,
}: {
  field: CrudField
  values: Record<string, unknown>
  onChange: FieldControlProps['setValue']
  entityId?: string
  recordId?: string
  error?: string
  disabled?: boolean
}) {
  const formId = React.useId()
  const [loadedOptions, setLoadedOptions] = React.useState<CrudFieldOption[]>([])
  const loadOptions = React.useCallback(async (target: CrudField, query?: string) => {
    if (target.type === 'custom' || !target.loadOptions) return []
    const results = await target.loadOptions(query)
    if (query === undefined) setLoadedOptions(results)
    return results
  }, [])
  const effectiveField = React.useMemo(
    () => disabled ? { ...field, disabled: true } : field,
    [disabled, field],
  )

  return (
    <div inert={disabled || undefined}>
      <FieldControl
        field={effectiveField}
        value={values[field.id]}
        values={values}
        setValue={onChange}
        error={error}
        options={field.type === 'custom' ? [] : loadedOptions.length ? loadedOptions : field.options ?? []}
        loadFieldOptions={loadOptions}
        entityIdForField={entityId}
        recordId={recordId}
        onBlurRequest={ignoreEmbeddedFieldEvent}
        onSubmitRequest={ignoreEmbeddedFieldEvent}
        autoFocus={false}
        formId={formId}
        embeddedField
      />
    </div>
  )
}

function supportsWrapperBlurValidation(field: CrudField): boolean {
  return (
    field.type === 'text' ||
    field.type === 'password' ||
    field.type === 'textarea' ||
    field.type === 'checkbox' ||
    field.type === 'select' ||
    field.type === 'number' ||
    field.type === 'decimal'
  )
}

const CUSTOM_FIELD_CONTROL_SELECTOR = [
  'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="image"])',
  'select',
  'textarea',
  '[role="combobox"]',
  '[role="switch"]',
  '[role="checkbox"]',
  '[role="spinbutton"]',
  '[role="slider"]',
  '[role="textbox"]',
].join(', ')
const AUTO_LABELLED_ATTRIBUTE = 'data-crud-auto-labelled'
const NAME_FROM_CONTENT_ROLES = new Set(['switch', 'checkbox'])

function hasOwnAccessibleName(control: HTMLElement): boolean {
  if ((control.getAttribute('aria-label') ?? '').trim()) return true
  if ((control.getAttribute('aria-labelledby') ?? '').trim()) return true
  if ((control.getAttribute('title') ?? '').trim()) return true
  if (control.closest('label')) return true
  if (control.id && control.ownerDocument.querySelector(`label[for=${JSON.stringify(control.id)}]`)) return true
  const role = control.getAttribute('role')
  return Boolean(role && NAME_FROM_CONTENT_ROLES.has(role) && (control.textContent ?? '').trim())
}

function findUnnamedCustomFieldControls(root: HTMLElement, labelId: string): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(CUSTOM_FIELD_CONTROL_SELECTOR)).filter((control) => {
    if (control.closest('[aria-hidden="true"], [inert]')) return false
    if (control.hasAttribute(AUTO_LABELLED_ATTRIBUTE)) {
      if (control.getAttribute('aria-labelledby') === labelId) return true
      control.removeAttribute(AUTO_LABELLED_ATTRIBUTE)
    }
    return !hasOwnAccessibleName(control)
  })
}

function releaseAutoLabel(control: HTMLElement, labelId: string) {
  if (!control.hasAttribute(AUTO_LABELLED_ATTRIBUTE)) return
  control.removeAttribute(AUTO_LABELLED_ATTRIBUTE)
  if (control.getAttribute('aria-labelledby') === labelId) control.removeAttribute('aria-labelledby')
}

type ListboxMultiSelectProps = {
  id?: string
  options: CrudFieldOption[]
  placeholder?: string
  value: string[]
  onChange: (vals: string[]) => void
  autoFocus?: boolean
  disabled?: boolean
}

const ListboxMultiSelect = React.memo(function ListboxMultiSelect({
  id,
  options,
  placeholder,
  value,
  onChange,
  autoFocus,
  disabled = false,
}: ListboxMultiSelectProps) {
  const t = useT()
  const searchPlaceholder = placeholder || t('ui.forms.listbox.searchPlaceholder')
  const noMatchesLabel = t('ui.forms.listbox.noMatches')
  const [query, setQuery] = React.useState('')
  const filtered = React.useMemo(() => {
    const q = query.toLowerCase().trim()
    if (!q) return options
    return options.filter((o) => o.label.toLowerCase().includes(q) || o.value.toLowerCase().includes(q))
  }, [options, query])
  const toggle = React.useCallback(
    (val: string) => {
      if (disabled) return
      const set = new Set(value)
      if (set.has(val)) set.delete(val)
      else set.add(val)
      onChange(Array.from(set))
    },
    [disabled, value, onChange]
  )
  return (
    <div className="w-full">
      <Input
        id={id}
        className="mb-2"
        size="sm"
        placeholder={searchPlaceholder}
        value={query}
        onChange={(e) => {
          if (disabled) return
          setQuery(e.target.value)
        }}
        autoFocus={autoFocus}
        disabled={disabled}
        data-crud-focus-target=""
      />
      <div className="rounded border max-h-48 overflow-auto divide-y">
        {filtered.map((opt) => {
          const isSel = value.includes(opt.value)
          return (
            <Button
              key={opt.value}
              type="button"
              variant="ghost"
              size="sm"
              disabled={disabled}
              onClick={() => toggle(opt.value)}
              className={`w-full justify-start rounded-none font-normal px-3 py-2 ${isSel ? 'bg-muted' : ''}`}
            >
              <span className="inline-flex items-center gap-2">
                {/* Decorative selection indicator — NOT an interactive Checkbox.
                    The enclosing Button owns the click; a real Radix Checkbox here
                    nests a <button> inside a <button> (hydration error) and its
                    Presence/ref lifecycle drives an infinite update loop when the
                    listbox renders selected values. A plain span mirrors the DS
                    checkbox look without any of that. */}
                <span
                  aria-hidden="true"
                  className={`inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors ${
                    isSel
                      ? 'border-accent-indigo bg-accent-indigo text-accent-indigo-foreground'
                      : 'border-input bg-background'
                  }`}
                >
                  {isSel ? <Check className="size-3.5" aria-hidden="true" /> : null}
                </span>
                <span>{opt.label}</span>
              </span>
            </Button>
          )
        })}
        {!filtered.length ? (
          <div className="px-3 py-2 text-sm text-muted-foreground">{noMatchesLabel}</div>
        ) : null}
      </div>
    </div>
  )
})

const FieldControl = React.memo(function FieldControlImpl({
  field,
  value,
  error,
  options: presentedOptions,
  setValue,
  onBlurRequest,
  values,
  loadFieldOptions,
  autoFocus,
  onSubmitRequest,
  wrapperClassName,
  entityIdForField,
  recordId,
  markRequired,
  formId,
  accessLevel,
  embeddedField,
  bareCustomField = false,
  readableReadOnly = false,
}: FieldControlProps) {
  const { t, label, options } = useCrudFieldPresentation(field, presentedOptions)
  const fieldSetValue = React.useCallback(
    (nextValue: unknown) => setValue(field.id, nextValue),
    [setValue, field.id]
  )
  const isCustomFieldId = bareCustomField || field.id.startsWith('cf_') || field.id.startsWith('cf:')
  const numberFieldSetValue = React.useCallback(
    (nextValue: number | string | undefined) =>
      setValue(field.id, nextValue === undefined && isCustomFieldId ? null : nextValue),
    [setValue, field.id, isCustomFieldId],
  )
  const setFormValue = React.useCallback(
    (targetId: string, nextValue: unknown) => setValue(targetId, nextValue),
    [setValue],
  )
  const builtin = field.type === 'custom' ? null : field
  const hasLoader = typeof builtin?.loadOptions === 'function'
  const disabled = Boolean(field.disabled)
  const readOnly = Boolean(field.readOnly)
  const autoFocusField = autoFocus && !disabled
  const accessLockIcon = isLockedFieldAccessLevel(accessLevel)
    ? <FieldAccessLockIcon entityId={entityIdForField} recordId={recordId} field={field.id} level={accessLevel} />
    : null

  const [optionLoadState, setOptionLoadState] = React.useState<'loading' | 'ready' | 'error'>('loading')
  const [optionRetry, setOptionRetry] = React.useState(0)
  const optionLoader = builtin?.loadOptions

  React.useEffect(() => {
    if (!hasLoader || field.type === 'custom') return
    let active = true
    setOptionLoadState('loading')
    loadFieldOptions(field).then(
      () => { if (active) setOptionLoadState('ready') },
      () => { if (active) setOptionLoadState('error') },
    )
    return () => { active = false }
  }, [field.id, field.type, hasLoader, optionLoader, optionRetry, loadFieldOptions])

  const loadFieldSuggestions = React.useMemo(() => {
    if (!hasLoader) return undefined
    return async (query?: string) => {
      const opts = await loadFieldOptions(field, query)
      return opts.map((opt) => ({ value: opt.value, label: opt.labelKey ? t(opt.labelKey, opt.label) : opt.label }))
    }
  }, [field, hasLoader, loadFieldOptions, t])

  const placeholder = builtin?.placeholder
  const rootClassName = wrapperClassName ? `min-w-0 space-y-field-label ${wrapperClassName}` : 'min-w-0 space-y-field-label'
  const validateOnWrapperBlur = supportsWrapperBlurValidation(field)
  const singleSelectValue = Array.isArray(value)
    ? String(value[0] ?? '')
    : value == null
      ? ''
      : String(value)
  const singleSelectOptions = hasLoader && optionLoadState !== 'ready'
    ? builtin?.options ?? EMPTY_OPTIONS
    : options
  const singleSelectOptionsKey = React.useMemo(
    () => singleSelectOptions.map((opt) => `${opt.value}:${opt.label}`).join('\0'),
    [singleSelectOptions],
  )
  const singleSelectLabel = singleSelectValue
    ? singleSelectOptions.find((option) => option.value === singleSelectValue)?.label
    : undefined

  // Fields rendering a single focusable control get a real htmlFor/id pair;
  // fields rendering a composite widget (date/time pickers, rich text, tags,
  // relation search, multi-value selects) fall back to aria-labelledby on a
  // group wrapper, per #5360's accessible-name requirement.
  const controlId = `${formId}-field-${field.id}`
  const labelId = `${controlId}-label`
  const hasVisibleLabel = label.trim().length > 0
  const usesContentEditableRichText = field.type === 'richtext' && builtin?.editor !== 'simple'
  const usesGroupedCheckboxes =
    field.type === 'select' && Boolean(builtin?.multiple) && builtin?.listbox !== true
  const isReadableTextField = Boolean(readableReadOnly) && (field.type === 'text' || field.type === 'textarea')
  // A custom field renders its own control, so it is named by the label id it is
  // handed (or by the auto-labelling effect below), not by `for`. The grouped
  // checkboxes, contenteditable rich text, and readable text displays are named
  // on a wrapper / on the editable node instead.
  const hasLabelableControl =
    !isReadableTextField && field.type !== 'custom' && !usesContentEditableRichText && !usesGroupedCheckboxes
  const visibleLabelId = !hasLabelableControl && hasVisibleLabel ? labelId : undefined
  const labelHtmlFor = hasLabelableControl ? controlId : undefined
  const descriptionId = field.description ? `${controlId}-description` : undefined
  const errorId = `${controlId}-error`
  const ownsErrorPresentation = !(field.type === 'custom' && field.rendersOwnError)
  const wrapperError = ownsErrorPresentation && error ? error : undefined
  const fieldRootRef = React.useRef<HTMLDivElement | null>(null)
  const isCustomField = field.type === 'custom'

  // Mark the control invalid and tie it to its message. This is applied to the
  // node that carries `controlId` rather than threaded through every renderer's
  // props, so one path covers every field type that exposes a control with that
  // id. Fields without one (custom, checkbox groups) are still announced below.
  // A lazy editor can mount, or swap its editable node, after validation has
  // already failed, so the field is watched and the current node re-marked.
  React.useEffect(() => {
    if (!wrapperError || typeof document === 'undefined') return
    let marked: HTMLElement | null = null
    const unmark = (control: HTMLElement) => {
      control.removeAttribute('aria-invalid')
      const remaining = (control.getAttribute('aria-describedby') ?? '')
        .split(/\s+/)
        .filter((entry) => entry && entry !== errorId)
      if (remaining.length) control.setAttribute('aria-describedby', remaining.join(' '))
      else control.removeAttribute('aria-describedby')
    }
    const mark = () => {
      const control = document.getElementById(controlId)
      if (marked && marked !== control) unmark(marked)
      marked = control
      if (!control) return
      const describedBy = (control.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean)
      if (!describedBy.includes(errorId)) {
        control.setAttribute('aria-describedby', [...describedBy, errorId].join(' '))
      }
      if (control.getAttribute('aria-invalid') !== 'true') control.setAttribute('aria-invalid', 'true')
    }
    mark()
    const root = fieldRootRef.current
    const observer = root && typeof MutationObserver !== 'undefined' ? new MutationObserver(mark) : null
    observer?.observe(root as HTMLElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['id', 'aria-describedby', 'aria-invalid'],
    })
    return () => {
      observer?.disconnect()
      if (marked) unmark(marked)
    }
  }, [wrapperError, controlId, errorId])

  // A custom field renders its own control, so the label above cannot point at
  // it with `for`. A component that forwards `labelId` names itself. For the
  // rest: when the field holds exactly one control without a name of its own,
  // name it by the label. Several unnamed controls are left alone, because the
  // label cannot say which one it describes.
  React.useEffect(() => {
    const root = fieldRootRef.current
    if (!isCustomField || !visibleLabelId || !root || typeof MutationObserver === 'undefined') return
    const apply = () => {
      const unnamed = findUnnamedCustomFieldControls(root, visibleLabelId)
      const single = unnamed.length === 1 ? unnamed[0] : null
      for (const control of Array.from(root.querySelectorAll<HTMLElement>(`[${AUTO_LABELLED_ATTRIBUTE}]`))) {
        if (control !== single) releaseAutoLabel(control, visibleLabelId)
      }
      if (single && !single.hasAttribute(AUTO_LABELLED_ATTRIBUTE)) {
        single.setAttribute('aria-labelledby', visibleLabelId)
        single.setAttribute(AUTO_LABELLED_ATTRIBUTE, '')
      }
    }
    apply()
    const observer = new MutationObserver(apply)
    observer.observe(root, { childList: true, subtree: true })
    return () => {
      observer.disconnect()
      for (const control of Array.from(root.querySelectorAll<HTMLElement>(`[${AUTO_LABELLED_ATTRIBUTE}]`))) {
        releaseAutoLabel(control, visibleLabelId)
      }
    }
  }, [isCustomField, visibleLabelId])

  const fieldLabel = (
    <label
      id={labelId}
      htmlFor={labelHtmlFor}
      className="block text-sm font-medium"
      onClick={usesContentEditableRichText
        ? () => {
            document.getElementById(controlId)?.focus?.()
          }
        : undefined}
    >
      {label}
      {field.required || markRequired ? <span className="text-status-error-text"> *</span> : null}
    </label>
  )

  return (
    <div
      ref={fieldRootRef}
      className={rootClassName}
      data-crud-field-id={field.id}
      onBlur={validateOnWrapperBlur
        ? (event) => {
            const nextFocused = event.relatedTarget
            if (nextFocused instanceof Node && event.currentTarget.contains(nextFocused)) return
            onBlurRequest(field.id)
          }
        : undefined}
    >
      {field.type !== 'checkbox' && hasVisibleLabel
        ? field.help || accessLockIcon
          ? <div className="flex items-center gap-1">
              {fieldLabel}
              {field.help ? <HelpTip title={field.help.title} body={field.help.body} /> : null}
              {accessLockIcon}
            </div>
          : fieldLabel
        : null}
      {field.type === 'text' && (isReadableTextField ? (
        <ReadableFieldValue
          id={controlId}
          ariaLabelledBy={visibleLabelId}
          ariaDescribedBy={descriptionId}
          value={value}
          multiline={false}
          emptyPlaceholder={t('ui.forms.readOnly.emptyValue', '—')}
        />
      ) : (
        <TextInput
          id={controlId}
          required={field.required || markRequired}
          value={value == null ? '' : String(value)}
          placeholder={placeholder}
          onChange={(next) => fieldSetValue(next)}
          autoFocus={autoFocusField}
          onSubmit={onSubmitRequest}
          disabled={disabled}
          readOnly={readOnly}
          suggestions={field.type === 'text' ? field.suggestions : undefined}
          bubbleModifiedEnter={embeddedField}
        />
      ))}
      {field.type === 'password' && (
        <TextInput
          id={controlId}
          value={value == null ? '' : String(value)}
          placeholder={placeholder}
          onChange={(next) => fieldSetValue(next)}
          autoFocus={autoFocusField}
          onSubmit={onSubmitRequest}
          disabled={disabled}
          readOnly={readOnly}
          inputType="password"
          bubbleModifiedEnter={embeddedField}
          autoComplete={field.autoComplete}
          describedBy={descriptionId}
        />
      )}
      {(field.type === 'number' || field.type === 'decimal') && accessLevel === 'masked' && (
        <TextInput
          id={controlId}
          value={value == null ? '' : String(value)}
          onChange={ignoreMaskedFieldChange}
          disabled
          readOnly
          bubbleModifiedEnter={embeddedField}
        />
      )}
      {(field.type === 'number' || field.type === 'decimal') && accessLevel !== 'masked' && (
        <NumberInput
          id={controlId}
          value={typeof value === 'number' || typeof value === 'string' ? value : null}
          placeholder={placeholder}
          onChange={numberFieldSetValue}
          autoFocus={autoFocusField}
          onSubmit={onSubmitRequest}
          exact={field.type === 'decimal'}
          parseValue={builtin?.parseValue}
          disabled={disabled}
          readOnly={readOnly}
          bubbleModifiedEnter={embeddedField}
        />
      )}
      {field.type === 'date' && (
        <DatePicker
          id={controlId}
          dismissBehavior="commit"
          value={typeof value === 'string' && value ? parseISO(value) : value instanceof Date ? value : null}
          onChange={(date) => setValue(field.id, date ? format(date, 'yyyy-MM-dd') : undefined)}
          disabled={disabled}
          readOnly={readOnly}
          placeholder={placeholder}
          minDate={builtin?.minDate}
          maxDate={builtin?.maxDate}
          displayFormat={builtin?.displayFormat}
          closeOnSelect={builtin?.closeOnSelect}
          locale={builtin?.locale}
        />
      )}
      {field.type === 'datetime-local' && (
        <DateTimePicker
          id={controlId}
          dismissBehavior="commit"
          value={typeof value === 'string' && value ? new Date(value) : value instanceof Date ? value : null}
          onChange={(date) => setValue(field.id, date ? format(date, "yyyy-MM-dd'T'HH:mm") : undefined)}
          disabled={disabled}
          readOnly={readOnly}
          placeholder={placeholder}
          minuteStep={builtin?.minuteStep}
          minDate={builtin?.minDate}
          maxDate={builtin?.maxDate}
          displayFormat={builtin?.displayFormat}
          locale={builtin?.locale}
        />
      )}
      {field.type === 'datepicker' && (
        <DatePicker
          id={controlId}
          dismissBehavior="commit"
          value={typeof value === 'string' && value ? parseISO(value) : value instanceof Date ? value : null}
          onChange={(date) => setValue(field.id, date ? format(date, 'yyyy-MM-dd') : undefined)}
          disabled={disabled}
          readOnly={readOnly}
          placeholder={placeholder}
          minDate={builtin?.minDate}
          maxDate={builtin?.maxDate}
          displayFormat={builtin?.displayFormat}
          closeOnSelect={builtin?.closeOnSelect}
          locale={builtin?.locale}
        />
      )}
      {field.type === 'datetime' && (
        <DateTimePicker
          id={controlId}
          dismissBehavior="commit"
          value={typeof value === 'string' && value ? new Date(value) : value instanceof Date ? value : null}
          onChange={(date) => setValue(field.id, date ? date.toISOString() : undefined)}
          disabled={disabled}
          readOnly={readOnly}
          placeholder={placeholder}
          minuteStep={builtin?.minuteStep}
          minDate={builtin?.minDate}
          maxDate={builtin?.maxDate}
          displayFormat={builtin?.displayFormat}
          locale={builtin?.locale}
        />
      )}
      {field.type === 'time' && (
        <TimePicker
          id={controlId}
          value={typeof value === 'string' ? value : null}
          onChange={(time) => setValue(field.id, time ?? undefined)}
          disabled={disabled}
          readOnly={readOnly}
          placeholder={placeholder}
          minuteStep={builtin?.minuteStep}
        />
      )}
      {field.type === 'textarea' && (isReadableTextField ? (
        <ReadableFieldValue
          id={controlId}
          ariaLabelledBy={visibleLabelId}
          ariaDescribedBy={descriptionId}
          value={value}
          multiline
          emptyPlaceholder={t('ui.forms.readOnly.emptyValue', '—')}
        />
      ) : (
        <TextAreaInput
          id={controlId}
          value={value == null ? '' : String(value)}
          placeholder={placeholder}
          onChange={(next) => fieldSetValue(next)}
          autoFocus={autoFocusField}
          maxLength={builtin?.maxLength}
          showCount={builtin?.showCount}
          rows={builtin?.rows}
          disabled={disabled}
          readOnly={readOnly}
        />
      ))}
      {field.type === 'richtext' && builtin?.editor === 'simple' && (
        <SimpleMarkdownEditor id={controlId} value={String(value ?? '')} onChange={fieldSetValue} commitOnChange={embeddedField} readOnly={disabled || readOnly} />
      )}
      {field.type === 'richtext' && builtin?.editor === 'html' && (
        <HtmlRichEditorField
          id={controlId}
          ariaLabelledBy={visibleLabelId}
          value={String(value ?? '')}
          onChange={fieldSetValue}
          readOnly={disabled || readOnly}
        />
      )}
      {field.type === 'richtext' && (!builtin?.editor || (builtin.editor !== 'simple' && builtin.editor !== 'html')) && (
        <MarkdownEditor
          id={controlId}
          ariaLabelledBy={visibleLabelId}
          value={String(value ?? '')}
          onChange={fieldSetValue}
          readOnly={disabled || readOnly}
        />
      )}
      {field.type === 'tags' && (
        <TagsInput
          id={controlId}
          value={Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []}
          onChange={(next) => fieldSetValue(next)}
          placeholder={placeholder}
          autoFocus={autoFocusField}
          suppressInitialSuggestionsOnFocus={autoFocusField}
          suggestions={options.map((opt) => ({ value: opt.value, label: opt.label }))}
          loadSuggestions={loadFieldSuggestions}
          disabled={disabled}
        />
      )}
      {field.type === 'combobox' && (
        <ComboboxInput
          id={controlId}
          value={typeof value === 'string' ? value : String(value ?? '')}
          onChange={(next) => fieldSetValue(next)}
          placeholder={placeholder}
          autoFocus={autoFocusField}
          suggestions={
            builtin?.suggestions
              ? builtin.suggestions
              : options.map((opt) => ({ value: opt.value, label: opt.label }))
          }
          seedOptions={
            builtin?.seedOptions
              ? builtin.seedOptions.map((opt) => ({ value: opt.value, label: opt.label }))
              : undefined
          }
          resolveLabel={builtin?.resolveLabel}
          loadSuggestions={loadFieldSuggestions}
          allowCustomValues={builtin?.allowCustomValues ?? true}
          clearable={!field.required}
          disabled={disabled}
        />
      )}
      {field.type === 'checkbox' && (
        <div className="flex items-center gap-1">
          <label htmlFor={controlId} className="inline-flex items-center gap-2 cursor-pointer">
            <Checkbox
              id={controlId}
              checked={value === true}
              onCheckedChange={(next) => setValue(field.id, next === true)}
              data-crud-focus-target=""
              disabled={disabled}
            />
            <span className="text-sm">{label}</span>
          </label>
          {field.help ? <HelpTip title={field.help.title} body={field.help.body} /> : null}
          {accessLockIcon}
        </div>
      )}
      {field.type === 'select' && !builtin?.multiple && (
        <Select
          key={`${field.id}:${singleSelectValue}:${singleSelectOptionsKey}`}
          // Radix Select MUST be either always-controlled or always-uncontrolled.
          // Passing `value={undefined}` on first render and a string later trips
          // React's "uncontrolled → controlled" warning and breaks Radix's
          // internal state (dropdown flashes / selections no-op). Use empty
          // string for "no selection" instead — Radix treats it the same as
          // undefined for matching SelectItems but keeps the prop type stable.
          value={singleSelectValue}
          onValueChange={(next) => {
            // Custom field clears must be explicit nulls; normal optional
            // fields keep the existing undefined clear semantics.
            if (!next || next === SELECT_CLEAR_SENTINEL) {
              const isCustomField = field.id.startsWith('cf_') || field.id.startsWith('cf:')
              setValue(field.id, isCustomField ? null : undefined)
              return
            }
            setValue(field.id, next)
          }}
          disabled={disabled || readOnly || (hasLoader && optionLoadState !== 'ready' && singleSelectOptions.length === 0)}
        >
          <SelectTrigger id={controlId} data-crud-focus-target="">
            <SelectValue placeholder={t('ui.forms.select.emptyOption', '—')}>
              {singleSelectLabel}
            </SelectValue>
          </SelectTrigger>
          <SelectContent className="w-[var(--radix-select-trigger-width)] max-w-[var(--radix-select-content-available-width)]">
            {!field.required && value != null && value !== '' && (
              <SelectItem value={SELECT_CLEAR_SENTINEL}>
                {t('ui.forms.select.clearOption', '— Clear —')}
              </SelectItem>
            )}
            {singleSelectOptions
              .filter((opt) => opt.value !== '')
              .map((opt) => (
                <SelectItem key={opt.value} value={opt.value}>
                  <span className="min-w-0 whitespace-normal break-words">{opt.label}</span>
                </SelectItem>
              ))}
          </SelectContent>
        </Select>
      )}
      {field.type === 'select' && hasLoader ? (
        <div aria-live="polite" aria-busy={optionLoadState === 'loading'}>
          {optionLoadState === 'loading' ? <LoadingMessage label={t('ui.forms.select.loadingOptions')} /> : null}
          {optionLoadState === 'error' ? (
            <ErrorMessage
              label={t('ui.forms.select.loadOptionsError')}
              action={
                <Button type="button" variant="outline" size="sm" disabled={disabled || readOnly} onClick={() => setOptionRetry((attempt) => attempt + 1)}>
                  {t('ui.forms.select.retryOptions')}
                </Button>
              }
            />
          ) : null}
          {optionLoadState === 'ready' && options.length === 0 ? (
            <p role="status" className="text-sm text-muted-foreground">{t('ui.forms.select.noOptions')}</p>
          ) : null}
        </div>
      ) : null}
      {field.type === 'select' && builtin?.multiple && builtin.listbox === true && (
        <ListboxMultiSelect
          id={controlId}
          options={options}
          placeholder={placeholder}
          value={Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []}
          onChange={(vals) => setValue(field.id, vals)}
          autoFocus={autoFocusField}
          disabled={disabled || readOnly}
        />
      )}
      {field.type === 'select' && builtin?.multiple && builtin.listbox !== true && (
        <div
          className="flex flex-wrap gap-3"
          role="group"
          aria-labelledby={visibleLabelId}
          aria-describedby={wrapperError ? errorId : undefined}
        >
          {options.map((opt) => {
            const arr = Array.isArray(value)
              ? value.filter((item): item is string => typeof item === 'string')
              : []
            const checked = arr.includes(opt.value)
            return (
              <label key={opt.value} className="inline-flex items-center gap-2 cursor-pointer">
                <Checkbox
                  checked={checked}
                  onCheckedChange={(state) => {
                    const next = new Set(arr)
                    if (state === true) {
                      next.add(opt.value)
                    } else {
                      next.delete(opt.value)
                    }
                    setValue(field.id, Array.from(next))
                  }}
                  disabled={disabled}
                />
                <span className="text-sm">{opt.label}</span>
              </label>
            )
          })}
        </div>
      )}
      {field.type === 'relation' && (
        <RelationSelect
          id={controlId}
          options={options}
          placeholder={placeholder}
          value={
            Array.isArray(value)
              ? String(value[0] ?? '')
              : value == null
                ? ''
                : String(value)
          }
          onChange={(selected) => setValue(field.id, selected)}
          autoFocus={autoFocusField}
          disabled={disabled || readOnly}
        />
      )}
      {field.type === 'custom' && (
        <div
          role="group"
          aria-labelledby={visibleLabelId}
          aria-describedby={wrapperError ? errorId : undefined}
          inert={readableReadOnly || undefined}
        >
          {field.component({
            id: field.id,
            labelId: visibleLabelId,
            value,
            error,
            setValue: fieldSetValue,
            setFormValue,
            values,
            entityId: entityIdForField,
            recordId,
            autoFocus,
            disabled,
          })}
        </div>
      )}
      {field.description ? (
        <div id={descriptionId} className="flex items-start gap-2 text-xs text-muted-foreground">
          <Info aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          <div>{field.description}</div>
        </div>
      ) : null}
      {/* The message is its own live region, so it is rendered once: a hidden
          second copy made every text lookup of the message ambiguous. The node
          is always mounted, because a live region inserted together with its
          text is often not read, and it leaves the flow while empty so the
          wrapper spacing does not reserve a line for it. It is polite so a
          failed submit does not talk over the form-level alert. Fields that
          render their own error own their announcement too. */}
      {ownsErrorPresentation ? (
        <div
          id={errorId}
          aria-live="polite"
          aria-atomic="true"
          className={wrapperError ? 'text-xs text-status-error-text' : 'sr-only'}
        >
          {wrapperError ?? ''}
        </div>
      ) : null}
    </div>
  )
},
(prev, next) =>
  prev.field.id === next.field.id &&
  prev.field.type === next.field.type &&
  prev.field.label === next.field.label && prev.field.labelKey === next.field.labelKey &&
  prev.field.description === next.field.description &&
  prev.field.help === next.field.help &&
  (prev.field.type !== 'password' || (next.field.type === 'password' && prev.field.autoComplete === next.field.autoComplete)) &&
  prev.field.required === next.field.required &&
  prev.field.readOnly === next.field.readOnly &&
  prev.field.disabled === next.field.disabled &&
  (prev.field.type === 'custom' || next.field.type === 'custom' || prev.field.loadOptions === next.field.loadOptions) &&
  prev.markRequired === next.markRequired &&
  prev.value === next.value &&
  prev.error === next.error &&
  prev.options === next.options &&
  prev.loadFieldOptions === next.loadFieldOptions &&
  prev.autoFocus === next.autoFocus &&
  prev.onSubmitRequest === next.onSubmitRequest &&
  prev.embeddedField === next.embeddedField &&
  prev.setValue === next.setValue &&
  prev.onBlurRequest === next.onBlurRequest &&
  prev.wrapperClassName === next.wrapperClassName &&
  prev.entityIdForField === next.entityIdForField &&
  prev.recordId === next.recordId &&
  prev.formId === next.formId &&
  prev.accessLevel === next.accessLevel &&
  prev.readableReadOnly === next.readableReadOnly &&
  (prev.field.type !== 'custom' ||
    (prev.values === next.values &&
      prev.field.component === (next.field as CrudCustomField).component &&
      prev.field.rendersOwnError === (next.field as CrudCustomField).rendersOwnError))
)
