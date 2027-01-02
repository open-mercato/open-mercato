import type { SearchModuleConfig } from '@open-mercato/shared/modules/search'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CHECKOUT_ENTITY_IDS } from './lib/constants'

function asSearchText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

export const searchConfig: SearchModuleConfig = {
  entities: [
    {
      entityId: CHECKOUT_ENTITY_IDS.link,
      aclFeatures: ['checkout.view'],
      enabled: true,
      priority: 10,
      fieldPolicy: {
        searchable: ['name', 'title', 'slug'],
        excluded: ['password_hash', 'gateway_settings', 'customer_fields_schema'],
      },
      buildSource: async (ctx) => ({
        text: [`${asSearchText(ctx.record.name)}: ${asSearchText(ctx.record.title)} (${asSearchText(ctx.record.slug)})`],
        presenter: { title: asSearchText(ctx.record.name), subtitle: asSearchText(ctx.record.slug) },
        checksumSource: { record: ctx.record, customFields: ctx.customFields },
      }),
      formatResult: async (ctx) => ({
        title: asSearchText(ctx.record.name),
        subtitle: `/pay/${asSearchText(ctx.record.slug)}`,
        icon: 'lucide:link',
      }),
    },
    {
      entityId: CHECKOUT_ENTITY_IDS.template,
      aclFeatures: ['checkout.view'],
      enabled: true,
      priority: 8,
      fieldPolicy: {
        searchable: ['name', 'title'],
        excluded: ['password_hash', 'gateway_settings', 'customer_fields_schema'],
      },
      buildSource: async (ctx) => {
        const { t } = await resolveTranslations()
        const linkTemplate = t('checkout.search.subtitle.linkTemplate', 'Link Template')
        return {
          text: [`${asSearchText(ctx.record.name)}: ${asSearchText(ctx.record.title)}`],
          presenter: { title: asSearchText(ctx.record.name), subtitle: linkTemplate },
          checksumSource: { record: ctx.record, customFields: ctx.customFields },
        }
      },
      formatResult: async (ctx) => {
        const { t } = await resolveTranslations()
        return {
          title: asSearchText(ctx.record.name),
          subtitle: t('checkout.search.subtitle.linkTemplate', 'Link Template'),
          icon: 'lucide:file-text',
        }
      },
    },
    {
      entityId: CHECKOUT_ENTITY_IDS.transaction,
      aclFeatures: ['checkout.view', 'checkout.viewPii'],
      enabled: true,
      priority: 6,
      fieldPolicy: {
        searchable: ['email', 'firstName', 'lastName'],
        excluded: ['customer_data', 'accepted_legal_consents', 'ip_address', 'user_agent'],
      },
      buildSource: async (ctx) => ({
        text: [
          asSearchText(ctx.record.email),
          asSearchText(ctx.record.firstName),
          asSearchText(ctx.record.lastName),
        ],
        fields: {
          email: ctx.record.email,
          first_name: ctx.record.firstName,
          last_name: ctx.record.lastName,
        },
        presenter: {
          title: asSearchText(ctx.record.email),
          subtitle: `${asSearchText(ctx.record.firstName)} ${asSearchText(ctx.record.lastName)}`.trim(),
        },
        checksumSource: { record: ctx.record },
      }),
      formatResult: async (ctx) => ({
        title: asSearchText(ctx.record.email),
        subtitle: `${asSearchText(ctx.record.firstName)} ${asSearchText(ctx.record.lastName)}`.trim(),
        icon: 'lucide:receipt',
      }),
    },
  ],
}

export const config = searchConfig
export default searchConfig
