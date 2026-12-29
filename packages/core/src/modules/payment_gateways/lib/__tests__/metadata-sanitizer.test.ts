import {
  mergeSanitizedWebhookMetadata,
  sanitizeGatewayMetadataForResponse,
  sanitizeWebhookProviderData,
} from '../metadata-sanitizer'

describe('payment_gateways metadata sanitizer (#13911)', () => {
  describe('sanitizeWebhookProviderData', () => {
    it('retains allow-listed scalar operational fields and drops buyer PII, secrets, and nested objects', () => {
      const rawStripeCharge = {
        id: 'ch_123',
        object: 'charge',
        payment_intent: 'pi_123',
        latest_charge: { id: 'ch_expanded', billing_details: { email: 'expanded@example.com' } },
        status: 'succeeded',
        currency: 'usd',
        amount: 5000,
        amount_captured: 5000,
        amount_refunded: 1200,
        captured: true,
        refunded: false,
        livemode: false,
        created: 1790000000,
        failure_code: 'card_declined',
        client_secret: 'pi_123_secret_leaked',
        clientSecret: 'pi_123_secret_camel',
        clientSession: {
          type: 'embedded',
          rendererKey: 'stripe',
          payload: { clientSecret: 'pi_123_secret_embedded', publishableKey: 'pk_test_123' },
        },
        billing_details: {
          name: 'Alice Buyer',
          email: 'alice@example.com',
          phone: '+15550100',
          address: { line1: '123 Main St', city: 'Warsaw', postal_code: '00-001', country: 'PL' },
        },
        receipt_email: 'alice@example.com',
        receipt_url: 'https://pay.stripe.com/receipts/secret',
        shipping: { name: 'Alice Buyer', phone: '+15550100', address: { line1: '123 Main St' } },
        customer: 'cus_123',
        customer_details: { email: 'alice@example.com', name: 'Alice Buyer' },
        payment_method_details: { card: { last4: '4242', fingerprint: 'fp_123' } },
        metadata: { buyerEmail: 'alice@example.com' },
        description: 'Order for Alice Buyer',
        nullField: null,
        amount_received: Number.NaN,
      }

      expect(sanitizeWebhookProviderData(rawStripeCharge)).toEqual({
        id: 'ch_123',
        object: 'charge',
        payment_intent: 'pi_123',
        status: 'succeeded',
        currency: 'usd',
        amount: 5000,
        amount_captured: 5000,
        amount_refunded: 1200,
        captured: true,
        refunded: false,
        livemode: false,
        created: 1790000000,
        failure_code: 'card_declined',
      })
    })

    it('preserves allow-listed Tpay webhook fields', () => {
      expect(sanitizeWebhookProviderData({
        status: 'correct',
        title: 'TR-ABC-123',
        trDate: '2026-12-23 12:00:00',
        paid: '100.00',
        amount: '100.00',
        testMode: true,
        overpaidByGrosze: 0,
        tr_email: 'buyer@example.com',
        tr_name: 'Jan Kowalski',
      })).toEqual({
        status: 'correct',
        title: 'TR-ABC-123',
        trDate: '2026-12-23 12:00:00',
        paid: '100.00',
        amount: '100.00',
        testMode: true,
        overpaidByGrosze: 0,
      })
    })

    it('returns an empty object for non-plain-object inputs', () => {
      expect(sanitizeWebhookProviderData(null)).toEqual({})
      expect(sanitizeWebhookProviderData(undefined)).toEqual({})
      expect(sanitizeWebhookProviderData(['a'])).toEqual({})
      expect(sanitizeWebhookProviderData('raw')).toEqual({})
    })
  })

  describe('sanitizeGatewayMetadataForResponse', () => {
    it('returns null when gatewayMetadata is null or undefined', () => {
      expect(sanitizeGatewayMetadataForResponse(null)).toBeNull()
      expect(sanitizeGatewayMetadataForResponse(undefined)).toBeNull()
    })

    it('strips clientSession, client_secret, launch/formPost, and buyer PII while preserving safe scalars and nested results', () => {
      const stored = {
        paymentIntentId: 'pi_123',
        publishableKey: 'pk_test_123',
        status: 'succeeded',
        client_secret: 'pi_123_secret_top',
        clientSession: {
          type: 'embedded',
          rendererKey: 'stripe',
          payload: { clientSecret: 'pi_123_secret_session', publishableKey: 'pk_test_123' },
        },
        launch: { token: 'one-time-autopay-token' },
        formPost: { url: 'https://pay.example', fields: { CustomerEmail: 'buyer@example.com' } },
        billing_details: { name: 'Alice', email: 'alice@example.com', phone: '+15550100' },
        receipt_email: 'alice@example.com',
        shipping: { name: 'Alice', address: { line1: '123 Main' } },
        captureResult: {
          chargeId: 'ch_123',
          billing_details: { email: 'nested@example.com' },
          client_secret: 'secret_nested',
        },
        refundResult: {
          refundStatus: 'pending',
          requestedAmount: 25,
          acknowledged: true,
          customerEmail: 'nested@example.com',
        },
        statusResult: {
          remoteId: 'rem_1',
          anomaly: null,
          transactionCount: 1,
          reason: 'OK',
          payerName: 'Alice',
        },
      }

      const sanitized = sanitizeGatewayMetadataForResponse(stored)
      expect(sanitized).toEqual({
        paymentIntentId: 'pi_123',
        publishableKey: 'pk_test_123',
        status: 'succeeded',
        captureResult: { chargeId: 'ch_123' },
        refundResult: { refundStatus: 'pending', requestedAmount: 25, acknowledged: true },
        statusResult: { remoteId: 'rem_1', anomaly: null, transactionCount: 1, reason: 'OK' },
      })
      const serialized = JSON.stringify(sanitized)
      expect(serialized).not.toContain('alice@example.com')
      expect(serialized).not.toContain('buyer@example.com')
      expect(serialized).not.toContain('pi_123_secret')
      expect(serialized).not.toContain('clientSession')
      expect(serialized).not.toContain('one-time-autopay-token')
    })

    it('parses and sanitizes decrypted JSON string payloads', () => {
      const decryptedJson = JSON.stringify({
        id: 'ch_1',
        status: 'succeeded',
        billing_details: { email: 'alice@example.com' },
        client_secret: 'pi_secret_1',
      })

      expect(sanitizeGatewayMetadataForResponse(decryptedJson)).toEqual({
        id: 'ch_1',
        status: 'succeeded',
      })
    })

    it('omits nested result objects when all nested fields are stripped', () => {
      expect(sanitizeGatewayMetadataForResponse({
        captureResult: { billing_details: { email: 'a@b.com' } },
        statusResult: null,
      })).toEqual({
        statusResult: null,
      })
    })
  })

  describe('mergeSanitizedWebhookMetadata', () => {
    it('scrubs legacy PII/secrets from existing metadata while preserving internal session keys and merging safe webhook fields', () => {
      const existing = {
        paymentIntentId: 'pi_123',
        publishableKey: 'pk_test_123',
        clientSession: {
          type: 'embedded',
          rendererKey: 'stripe',
          payload: { clientSecret: 'pi_123_secret_replay', publishableKey: 'pk_test_123' },
        },
        billing_details: { email: 'legacy@example.com' },
        client_secret: 'pi_123_secret_legacy',
      }
      const incoming = {
        id: 'ch_123',
        object: 'charge',
        status: 'succeeded',
        amount_captured: 5000,
        billing_details: { email: 'new@example.com', name: 'New Buyer' },
        receipt_email: 'new@example.com',
        client_secret: 'pi_123_secret_new',
      }

      const merged = mergeSanitizedWebhookMetadata(existing, incoming)
      expect(merged).toEqual({
        paymentIntentId: 'pi_123',
        publishableKey: 'pk_test_123',
        clientSession: existing.clientSession,
        id: 'ch_123',
        object: 'charge',
        status: 'succeeded',
        amount_captured: 5000,
      })
      expect(merged).not.toHaveProperty('billing_details')
      expect(merged).not.toHaveProperty('receipt_email')
      expect(merged).not.toHaveProperty('client_secret')
    })
  })
})
