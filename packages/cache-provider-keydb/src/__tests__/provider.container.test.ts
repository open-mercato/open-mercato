import path from 'node:path'
import { defineRespProviderContainerSuite } from '@open-mercato/cache-redis-protocol/test-support/suite'
import { provider } from '../index'

const image = process.arch === 'arm64' ? 'eqalpha/keydb:arm64_v6.3.4' : 'eqalpha/keydb:x86_64_v6.3.4'

defineRespProviderContainerSuite({
  label: `${image} · standalone · ACL + TLS`,
  provider,
  providerEntry: path.resolve(__dirname, '../index.ts'),
  packageName: '@open-mercato/cache-provider-keydb',
  packageDirName: 'cache-provider-keydb',
  engine: { image, serverBinary: 'keydb-server', tls: true },
})
