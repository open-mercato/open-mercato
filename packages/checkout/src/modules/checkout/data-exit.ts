import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

const CHECKOUT_LINK_TEMPLATE_ALLOW_FIELDS = [
  'id',
  'organization_id',
  'name',
  'title',
  'subtitle',
  'description',
  'logo_attachment_id',
  'logo_url',
  'primary_color',
  'secondary_color',
  'background_color',
  'theme_mode',
  'pricing_mode',
  'fixed_price_amount',
  'fixed_price_currency_code',
  'fixed_price_includes_tax',
  'fixed_price_original_amount',
  'custom_amount_min',
  'custom_amount_max',
  'custom_amount_currency_code',
  'gateway_provider_key',
  'custom_fieldset_code',
  'collect_customer_details',
  'display_custom_fields_on_page',
  'success_title',
  'success_message',
  'cancel_title',
  'cancel_message',
  'error_title',
  'error_message',
  'success_email_subject',
  'success_email_body',
  'send_success_email',
  'error_email_subject',
  'error_email_body',
  'send_error_email',
  'start_email_subject',
  'start_email_body',
  'send_start_email',
  'max_completions',
  'status',
  'checkout_type',
  'sales_channel_id',
  'flat_rate_shipping_amount',
  'flat_rate_shipping_currency_code',
  'flat_rate_shipping_currency_decimal_places',
  'flat_rate_shipping_label',
  'flat_rate_shipping_tax_rate',
  'created_at',
  'updated_at',
  'deleted_at',
]

const CHECKOUT_LEGAL_DOCUMENTS_PATHS = [
  'terms.title',
  'terms.markdown',
  'terms.required',
  'privacyPolicy.title',
  'privacyPolicy.markdown',
  'privacyPolicy.required',
]

const CHECKOUT_CUSTOMER_DATA_PATHS = [
  'firstName',
  'lastName',
  'email',
  'phone',
  'companyName',
  'companyId',
  'address',
]

const CHECKOUT_ACCEPTED_LEGAL_CONSENTS_PATHS = [
  'terms.title',
  'terms.required',
  'terms.acceptedAt',
  'privacyPolicy.title',
  'privacyPolicy.required',
  'privacyPolicy.acceptedAt',
]

export const dataExit: DataExitModuleDeclaration = {
  denyFields: {
    'checkout:checkout_link_template': ['password_hash'],
    'checkout:checkout_link': ['password_hash'],
  },
  gdprReturn: {
    entities: {
      'checkout:checkout_session': {
        allowFields: [
          'id', 'organization_id', 'cart_id', 'store_id', 'link_id',
          'channel', 'status', 'step', 'currency_code', 'locale', 'email', 'phone',
          'customer_id', 'customer_user_id', 'delivery_window_id', 'payment_method_code',
          'outcome_kind', 'sales_order_id', 'sales_quote_id', 'terms_accepted_at',
          'expires_at', 'completed_at', 'created_at', 'updated_at', 'deleted_at',
        ],
      },
      'checkout:checkout_session_event': {
        allowFields: ['id', 'organization_id', 'session_id', 'kind', 'actor', 'created_at'],
      },
      'checkout:checkout_session_attempt': {
        allowFields: [
          'id', 'organization_id', 'session_id', 'attempt', 'outcome',
          'sales_order_id', 'sales_quote_id', 'created_at', 'updated_at',
        ],
      },
      'checkout:checkout_link_template': {
        allowFields: [...CHECKOUT_LINK_TEMPLATE_ALLOW_FIELDS],
        allowNestedPaths: {
          legal_documents: [...CHECKOUT_LEGAL_DOCUMENTS_PATHS],
        },
      },
      'checkout:checkout_link': {
        allowFields: [
          ...CHECKOUT_LINK_TEMPLATE_ALLOW_FIELDS,
          'template_id',
          'slug',
          'completion_count',
          'active_reservation_count',
          'is_locked',
        ],
        allowNestedPaths: {
          legal_documents: [...CHECKOUT_LEGAL_DOCUMENTS_PATHS],
        },
      },
      'checkout:checkout_link_cart_template': {
        allowFields: [
          'id',
          'organization_id',
          'link_id',
          'product_id',
          'variant_id',
          'name',
          'description',
          'sku',
          'quantity',
          'unit_price_override_amount',
          'unit_price_override_currency_code',
          'unit_price_override_currency_decimal_places',
          'currency_code',
          'image_url',
          'is_quantity_editable',
          'sort_order',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'checkout:checkout_link_slug_owner': {
        allowFields: [
          'id',
          'organization_id',
          'slug',
        ],
      },
      'checkout:checkout_transaction': {
        allowFields: [
          'id',
          'organization_id',
          'link_id',
          'status',
          'amount',
          'currency_code',
          'first_name',
          'last_name',
          'email',
          'phone',
          'gateway_transaction_id',
          'payment_status',
          'selected_price_item_id',
          'ip_address',
          'user_agent',
          'created_at',
          'updated_at',
        ],
        allowNestedPaths: {
          customer_data: [...CHECKOUT_CUSTOMER_DATA_PATHS],
          accepted_legal_consents: [...CHECKOUT_ACCEPTED_LEGAL_CONSENTS_PATHS],
        },
      },
    },
  },
}

export default dataExit
