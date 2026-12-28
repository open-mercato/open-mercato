import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Base, ClusterMetadata } from '@platformatic/kafka'
import { QueueDriverError } from '@open-mercato/queue/driver'
import {
  attachClusterIdentityGuard,
  createMskIamBearerToken,
  hasResolvableAuthEnv,
  isOperatorAuthDistinct,
  kafkaAuthSchema,
  kafkaResourceIdentity,
  mapKafkaError,
  parseKafkaBroker,
  parseKafkaBrokers,
  redactKafkaErrorSummary,
  requireEnterpriseKafka,
  resolveKafkaConnectionAuth,
  selectAvailableAuth,
  validateAuthForTls,
  validateAwsRoleArn,
  validateOidcTokenUrl,
  withKafkaAbort,
} from '..'

describe('@open-mercato/enterprise-kafka-kit', () => {
  const originalEnterpriseFlag = process.env.OM_ENABLE_ENTERPRISE_MODULES

  afterEach(() => {
    if (originalEnterpriseFlag === undefined) {
      delete process.env.OM_ENABLE_ENTERPRISE_MODULES
    } else {
      process.env.OM_ENABLE_ENTERPRISE_MODULES = originalEnterpriseFlag
    }
  })

  describe('requireEnterpriseKafka', () => {
    it('fails closed when OM_ENABLE_ENTERPRISE_MODULES is unset or false', () => {
      delete process.env.OM_ENABLE_ENTERPRISE_MODULES
      expect(() => requireEnterpriseKafka()).toThrow(QueueDriverError)
      try {
        requireEnterpriseKafka()
      } catch (error) {
        expect(error).toMatchObject({ code: 'enterprise_required' })
      }

      process.env.OM_ENABLE_ENTERPRISE_MODULES = 'false'
      expect(() => requireEnterpriseKafka()).toThrow(QueueDriverError)
    })

    it('passes when OM_ENABLE_ENTERPRISE_MODULES=true', () => {
      process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
      expect(() => requireEnterpriseKafka()).not.toThrow()
    })
  })

  describe('broker & TLS validation', () => {
    it('parses valid host:port and bracketed IPv6 brokers', () => {
      expect(parseKafkaBroker('kafka-1.internal:9093')).toEqual({
        host: 'kafka-1.internal',
        port: 9093,
        address: 'kafka-1.internal:9093',
        isLoopback: false,
      })
      expect(parseKafkaBroker('localhost:9092')).toEqual({
        host: 'localhost',
        port: 9092,
        address: 'localhost:9092',
        isLoopback: true,
      })
      expect(parseKafkaBroker('127.0.0.1:9092')).toEqual({
        host: '127.0.0.1',
        port: 9092,
        address: '127.0.0.1:9092',
        isLoopback: true,
      })
      expect(parseKafkaBroker('[::1]:9092')).toEqual({
        host: '::1',
        port: 9092,
        address: '[::1]:9092',
        isLoopback: true,
      })
      expect(parseKafkaBroker('[2001:db8::1]:9093')).toEqual({
        host: '2001:db8::1',
        port: 9093,
        address: '[2001:db8::1]:9093',
        isLoopback: false,
      })
    })

    it('rejects malformed brokers, wildcards (0.0.0.0, [::]), trailing dots, schemes, and credentials', () => {
      for (const bad of [
        '',
        'kafka:0',
        'kafka:65536',
        'kafka:09092',
        '0.0.0.0:9092',
        '[::]:9092',
        '[0:0:0:0:0:0:0:0]:9092',
        'localhost.:9092',
        '.localhost:9092',
        'kafka://localhost:9092',
        'user:pass@localhost:9092',
        'localhost:9092/path',
        'localhost:9092?foo=bar',
        '::1:9092',
        '[not-ipv6]:9092',
      ]) {
        expect(parseKafkaBroker(bad)).toBeNull()
      }
    })

    it('accepts tls: false only when every broker is strict loopback', () => {
      expect(parseKafkaBrokers(['localhost:9092', '127.0.0.1:9092', '[::1]:9092'], false)).not.toBeNull()
      expect(parseKafkaBrokers(['127.0.0.1:9092', 'kafka-1.internal:9092'], false)).toBeNull()
      expect(parseKafkaBrokers(['kafka-1.internal:9093'], false)).toBeNull()
      expect(parseKafkaBrokers(['kafka-1.internal:9093'], true)).not.toBeNull()
      expect(parseKafkaBrokers([], true)).toBeNull()
    })
  })

  describe('auth schema, least-privilege selection, and distinct operatorAuth', () => {
    it('enforces mTLS cert/key pairing and strict keys', () => {
      expect(kafkaAuthSchema.safeParse({ certFileEnv: 'KAFKA_CERT' }).success).toBe(false)
      expect(kafkaAuthSchema.safeParse({ keyFileEnv: 'KAFKA_KEY' }).success).toBe(false)
      expect(kafkaAuthSchema.safeParse({ certFileEnv: 'KAFKA_CERT', keyFileEnv: 'KAFKA_KEY' }).success).toBe(true)
      expect(kafkaAuthSchema.safeParse({ unknownKey: true }).success).toBe(false)
      expect(validateAuthForTls({ caFileEnv: 'KAFKA_CA' }, false)).toBe(false)
      expect(validateAuthForTls({ caFileEnv: 'KAFKA_CA' }, true)).toBe(true)
    })

    it('selects the available least-privilege principal across worker-only and operator-only environments', () => {
      const producerAuth = {
        sasl: { mechanism: 'scram-sha-512' as const, usernameEnv: 'P_USER', passwordEnv: 'P_PASS' },
      }
      const consumerAuth = {
        sasl: { mechanism: 'scram-sha-512' as const, usernameEnv: 'C_USER', passwordEnv: 'C_PASS' },
      }
      const operatorAuth = {
        sasl: { mechanism: 'scram-sha-512' as const, usernameEnv: 'O_USER', passwordEnv: 'O_PASS' },
      }

      const workerOnlyEnv = { C_USER: 'worker', C_PASS: 'worker-secret' }
      expect(hasResolvableAuthEnv(producerAuth, workerOnlyEnv)).toBe(false)
      expect(hasResolvableAuthEnv(consumerAuth, workerOnlyEnv)).toBe(true)
      expect(selectAvailableAuth([producerAuth, consumerAuth, operatorAuth], workerOnlyEnv)).toBe(consumerAuth)

      const operatorOnlyEnv = { O_USER: 'operator', O_PASS: 'operator-secret' }
      expect(selectAvailableAuth([producerAuth, operatorAuth, consumerAuth], operatorOnlyEnv)).toBe(operatorAuth)

      // Fails closed if none of the configured principals has populated env vars
      expect(() => selectAvailableAuth([producerAuth, consumerAuth, operatorAuth], {})).toThrow(QueueDriverError)
      // Returns undefined when no auth blocks are configured
      expect(selectAvailableAuth([undefined, undefined], {})).toBeUndefined()
    })

    it('rejects operatorAuth sharing credential env vars with auth or consumerAuth', () => {
      const producerAuth = {
        sasl: { mechanism: 'scram-sha-512' as const, usernameEnv: 'P_USER', passwordEnv: 'P_PASS' },
      }
      const consumerAuth = {
        sasl: { mechanism: 'scram-sha-512' as const, usernameEnv: 'C_USER', passwordEnv: 'C_PASS' },
      }
      const sameAsProducer = {
        sasl: { mechanism: 'scram-sha-512' as const, usernameEnv: 'O_USER', passwordEnv: 'P_PASS' },
      }
      const sameAsConsumer = {
        sasl: { mechanism: 'scram-sha-512' as const, usernameEnv: 'O_USER', passwordEnv: 'C_PASS' },
      }
      const distinct = {
        sasl: { mechanism: 'scram-sha-512' as const, usernameEnv: 'O_USER', passwordEnv: 'O_PASS' },
      }

      expect(isOperatorAuthDistinct(sameAsProducer, [producerAuth, consumerAuth], true)).toBe(false)
      expect(isOperatorAuthDistinct(sameAsConsumer, [producerAuth, consumerAuth], true)).toBe(false)
      expect(isOperatorAuthDistinct({}, [producerAuth, consumerAuth], true)).toBe(false)
      expect(isOperatorAuthDistinct(distinct, [producerAuth, consumerAuth], true)).toBe(true)

      const mtlsWorker = { certFileEnv: 'W_CERT', keyFileEnv: 'SHARED_KEY' }
      const mtlsOpSame = { certFileEnv: 'O_CERT', keyFileEnv: 'SHARED_KEY' }
      const mtlsOpDistinct = { certFileEnv: 'O_CERT', keyFileEnv: 'O_KEY' }
      expect(isOperatorAuthDistinct(mtlsOpSame, [mtlsWorker], true)).toBe(false)
      expect(isOperatorAuthDistinct(mtlsOpDistinct, [mtlsWorker], true)).toBe(true)

      const ambientIam = { sasl: { mechanism: 'oauthbearer' as const, mode: 'aws-msk-iam' as const } }
      const distinctRoleIam = {
        sasl: { mechanism: 'oauthbearer' as const, mode: 'aws-msk-iam' as const, roleArnEnv: 'OP_ROLE_ARN' },
      }
      expect(isOperatorAuthDistinct(ambientIam, [ambientIam], true)).toBe(false)
      expect(isOperatorAuthDistinct(distinctRoleIam, [ambientIam], true)).toBe(true)
    })
  })

  describe('OIDC URL, AWS role ARN, and MSK IAM token generation', () => {
    it('enforces https on non-loopback OIDC token URLs', () => {
      expect(validateOidcTokenUrl('https://idp.example.com/oauth2/token').protocol).toBe('https:')
      expect(validateOidcTokenUrl('http://127.0.0.1:8080/token').protocol).toBe('http:')
      expect(validateOidcTokenUrl('http://localhost:8080/token').protocol).toBe('http:')
      expect(validateOidcTokenUrl('http://[::1]:8080/token').protocol).toBe('http:')

      for (const bad of [
        'http://idp.example.com/oauth2/token',
        'http://0.0.0.0:8080/token',
        'http://localhost.:8080/token',
        'https://user:secret@idp.example.com/token',
        'ftp://idp.example.com/token',
      ]) {
        expect(() => validateOidcTokenUrl(bad)).toThrow(QueueDriverError)
      }
    })

    it('preserves whitespace in SASL passwords and OIDC client secrets', async () => {
      const saslAuth = await resolveKafkaConnectionAuth({
        tls: true,
        auth: { sasl: { mechanism: 'scram-sha-512', usernameEnv: 'KAFKA_USER', passwordEnv: 'KAFKA_PASS' } },
        env: { KAFKA_USER: ' worker ', KAFKA_PASS: ' secret with spaces ' },
      })
      expect(saslAuth.sasl).toMatchObject({ username: 'worker', password: ' secret with spaces ' })

      const request = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ access_token: 'test-token' })))
      try {
        const oidcAuth = await resolveKafkaConnectionAuth({
          tls: true,
          auth: { sasl: { mechanism: 'oauthbearer', mode: 'oidc', tokenUrlEnv: 'TOKEN_URL', clientIdEnv: 'CLIENT_ID', clientSecretEnv: 'CLIENT_SECRET' } },
          env: { TOKEN_URL: ' https://idp.example.test/token ', CLIENT_ID: ' worker ', CLIENT_SECRET: ' oidc secret ' },
        })
        const sasl = oidcAuth.sasl
        expect(sasl?.mechanism).toBe('OAUTHBEARER')
        if (sasl?.mechanism !== 'OAUTHBEARER' || typeof sasl.token !== 'function') throw new Error('[internal] Missing token callback')
        await sasl.token()
        const form = new URLSearchParams(String(request.mock.calls[0][1]?.body))
        expect(form.get('client_secret')).toBe(' oidc secret ')
        expect(form.get('client_id')).toBe('worker')
      } finally {
        request.mockRestore()
      }
    })

    it('validates AWS IAM role ARNs strictly', () => {
      expect(validateAwsRoleArn('arn:aws:iam::123456789012:role/om-kafka-operator')).toBe(
        'arn:aws:iam::123456789012:role/om-kafka-operator',
      )
      expect(validateAwsRoleArn('arn:aws-us-gov:iam::123456789012:role/service/kafka')).toBe(
        'arn:aws-us-gov:iam::123456789012:role/service/kafka',
      )
      expect(() => validateAwsRoleArn('not-an-arn')).toThrow(QueueDriverError)
      expect(() => validateAwsRoleArn('arn:aws:iam::12345:role/short-account')).toThrow(QueueDriverError)
    })

    it('generates base64url SigV4 presigned MSK IAM bearer tokens', async () => {
      const token = await createMskIamBearerToken({
        region: 'eu-central-1',
        credentials: {
          accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
          secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        },
        signingDate: new Date('2026-12-11T12:00:00Z'),
      })
      const decoded = Buffer.from(token, 'base64url').toString('utf8')
      expect(decoded).toContain('https://kafka.eu-central-1.amazonaws.com/?')
      expect(decoded).toContain('Action=kafka-cluster%3AConnect')
      expect(decoded).toContain('X-Amz-Algorithm=AWS4-HMAC-SHA256')
      expect(decoded).toContain('X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261211%2Feu-central-1%2Fkafka-cluster%2Faws4_request')
      expect(decoded).toContain('X-Amz-Expires=900')
      expect(decoded).toContain('X-Amz-Signature=')
      expect(decoded).toContain('User-Agent=open-mercato-enterprise-kafka-kit')
      expect(decoded).not.toContain('wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY')
    })

    it('resolves TLS PEM files asynchronously and SASL credentials from env without leaking secrets', async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'om-kafka-kit-test-'))
      try {
        const caPath = path.join(dir, 'ca.pem')
        writeFileSync(caPath, '-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----\n')
        const resolved = await resolveKafkaConnectionAuth({
          tls: true,
          auth: {
            caFileEnv: 'TEST_CA',
            sasl: { mechanism: 'scram-sha-512', usernameEnv: 'TEST_USER', passwordEnv: 'TEST_PASS' },
          },
          env: {
            TEST_CA: caPath,
            TEST_USER: 'worker-user',
            TEST_PASS: 'super-secret-password',
          },
        })
        expect(resolved.tls?.rejectUnauthorized).toBe(true)
        expect(resolved.tls?.ca).toBeInstanceOf(Buffer)
        expect(resolved.sasl).toMatchObject({
          mechanism: 'SCRAM-SHA-512',
          username: 'worker-user',
          password: 'super-secret-password',
        })

        await expect(
          resolveKafkaConnectionAuth({
            tls: true,
            auth: {
              sasl: { mechanism: 'scram-sha-512', usernameEnv: 'TEST_USER', passwordEnv: 'MISSING_PASS' },
            },
            env: { TEST_USER: 'worker-user' },
          }),
        ).rejects.toThrow(QueueDriverError)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })

  describe('resource identity namespacing', () => {
    it('separates topic vs group identities and namespaces by cluster id', () => {
      const topicA = kafkaResourceIdentity('cluster-1', 'topic', 'shared-name')
      const groupA = kafkaResourceIdentity('cluster-1', 'group', 'shared-name')
      const topicB = kafkaResourceIdentity('cluster-2', 'topic', 'shared-name')

      expect(topicA).toMatch(/^[a-f0-9]{64}$/)
      expect(topicA).not.toBe(groupA)
      expect(topicA).not.toBe(topicB)
      expect(kafkaResourceIdentity('cluster-1', 'topic', 'shared-name')).toBe(topicA)
    })
  })

  describe('ClusterIdentityGuard', () => {
    function createFakeClient(clusterIdSequence: string[]) {
      const emitter = new EventEmitter() as EventEmitter & {
        currentMetadata?: ClusterMetadata
        metadata: jest.Mock<Promise<ClusterMetadata>>
      }
      let idx = 0
      emitter.metadata = jest.fn(async () => {
        const id = clusterIdSequence[Math.min(idx, clusterIdSequence.length - 1)]
        idx += 1
        const meta = {
          id,
          brokers: new Map(),
          controllerId: 1,
          topics: new Map(),
          lastUpdate: Date.now(),
        } as ClusterMetadata
        emitter.currentMetadata = meta
        emitter.emit('client:metadata', meta)
        return meta
      })
      return emitter
    }

    it('verifies expected cluster ID, invokes onNeedsRevalidation on reconnect, and blocks further I/O on mismatch', async () => {
      const fake = createFakeClient(['cluster-ok', 'cluster-rogue'])
      const onMismatch = jest.fn()
      const onNeedsRevalidation = jest.fn()
      const guard = attachClusterIdentityGuard(
        fake as unknown as Base,
        'cluster-ok',
        {},
        onMismatch,
        onNeedsRevalidation,
      )

      const first = await guard.verify(AbortSignal.timeout(1_000))
      expect(first.id).toBe('cluster-ok')
      expect(guard.isPoisoned()).toBe(false)
      expect(guard.needsRevalidation()).toBe(false)

      await guard.verify(AbortSignal.timeout(1_000))
      expect(fake.metadata).toHaveBeenCalledTimes(1)

      // Reconnect triggers revalidation callback; rogue cluster poisons the client
      fake.emit('client:broker:connect')
      expect(onNeedsRevalidation).toHaveBeenCalledTimes(1)
      expect(guard.needsRevalidation()).toBe(true)
      await expect(guard.verify(AbortSignal.timeout(1_000))).rejects.toMatchObject({ code: 'unavailable' })
      expect(guard.isPoisoned()).toBe(true)
      expect(onMismatch).toHaveBeenCalledTimes(1)

      // Further I/O stays blocked without calling metadata again
      await expect(guard.verify(AbortSignal.timeout(1_000))).rejects.toMatchObject({ code: 'unavailable' })
      expect(fake.metadata).toHaveBeenCalledTimes(2)
    })

    it('re-runs metadata verification when a reconnect occurs while an older verification is in flight', async () => {
      const emitter = new EventEmitter() as EventEmitter & {
        currentMetadata?: ClusterMetadata
        metadata: jest.Mock<Promise<ClusterMetadata>>
      }
      const firstDeferred = Promise.withResolvers<ClusterMetadata>()
      let calls = 0
      emitter.metadata = jest.fn(async () => {
        calls += 1
        if (calls === 1) return firstDeferred.promise
        const rogue = {
          id: 'cluster-rogue-after-reconnect',
          brokers: new Map(),
          controllerId: 1,
          topics: new Map(),
          lastUpdate: Date.now(),
        } as ClusterMetadata
        emitter.currentMetadata = rogue
        emitter.emit('client:metadata', rogue)
        return rogue
      })

      const guard = attachClusterIdentityGuard(emitter as unknown as Base, 'cluster-ok')
      const pending = guard.verify(AbortSignal.timeout(2_000))
      // Trigger reconnect while first metadata RPC is still in flight
      emitter.emit('client:broker:disconnect')
      firstDeferred.resolve({
        id: 'cluster-ok',
        brokers: new Map(),
        controllerId: 1,
        topics: new Map(),
        lastUpdate: Date.now(),
      } as ClusterMetadata)

      await expect(pending).rejects.toMatchObject({ code: 'unavailable' })
      expect(guard.isPoisoned()).toBe(true)
      expect(emitter.metadata).toHaveBeenCalledTimes(2)
    })

    it('fails closed on missing or empty broker cluster ID', async () => {
      const fake = createFakeClient([''])
      const guard = attachClusterIdentityGuard(fake as unknown as Base, 'cluster-ok')
      await expect(guard.verify(AbortSignal.timeout(1_000))).rejects.toMatchObject({ code: 'unavailable' })
      expect(guard.isPoisoned()).toBe(true)
    })
  })

  describe('error mapping and redaction', () => {
    it('redacts raw broker error details and credentials from QueueDriverError and log summaries', async () => {
      const rawError = Object.assign(new Error('SASL auth failed for password=top-secret-password'), { code: 'EAUTH' })
      const mapped = mapKafkaError(rawError, 'unavailable', { packageName: '@open-mercato/enterprise-kafka-kit' })
      expect(mapped).toBeInstanceOf(QueueDriverError)
      expect(mapped.code).toBe('unavailable')
      expect(mapped.message).not.toContain('top-secret-password')

      const summary = redactKafkaErrorSummary(rawError)
      expect(summary).toEqual({ name: 'Error', code: 'EAUTH' })
      expect(JSON.stringify(summary)).not.toContain('top-secret-password')

      const controller = new AbortController()
      controller.abort()
      await expect(
        withKafkaAbort(controller.signal, async () => 'ok', { abortCode: 'publish_uncertain' }),
      ).rejects.toMatchObject({ code: 'publish_uncertain' })
    })
  })
})
