import {
  componentExtensionHost,
  crudFormExtensionHost,
  dataTableExtensionHost,
  defineModuleExtensionPoints,
  injectionExtensionHost,
} from '@open-mercato/shared/modules/widgets/extension-points'
import { defineReportEmbedHosts } from '@open-mercato/shared/modules/reports/embed-hosts'

const detailHost = (spotId: string, source: string, dataContract?: string) => injectionExtensionHost({
  family: 'detail',
  spotId,
  supported: ['render-widget'],
  contextContract: 'customers.detail.v1',
  dataContract,
  source,
})

export const extensionPoints = defineModuleExtensionPoints({
  moduleId: 'customers',
  hosts: {
    scheduleLinkTypes: injectionExtensionHost({
      family: 'generic',
      spotId: 'schedule:customers.link-types',
      supported: ['headless-widget', 'registry-contribution'],
      dataContract: 'customers.schedule.link-types.v1',
      source: 'components/detail/schedule/LinkedEntitiesField.tsx',
    }),
    companiesTable: dataTableExtensionHost({ tableId: 'customers.companies.list', source: 'backend/customers/companies/page.tsx' }),
    dealsTable: dataTableExtensionHost({ tableId: 'customers.deals.list', source: 'backend/customers/deals/page.tsx' }),
    pipelineDealCard: componentExtensionHost({
      componentId: 'section:customers.deals.pipelineCard',
      propsContract: 'customers.deals.pipeline-card.v1',
      source: [
        'backend/customers/deals/pipeline/components/DealCard.tsx',
        'backend/customers/deals/pipeline/components/Lane.tsx',
      ],
    }),
    peopleTable: dataTableExtensionHost({ tableId: 'customers.people.list', source: 'backend/customers/people/page.tsx' }),
    todosTable: dataTableExtensionHost({ tableId: 'customers.todos.list', source: 'components/CustomerTodosTable.tsx' }),
    companyForm: crudFormExtensionHost({ entityId: 'customers.company', spotId: 'crud-form:customers.company', source: ['backend/customers/companies-v2/[id]/page.tsx', 'backend/customers/companies/create/CreateCompanyForm.tsx'] }),
    dealForm: crudFormExtensionHost({ entityId: 'customers.deal', spotId: 'crud-form:customers.deal', source: ['backend/customers/deals/[id]/page.tsx', 'components/detail/create/CreateDealForm.tsx', 'backend/customers/deals/pipeline/components/QuickDealDialog.tsx'] }),
    personForm: crudFormExtensionHost({ entityId: 'customers.person', spotId: 'crud-form:customers.person', source: ['backend/customers/people-v2/[id]/page.tsx', 'backend/customers/people/create/page.tsx', 'components/detail/CreatePersonDialog.tsx'] }),
    calendarEventTypes: injectionExtensionHost({
      family: 'generic',
      spotId: 'calendar:customers.event-types',
      supported: ['headless-widget', 'registry-contribution'],
      dataContract: 'customers.calendar.event-types.v1',
      source: 'lib/calendar/eventTypeResolver.ts',
    }),
    calendarEventTypePanel: componentExtensionHost({
      componentId: 'section:customers.calendar-event-editor.type-panel',
      propsContract: 'customers.calendar.event-type-panel.v1',
      source: 'components/calendar/editor/EventTypePanel.tsx',
    }),
    calendarItemSources: injectionExtensionHost({
      family: 'generic',
      spotId: 'calendar:customers.item-sources',
      supported: ['headless-widget', 'registry-contribution'],
      dataContract: 'customers.calendar.item-sources.v1',
      source: 'components/calendar/CalendarScreen.tsx',
    }),
    calendarHeaderActions: injectionExtensionHost({
      family: 'generic',
      spotId: 'calendar:customers.header-actions',
      supported: ['render-widget'],
      source: 'components/calendar/CalendarHeader.tsx',
    }),
    calendarEditor: injectionExtensionHost({
      family: 'generic',
      spotId: 'calendar:customers.editor',
      supported: ['render-widget'],
      source: 'components/calendar/CalendarEventEditor.tsx',
    }),
    calendarExternalItemDetails: componentExtensionHost({
      componentId: 'section:customers.calendar-peek.external-details',
      propsContract: 'customers.calendar.external-item-details.v1',
      source: 'components/calendar/EventPeekPopover.tsx',
    }),
    companyHeaderAvatar: componentExtensionHost({
      componentId: 'section:customers.companies.detailHeader.avatar',
      propsContract: 'customers.company_detail_header_avatar.props.v1',
      source: ['components/detail/DetailHeaderAvatar.tsx', 'components/detail/CompanyDetailHeader.tsx'],
    }),
    companyHeaderActions: detailHost('detail:customers.company:header-actions', 'backend/customers/companies-v2/[id]/page.tsx', 'customers.detail.overview.v1'),
    companySidebar: detailHost('detail:customers.company:sidebar', 'backend/customers/companies-v2/[id]/page.tsx', 'customers.detail.overview.v1'),
    companyTabs: detailHost('detail:customers.company:tabs', 'backend/customers/companies-v2/[id]/page.tsx', 'customers.detail.overview.v1'),
    companyHeader: detailHost('detail:customers.company:header', 'backend/customers/companies-v2/[id]/page.tsx'),
    companyStatusBadges: detailHost('detail:customers.company:status-badges', 'backend/customers/companies-v2/[id]/page.tsx'),
    companyFooter: detailHost('detail:customers.company:footer', 'backend/customers/companies-v2/[id]/page.tsx'),
    companyLegacyDetails: detailHost('customers.company.detail:details', 'backend/customers/companies/[id]/page.tsx'),
    dealHeaderActions: detailHost('detail:customers.deal:header-actions', 'backend/customers/deals/[id]/page.tsx', 'customers.detail.overview.v1'),
    dealSidebar: detailHost('detail:customers.deal:sidebar', 'backend/customers/deals/[id]/page.tsx', 'customers.detail.overview.v1'),
    dealTabs: detailHost('detail:customers.deal:tabs', 'backend/customers/deals/[id]/hooks/useDealInjectedTabs.tsx', 'customers.detail.overview.v1'),
    dealHeader: detailHost('detail:customers.deal:header', 'backend/customers/deals/[id]/page.tsx'),
    dealStatusBadges: detailHost('detail:customers.deal:status-badges', 'backend/customers/deals/[id]/page.tsx'),
    dealFooter: detailHost('detail:customers.deal:footer', 'backend/customers/deals/[id]/page.tsx'),
    personHeaderAvatar: componentExtensionHost({
      componentId: 'section:customers.people.detailHeader.avatar',
      propsContract: 'customers.person_detail_header_avatar.props.v1',
      source: ['components/detail/DetailHeaderAvatar.tsx', 'components/detail/PersonDetailHeader.tsx'],
    }),
    personHeaderActions: detailHost('detail:customers.person:header-actions', 'backend/customers/people-v2/[id]/page.tsx', 'customers.detail.overview.v1'),
    personSidebar: detailHost('detail:customers.person:sidebar', 'backend/customers/people-v2/[id]/page.tsx', 'customers.detail.overview.v1'),
    personTabs: detailHost('detail:customers.person:tabs', 'backend/customers/people-v2/[id]/page.tsx', 'customers.detail.overview.v1'),
    personHeader: detailHost('detail:customers.person:header', 'backend/customers/people-v2/[id]/page.tsx'),
    personStatusBadges: detailHost('detail:customers.person:status-badges', 'backend/customers/people-v2/[id]/page.tsx'),
    personFooter: detailHost('detail:customers.person:footer', 'backend/customers/people-v2/[id]/page.tsx'),
    personLegacyDetails: detailHost('customers.person.detail:details', 'backend/customers/people/[id]/page.tsx'),
  },
})

const customFieldsBindable = { path: 'customFields.*', labelKey: 'reports.embedSpots.fields.customField', label: 'Custom field', kind: 'custom_field' } as const

/**
 * Record pages that can host report / dashboard embeds (reports spec
 * `2026-12-02-reports-record-page-embeds.md`). Plain data, collected by the
 * reports generator. `spotId` is the identity key stored on embeds (legacy
 * `:after-header` naming); embeds render in the v2 pages' footer spot.
 */
export const reportEmbedHosts = defineReportEmbedHosts([
  {
    spotId: 'detail:customers.person:after-header',
    hostEntityId: 'customers.person',
    entityId: 'customers:customer_entity',
    labelKey: 'reports.embedSpots.customersPerson',
    label: 'Customer — person',
    placements: { bottom: extensionPoints.hosts.personFooter.spotId },
    sampleListPath: '/api/customers/people?pageSize=10',
    sampleDetailPath: '/api/customers/people/{id}',
    displayNamePath: 'person.displayName',
    bindableFields: [
      { path: 'person.id', labelKey: 'reports.embedSpots.fields.personId', label: 'Person ID', kind: 'id', target: 'customers.people' },
      { path: 'person.displayName', labelKey: 'reports.embedSpots.fields.displayName', label: 'Display name', kind: 'text' },
      { path: 'person.primaryEmail', labelKey: 'reports.embedSpots.fields.primaryEmail', label: 'Primary email', kind: 'text' },
      { path: 'person.primaryPhone', labelKey: 'reports.embedSpots.fields.primaryPhone', label: 'Primary phone', kind: 'text' },
      { path: 'person.status', labelKey: 'reports.embedSpots.fields.status', label: 'Status', kind: 'text' },
      { path: 'person.lifecycleStage', labelKey: 'reports.embedSpots.fields.lifecycleStage', label: 'Lifecycle stage', kind: 'text' },
      { path: 'person.source', labelKey: 'reports.embedSpots.fields.source', label: 'Source', kind: 'text' },
      { path: 'person.ownerUserId', labelKey: 'reports.embedSpots.fields.ownerUserId', label: 'Owner (user ID)', kind: 'fk', target: 'auth.users' },
      { path: 'profile.companyEntityId', labelKey: 'reports.embedSpots.fields.companyId', label: 'Company ID', kind: 'fk', target: 'customers.companies' },
      { path: 'profile.jobTitle', labelKey: 'reports.embedSpots.fields.jobTitle', label: 'Job title', kind: 'text' },
      { path: 'profile.department', labelKey: 'reports.embedSpots.fields.department', label: 'Department', kind: 'text' },
      customFieldsBindable,
    ],
  },
  {
    spotId: 'detail:customers.company:after-header',
    hostEntityId: 'customers.company',
    entityId: 'customers:customer_entity',
    labelKey: 'reports.embedSpots.customersCompany',
    label: 'Customer — company',
    placements: { bottom: extensionPoints.hosts.companyFooter.spotId },
    sampleListPath: '/api/customers/companies?pageSize=10',
    sampleDetailPath: '/api/customers/companies/{id}',
    displayNamePath: 'company.displayName',
    bindableFields: [
      { path: 'company.id', labelKey: 'reports.embedSpots.fields.companyId', label: 'Company ID', kind: 'id', target: 'customers.companies' },
      { path: 'company.displayName', labelKey: 'reports.embedSpots.fields.displayName', label: 'Display name', kind: 'text' },
      { path: 'company.ownerUserId', labelKey: 'reports.embedSpots.fields.ownerUserId', label: 'Owner (user ID)', kind: 'fk', target: 'auth.users' },
      { path: 'company.primaryEmail', labelKey: 'reports.embedSpots.fields.primaryEmail', label: 'Primary email', kind: 'text' },
      { path: 'company.status', labelKey: 'reports.embedSpots.fields.status', label: 'Status', kind: 'text' },
      { path: 'company.lifecycleStage', labelKey: 'reports.embedSpots.fields.lifecycleStage', label: 'Lifecycle stage', kind: 'text' },
      { path: 'company.source', labelKey: 'reports.embedSpots.fields.source', label: 'Source', kind: 'text' },
      { path: 'profile.industry', labelKey: 'reports.embedSpots.fields.industry', label: 'Industry', kind: 'text' },
      { path: 'profile.domain', labelKey: 'reports.embedSpots.fields.domain', label: 'Domain', kind: 'text' },
      { path: 'profile.sizeBucket', labelKey: 'reports.embedSpots.fields.sizeBucket', label: 'Company size', kind: 'text' },
      customFieldsBindable,
    ],
  },
  {
    spotId: 'detail:customers.deal:after-header',
    hostEntityId: 'customers.deal',
    entityId: 'customers:customer_deal',
    labelKey: 'reports.embedSpots.customersDeal',
    label: 'Customer — deal',
    placements: { bottom: extensionPoints.hosts.dealFooter.spotId },
    sampleListPath: '/api/customers/deals?pageSize=10',
    sampleDetailPath: '/api/customers/deals/{id}?view=lite',
    displayNamePath: 'deal.title',
    bindableFields: [
      { path: 'deal.id', labelKey: 'reports.embedSpots.fields.dealId', label: 'Deal ID', kind: 'id', target: 'customers.deals' },
      { path: 'deal.title', labelKey: 'reports.embedSpots.fields.title', label: 'Title', kind: 'text' },
      { path: 'deal.status', labelKey: 'reports.embedSpots.fields.status', label: 'Status', kind: 'text' },
      { path: 'deal.pipelineId', labelKey: 'reports.embedSpots.fields.pipelineId', label: 'Pipeline ID', kind: 'fk' },
      { path: 'deal.pipelineStageId', labelKey: 'reports.embedSpots.fields.pipelineStageId', label: 'Pipeline stage ID', kind: 'fk' },
      { path: 'deal.ownerUserId', labelKey: 'reports.embedSpots.fields.ownerUserId', label: 'Owner (user ID)', kind: 'fk', target: 'auth.users' },
      { path: 'deal.valueCurrency', labelKey: 'reports.embedSpots.fields.currencyCode', label: 'Currency', kind: 'text' },
      { path: 'deal.source', labelKey: 'reports.embedSpots.fields.source', label: 'Source', kind: 'text' },
      { path: 'companies.0.id', labelKey: 'reports.embedSpots.fields.firstCompanyId', label: 'First linked company ID', kind: 'fk', target: 'customers.companies' },
      { path: 'people.0.id', labelKey: 'reports.embedSpots.fields.firstPersonId', label: 'First linked person ID', kind: 'fk', target: 'customers.people' },
      customFieldsBindable,
    ],
  },
])

export default extensionPoints
