# Shared actual runtime stage: corporate trust, supported native clients and private recovery storage.
FROM node:24-alpine AS recovery-tools
WORKDIR /app
COPY docker/README.md docker/cert[s] /tmp/om-certs/
RUN set -eu; \
    mkdir -p /usr/local/share/ca-certificates; \
    for cert in /tmp/om-certs/*.crt /tmp/om-certs/*.pem; do \
        [ -f "$cert" ] || continue; \
        name="$(basename "$cert")"; \
        cp "$cert" "/usr/local/share/ca-certificates/om-extra-${name%.*}.crt"; \
        cat "$cert" >> /etc/ssl/certs/ca-certificates.crt; \
        printf '\n' >> /etc/ssl/certs/ca-certificates.crt; \
    done; \
    rm -rf /tmp/om-certs
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt
ARG ALPINE_MIRROR=""
RUN [ -z "$ALPINE_MIRROR" ] || sed -i "s|https://dl-cdn.alpinelinux.org|$ALPINE_MIRROR|g" /etc/apk/repositories
ARG POSTGRES_CLIENT_MAJOR=17
COPY docker/scripts/install-postgres-clients.sh /usr/local/libexec/om-install-postgres-clients
RUN sh /usr/local/libexec/om-install-postgres-clients "$POSTGRES_CLIENT_MAJOR" \
 && mkdir -p /var/lib/open-mercato/recovery \
 && printf '%s\n' 'Open Mercato private recovery volume' > /var/lib/open-mercato/recovery/.volume-origin \
 && chmod 0700 /var/lib/open-mercato/recovery \
 && chmod 0600 /var/lib/open-mercato/recovery/.volume-origin \
 && chown -R 1001:1001 /var/lib/open-mercato/recovery
ENV OM_BACKUP_BINARIES_DIR=/usr/libexec/postgresql${POSTGRES_CLIENT_MAJOR} \
    OM_RECOVERY_ROOT=/var/lib/open-mercato/recovery
COPY docker/scripts/recovery-entrypoint.sh /usr/local/bin/om-recovery
RUN chmod 0755 /usr/local/bin/om-recovery

FROM node:24-alpine AS builder

# Module registration is generated at build time; keep OSS defaults disabled.
ARG OM_ENABLE_ENTERPRISE_MODULES=false
ARG OM_ENABLE_ENTERPRISE_MODULES_BACKUPS=false
ARG OM_ENABLE_ENTERPRISE_MODULES_APM=false
ARG OM_ENABLE_ENTERPRISE_MODULES_SECURITY=false
ENV OM_ENABLE_ENTERPRISE_MODULES=${OM_ENABLE_ENTERPRISE_MODULES} \
    OM_ENABLE_ENTERPRISE_MODULES_BACKUPS=${OM_ENABLE_ENTERPRISE_MODULES_BACKUPS} \
    OM_ENABLE_ENTERPRISE_MODULES_APM=${OM_ENABLE_ENTERPRISE_MODULES_APM} \
    OM_ENABLE_ENTERPRISE_MODULES_SECURITY=${OM_ENABLE_ENTERPRISE_MODULES_SECURITY}

ARG NEXT_PUBLIC_DOCUMENTS_COLLAB_URL

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    NEXT_PUBLIC_DOCUMENTS_COLLAB_URL=${NEXT_PUBLIC_DOCUMENTS_COLLAB_URL}

WORKDIR /app

# Corporate TLS-intercepting proxies re-sign HTTPS with a root CA the host
# trusts but this build does not, breaking every in-build download (apk, yarn).
# Trust any PEM dropped into docker/certs/ (see its README); no-op when empty.
# The certs land in /usr/local/share/ca-certificates so a later
# update-ca-certificates keeps them, AND get appended to the live bundle so the
# very first apk fetch below already trusts the proxy.
# cert[s] is a glob + docker/README.md an always-present anchor: the COPY then
# succeeds even when docker/certs/ is missing from a partial checkout.
# The anchor MUST live inside docker/: BuildKit only transfers the paths a
# COPY names, so anchoring outside it leaves the whole docker/ directory out
# of the filtered context and the unmatched glob fails on `lstat /docker`.
COPY docker/README.md docker/cert[s] /tmp/om-certs/
RUN set -eu; \
    mkdir -p /usr/local/share/ca-certificates; \
    for cert in /tmp/om-certs/*.crt /tmp/om-certs/*.pem; do \
        [ -f "$cert" ] || continue; \
        name="$(basename "$cert")"; \
        cp "$cert" "/usr/local/share/ca-certificates/om-extra-${name%.*}.crt"; \
        cat "$cert" >> /etc/ssl/certs/ca-certificates.crt; \
        printf '\n' >> /etc/ssl/certs/ca-certificates.crt; \
    done; \
    rm -rf /tmp/om-certs
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt

# Corporate networks that category-block dl-cdn.alpinelinux.org can point apk
# at an internal mirror (e.g. Artifactory alpine remote): set ALPINE_MIRROR in
# the repo-root .env; empty (the default) leaves the official CDN in place.
ARG ALPINE_MIRROR=""
RUN [ -z "$ALPINE_MIRROR" ] || sed -i "s|https://dl-cdn.alpinelinux.org|$ALPINE_MIRROR|g" /etc/apk/repositories

# Install system deps required by optional native modules (Alpine uses apk)
RUN apk add --no-cache python3 make g++ ca-certificates openssl

# Enable Corepack for Yarn
RUN corepack enable

# Copy workspace manifests first so dependency installs stay cached across source-only changes.
COPY package.json yarn.lock .yarnrc.yml turbo.json ./
COPY tsconfig.base.json tsconfig.json ./
COPY apps/design/package.json ./apps/design/
COPY apps/docs/package.json ./apps/docs/
COPY apps/mercato/package.json ./apps/mercato/
COPY apps/storefront/package.json ./apps/storefront/
COPY packages/ai-assistant/package.json ./packages/ai-assistant/
COPY packages/assisted-selling/package.json ./packages/assisted-selling/
COPY packages/availability/package.json ./packages/availability/
COPY packages/cache/package.json ./packages/cache/
COPY packages/cache-provider-ignite/package.json ./packages/cache-provider-ignite/
COPY packages/cache-provider-infinispan/package.json ./packages/cache-provider-infinispan/
COPY packages/cache-provider-jsonfile/package.json ./packages/cache-provider-jsonfile/
COPY packages/cache-provider-keydb/package.json ./packages/cache-provider-keydb/
COPY packages/cache-provider-kit/package.json ./packages/cache-provider-kit/
COPY packages/cache-provider-memcached/package.json ./packages/cache-provider-memcached/
COPY packages/cache-provider-memory/package.json ./packages/cache-provider-memory/
COPY packages/cache-provider-redis-legacy/package.json ./packages/cache-provider-redis-legacy/
COPY packages/cache-provider-redis/package.json ./packages/cache-provider-redis/
COPY packages/cache-provider-sqlite/package.json ./packages/cache-provider-sqlite/
COPY packages/cache-provider-valkey/package.json ./packages/cache-provider-valkey/
COPY packages/cache-redis-protocol/package.json ./packages/cache-redis-protocol/
COPY packages/calendar-sync/package.json ./packages/calendar-sync/
COPY packages/kms-driver-vault/package.json ./packages/kms-driver-vault/
COPY packages/kms-driver-openbao/package.json ./packages/kms-driver-openbao/
COPY packages/search-token-provider-postgres/package.json ./packages/search-token-provider-postgres/
COPY packages/fulltext-meilisearch/package.json ./packages/fulltext-meilisearch/
COPY packages/enterprise-search-kit/package.json ./packages/enterprise-search-kit/
COPY packages/enterprise-search-algolia/package.json ./packages/enterprise-search-algolia/
COPY packages/enterprise-search-aws-opensearch/package.json ./packages/enterprise-search-aws-opensearch/
COPY packages/enterprise-search-azure-ai-search/package.json ./packages/enterprise-search-azure-ai-search/
COPY packages/enterprise-search-gcp-vertex-ai-search/package.json ./packages/enterprise-search-gcp-vertex-ai-search/
COPY packages/vector-store-pgvector/package.json ./packages/vector-store-pgvector/
COPY packages/vector-store-qdrant/package.json ./packages/vector-store-qdrant/
COPY packages/scheduler-provider-bullmq/package.json ./packages/scheduler-provider-bullmq/
COPY packages/scheduler-provider-local/package.json ./packages/scheduler-provider-local/
COPY packages/scheduler-provider-postgres/package.json ./packages/scheduler-provider-postgres/
COPY packages/event-transport-provider-postgres/package.json ./packages/event-transport-provider-postgres/
COPY packages/event-transport-provider-nats/package.json ./packages/event-transport-provider-nats/
COPY packages/carrier-inpost/package.json ./packages/carrier-inpost/
COPY packages/cart/package.json ./packages/cart/
COPY packages/channel-apns/package.json ./packages/channel-apns/
COPY packages/channel-discord/package.json ./packages/channel-discord/
COPY packages/channel-expo/package.json ./packages/channel-expo/
COPY packages/channel-fcm/package.json ./packages/channel-fcm/
COPY packages/channel-gmail/package.json ./packages/channel-gmail/
COPY packages/channel-imap/package.json ./packages/channel-imap/
COPY packages/channel-ms365/package.json ./packages/channel-ms365/
COPY packages/channel-resend/package.json ./packages/channel-resend/
COPY packages/channel-ses/package.json ./packages/channel-ses/
COPY packages/channel-smtp/package.json ./packages/channel-smtp/
COPY packages/checkout/package.json ./packages/checkout/
COPY packages/cli/package.json ./packages/cli/
COPY packages/content/package.json ./packages/content/
COPY packages/core/package.json ./packages/core/
COPY packages/create-app/package.json ./packages/create-app/
COPY packages/customer-groups/package.json ./packages/customer-groups/
COPY packages/documents/package.json ./packages/documents/
COPY packages/ecommerce/package.json ./packages/ecommerce/
COPY packages/enterprise/package.json ./packages/enterprise/
COPY packages/enterprise-channel-google-calendar/package.json ./packages/enterprise-channel-google-calendar/
COPY packages/enterprise-backup-storage-azure-blob/package.json ./packages/enterprise-backup-storage-azure-blob/
COPY packages/enterprise-backup-storage-cloudflare-r2/package.json ./packages/enterprise-backup-storage-cloudflare-r2/
COPY packages/enterprise-backup-storage-gcs/package.json ./packages/enterprise-backup-storage-gcs/
COPY packages/enterprise-backup-storage-kit/package.json ./packages/enterprise-backup-storage-kit/
COPY packages/enterprise-backup-storage-ssh/package.json ./packages/enterprise-backup-storage-ssh/
COPY packages/enterprise-cache-provider-aws-elasticache/package.json ./packages/enterprise-cache-provider-aws-elasticache/
COPY packages/enterprise-cache-provider-azure-managed-redis/package.json ./packages/enterprise-cache-provider-azure-managed-redis/
COPY packages/enterprise-cache-provider-google-memorystore/package.json ./packages/enterprise-cache-provider-google-memorystore/
COPY packages/enterprise-cache-provider-managed-kit/package.json ./packages/enterprise-cache-provider-managed-kit/
COPY packages/enterprise-elevenlabs/package.json ./packages/enterprise-elevenlabs/
COPY packages/enterprise-event-transport-kafka/package.json ./packages/enterprise-event-transport-kafka/
COPY packages/enterprise-kafka-kit/package.json ./packages/enterprise-kafka-kit/
COPY packages/enterprise-kms-driver-aws/package.json ./packages/enterprise-kms-driver-aws/
COPY packages/enterprise-kms-driver-azure/package.json ./packages/enterprise-kms-driver-azure/
COPY packages/enterprise-kms-driver-gcp/package.json ./packages/enterprise-kms-driver-gcp/
COPY packages/enterprise-queue-azure-storage/package.json ./packages/enterprise-queue-azure-storage/
COPY packages/enterprise-queue-gcp-pubsub/package.json ./packages/enterprise-queue-gcp-pubsub/
COPY packages/enterprise-queue-kafka/package.json ./packages/enterprise-queue-kafka/
COPY packages/enterprise-queue-kit/package.json ./packages/enterprise-queue-kit/
COPY packages/enterprise-queue-rabbitmq/package.json ./packages/enterprise-queue-rabbitmq/
COPY packages/enterprise-rate-limit-aws-elasticache/package.json ./packages/enterprise-rate-limit-aws-elasticache/
COPY packages/enterprise-rate-limit-azure-managed-redis/package.json ./packages/enterprise-rate-limit-azure-managed-redis/
COPY packages/enterprise-rate-limit-cloudflare-durable-objects/package.json ./packages/enterprise-rate-limit-cloudflare-durable-objects/
COPY packages/enterprise-rate-limit-google-memorystore/package.json ./packages/enterprise-rate-limit-google-memorystore/
COPY packages/enterprise-rate-limit-kit/package.json ./packages/enterprise-rate-limit-kit/
COPY packages/enterprise-rate-limit-vercel-upstash/package.json ./packages/enterprise-rate-limit-vercel-upstash/
COPY packages/enterprise-queue-sqs/package.json ./packages/enterprise-queue-sqs/
COPY packages/enterprise-rate-limit-vercel-firewall/package.json ./packages/enterprise-rate-limit-vercel-firewall/
COPY packages/enterprise-storage-azure-blob/package.json ./packages/enterprise-storage-azure-blob/
COPY packages/enterprise-storage-cloudflare-r2/package.json ./packages/enterprise-storage-cloudflare-r2/
COPY packages/enterprise-storage-gcs/package.json ./packages/enterprise-storage-gcs/
COPY packages/enterprise-storage-kit/package.json ./packages/enterprise-storage-kit/
COPY packages/eslint-plugin-ds/package.json ./packages/eslint-plugin-ds/
COPY packages/events/package.json ./packages/events/
COPY packages/gateway-autopay/package.json ./packages/gateway-autopay/
COPY packages/gateway-stripe/package.json ./packages/gateway-stripe/
COPY packages/gateway-tpay/package.json ./packages/gateway-tpay/
COPY packages/google-auth/package.json ./packages/google-auth/
COPY packages/guided-tours/package.json ./packages/guided-tours/
COPY packages/gus-regon/package.json ./packages/gus-regon/
COPY packages/inbox-ops/package.json ./packages/inbox-ops/
COPY packages/enterprise-ocr-provider-antigravity/package.json ./packages/enterprise-ocr-provider-antigravity/
COPY packages/enterprise-ocr-provider-azure/package.json ./packages/enterprise-ocr-provider-azure/
COPY packages/enterprise-ocr-provider-claude/package.json ./packages/enterprise-ocr-provider-claude/
COPY packages/enterprise-ocr-provider-codex/package.json ./packages/enterprise-ocr-provider-codex/
COPY packages/enterprise-ocr-provider-google/package.json ./packages/enterprise-ocr-provider-google/
COPY packages/enterprise-ocr-provider-ollama/package.json ./packages/enterprise-ocr-provider-ollama/
COPY packages/enterprise-ocr-provider-openrouter/package.json ./packages/enterprise-ocr-provider-openrouter/
COPY packages/enterprise-ocr-provider-tesseract/package.json ./packages/enterprise-ocr-provider-tesseract/
COPY packages/ocr-provider-openai/package.json ./packages/ocr-provider-openai/
COPY packages/onboarding/package.json ./packages/onboarding/
COPY packages/ledger/package.json ./packages/ledger/
COPY packages/promotions/package.json ./packages/promotions/
COPY packages/product-configurator/package.json ./packages/product-configurator/
COPY packages/queue/package.json ./packages/queue/
COPY packages/queue-provider-bullmq/package.json ./packages/queue-provider-bullmq/
COPY packages/queue-provider-kit/package.json ./packages/queue-provider-kit/
COPY packages/queue-provider-local/package.json ./packages/queue-provider-local/
COPY packages/rate-limit-provider-memory/package.json ./packages/rate-limit-provider-memory/
COPY packages/rate-limit-provider-redis/package.json ./packages/rate-limit-provider-redis/
COPY packages/scheduler/package.json ./packages/scheduler/
COPY packages/search/package.json ./packages/search/
COPY packages/shared/package.json ./packages/shared/
COPY packages/starter/package.json ./packages/starter/
COPY packages/storage-provider-local/package.json ./packages/storage-provider-local/
COPY packages/storage-s3/package.json ./packages/storage-s3/
COPY packages/storefront-ui/package.json ./packages/storefront-ui/
COPY packages/sync-akeneo/package.json ./packages/sync-akeneo/
COPY packages/sync-shopify/package.json ./packages/sync-shopify/
COPY packages/telemetry/package.json ./packages/telemetry/
COPY packages/tillio/package.json ./packages/tillio/
COPY packages/ui/package.json ./packages/ui/
COPY packages/upgrade-actions/package.json ./packages/upgrade-actions/
COPY packages/web-research/package.json ./packages/web-research/
COPY packages/web-research-browser/package.json ./packages/web-research-browser/
COPY packages/web-research-exa/package.json ./packages/web-research-exa/
COPY packages/web-research-firecrawl/package.json ./packages/web-research-firecrawl/
COPY packages/web-research-model/package.json ./packages/web-research-model/
COPY packages/web-research-searxng/package.json ./packages/web-research-searxng/
COPY packages/web-research-serp/package.json ./packages/web-research-serp/
COPY packages/web-research-tavily/package.json ./packages/web-research-tavily/
COPY packages/webhooks/package.json ./packages/webhooks/
COPY scripts/official-modules-setup.mjs ./scripts/
COPY scripts/lib/official-modules.mjs ./scripts/lib/

# Install all dependencies (including devDependencies for build).
RUN yarn install --immutable

# Stage workspace package.json manifests into a single directory so the runner
# stage copies them in one layer instead of one layer per workspace package.
RUN set -eu; \
    mkdir -p /tmp/manifests; \
    find apps packages -maxdepth 2 -name package.json -exec sh -ec ' \
      for f in "$@"; do mkdir -p "/tmp/manifests/$(dirname "$f")" && cp "$f" "/tmp/manifests/$f"; done \
    ' sh {} +

# Copy source files after dependencies are installed.
COPY packages/ ./packages/
COPY apps/ ./apps/
COPY scripts/ ./scripts/
COPY AGENTS.md BACKWARD_COMPATIBILITY.md ./

# Copy other necessary files
COPY jest.config.cjs jest.setup.ts jest.dom.setup.ts ./
COPY eslint.config.mjs ./


# Build the app
# Preserve the historical 8 GiB Next.js heap, including its TypeScript worker.
# Operators may select another explicit web-build cap for their builder resources.
ARG OM_BUILD_NODE_OPTIONS="--max-old-space-size=8192"
ENV NODE_OPTIONS="--max-old-space-size=4096" \
    OM_BUILD_NODE_OPTIONS=${OM_BUILD_NODE_OPTIONS}
RUN yarn build

# Dev prebuild stage: install + build at NATIVE VM filesystem speed.
#
# Doing this work at image-build time (instead of at container start through
# the Windows bind mount) is what makes first boot fast: image builds read and
# write the Linux VM's own filesystem, get BuildKit layer caching (manifests
# unchanged => the whole install layer is reused), and produce Linux-native
# node_modules. The dev stage below copies these artifacts to /opt/prebuilt,
# and dev-entrypoint.sh seeds the runtime named volumes from there — a file
# copy instead of a full install/build over the bind mount.
#
# TURBO_CACHE_DIR rides inside node_modules so the turbo cache travels with
# the seeded volume and `yarn build:packages` at boot becomes cache hits.
FROM node:24-alpine AS dev-build

# Module registration is generated at build time; keep OSS defaults disabled.
ARG OM_ENABLE_ENTERPRISE_MODULES=false
ARG OM_ENABLE_ENTERPRISE_MODULES_BACKUPS=false
ARG OM_ENABLE_ENTERPRISE_MODULES_APM=false
ARG OM_ENABLE_ENTERPRISE_MODULES_SECURITY=false
ENV OM_ENABLE_ENTERPRISE_MODULES=${OM_ENABLE_ENTERPRISE_MODULES} \
    OM_ENABLE_ENTERPRISE_MODULES_BACKUPS=${OM_ENABLE_ENTERPRISE_MODULES_BACKUPS} \
    OM_ENABLE_ENTERPRISE_MODULES_APM=${OM_ENABLE_ENTERPRISE_MODULES_APM} \
    OM_ENABLE_ENTERPRISE_MODULES_SECURITY=${OM_ENABLE_ENTERPRISE_MODULES_SECURITY}

ENV NODE_ENV=development     NEXT_TELEMETRY_DISABLED=1     TURBO_CACHE_DIR=/app/node_modules/.cache/turbo

WORKDIR /app

# Corporate proxy CA trust - see the builder stage comment / docker/certs/README.md.
# cert[s] is a glob + docker/README.md an always-present anchor: the COPY then
# succeeds even when docker/certs/ is missing from a partial checkout.
# The anchor MUST live inside docker/: BuildKit only transfers the paths a
# COPY names, so anchoring outside it leaves the whole docker/ directory out
# of the filtered context and the unmatched glob fails on `lstat /docker`.
COPY docker/README.md docker/cert[s] /tmp/om-certs/
RUN set -eu; \
    mkdir -p /usr/local/share/ca-certificates; \
    for cert in /tmp/om-certs/*.crt /tmp/om-certs/*.pem; do \
        [ -f "$cert" ] || continue; \
        name="$(basename "$cert")"; \
        cp "$cert" "/usr/local/share/ca-certificates/om-extra-${name%.*}.crt"; \
        cat "$cert" >> /etc/ssl/certs/ca-certificates.crt; \
        printf '\n' >> /etc/ssl/certs/ca-certificates.crt; \
    done; \
    rm -rf /tmp/om-certs
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt

# Optional internal Alpine mirror - see the builder stage comment.
ARG ALPINE_MIRROR=""
RUN [ -z "$ALPINE_MIRROR" ] || sed -i "s|https://dl-cdn.alpinelinux.org|$ALPINE_MIRROR|g" /etc/apk/repositories

RUN apk add --no-cache python3 make g++ ca-certificates openssl
RUN corepack enable

# Copy workspace manifests first so dependency installs stay cached across source-only changes.
COPY package.json yarn.lock .yarnrc.yml turbo.json ./
COPY tsconfig.base.json tsconfig.json ./
COPY apps/design/package.json ./apps/design/
COPY apps/docs/package.json ./apps/docs/
COPY apps/mercato/package.json ./apps/mercato/
COPY apps/storefront/package.json ./apps/storefront/
COPY packages/ai-assistant/package.json ./packages/ai-assistant/
COPY packages/assisted-selling/package.json ./packages/assisted-selling/
COPY packages/availability/package.json ./packages/availability/
COPY packages/cache/package.json ./packages/cache/
COPY packages/cache-provider-ignite/package.json ./packages/cache-provider-ignite/
COPY packages/cache-provider-infinispan/package.json ./packages/cache-provider-infinispan/
COPY packages/cache-provider-jsonfile/package.json ./packages/cache-provider-jsonfile/
COPY packages/cache-provider-keydb/package.json ./packages/cache-provider-keydb/
COPY packages/cache-provider-kit/package.json ./packages/cache-provider-kit/
COPY packages/cache-provider-memcached/package.json ./packages/cache-provider-memcached/
COPY packages/cache-provider-memory/package.json ./packages/cache-provider-memory/
COPY packages/cache-provider-redis-legacy/package.json ./packages/cache-provider-redis-legacy/
COPY packages/cache-provider-redis/package.json ./packages/cache-provider-redis/
COPY packages/cache-provider-sqlite/package.json ./packages/cache-provider-sqlite/
COPY packages/cache-provider-valkey/package.json ./packages/cache-provider-valkey/
COPY packages/cache-redis-protocol/package.json ./packages/cache-redis-protocol/
COPY packages/calendar-sync/package.json ./packages/calendar-sync/
COPY packages/kms-driver-vault/package.json ./packages/kms-driver-vault/
COPY packages/kms-driver-openbao/package.json ./packages/kms-driver-openbao/
COPY packages/search-token-provider-postgres/package.json ./packages/search-token-provider-postgres/
COPY packages/fulltext-meilisearch/package.json ./packages/fulltext-meilisearch/
COPY packages/enterprise-search-kit/package.json ./packages/enterprise-search-kit/
COPY packages/enterprise-search-algolia/package.json ./packages/enterprise-search-algolia/
COPY packages/enterprise-search-aws-opensearch/package.json ./packages/enterprise-search-aws-opensearch/
COPY packages/enterprise-search-azure-ai-search/package.json ./packages/enterprise-search-azure-ai-search/
COPY packages/enterprise-search-gcp-vertex-ai-search/package.json ./packages/enterprise-search-gcp-vertex-ai-search/
COPY packages/vector-store-pgvector/package.json ./packages/vector-store-pgvector/
COPY packages/vector-store-qdrant/package.json ./packages/vector-store-qdrant/
COPY packages/scheduler-provider-bullmq/package.json ./packages/scheduler-provider-bullmq/
COPY packages/scheduler-provider-local/package.json ./packages/scheduler-provider-local/
COPY packages/scheduler-provider-postgres/package.json ./packages/scheduler-provider-postgres/
COPY packages/event-transport-provider-postgres/package.json ./packages/event-transport-provider-postgres/
COPY packages/event-transport-provider-nats/package.json ./packages/event-transport-provider-nats/
COPY packages/carrier-inpost/package.json ./packages/carrier-inpost/
COPY packages/cart/package.json ./packages/cart/
COPY packages/channel-apns/package.json ./packages/channel-apns/
COPY packages/channel-discord/package.json ./packages/channel-discord/
COPY packages/channel-expo/package.json ./packages/channel-expo/
COPY packages/channel-fcm/package.json ./packages/channel-fcm/
COPY packages/channel-gmail/package.json ./packages/channel-gmail/
COPY packages/channel-imap/package.json ./packages/channel-imap/
COPY packages/channel-ms365/package.json ./packages/channel-ms365/
COPY packages/channel-resend/package.json ./packages/channel-resend/
COPY packages/channel-ses/package.json ./packages/channel-ses/
COPY packages/channel-smtp/package.json ./packages/channel-smtp/
COPY packages/checkout/package.json ./packages/checkout/
COPY packages/cli/package.json ./packages/cli/
COPY packages/content/package.json ./packages/content/
COPY packages/core/package.json ./packages/core/
COPY packages/create-app/package.json ./packages/create-app/
COPY packages/customer-groups/package.json ./packages/customer-groups/
COPY packages/documents/package.json ./packages/documents/
COPY packages/ecommerce/package.json ./packages/ecommerce/
COPY packages/enterprise/package.json ./packages/enterprise/
COPY packages/enterprise-channel-google-calendar/package.json ./packages/enterprise-channel-google-calendar/
COPY packages/enterprise-backup-storage-azure-blob/package.json ./packages/enterprise-backup-storage-azure-blob/
COPY packages/enterprise-backup-storage-cloudflare-r2/package.json ./packages/enterprise-backup-storage-cloudflare-r2/
COPY packages/enterprise-backup-storage-gcs/package.json ./packages/enterprise-backup-storage-gcs/
COPY packages/enterprise-backup-storage-kit/package.json ./packages/enterprise-backup-storage-kit/
COPY packages/enterprise-backup-storage-ssh/package.json ./packages/enterprise-backup-storage-ssh/
COPY packages/enterprise-cache-provider-aws-elasticache/package.json ./packages/enterprise-cache-provider-aws-elasticache/
COPY packages/enterprise-cache-provider-azure-managed-redis/package.json ./packages/enterprise-cache-provider-azure-managed-redis/
COPY packages/enterprise-cache-provider-google-memorystore/package.json ./packages/enterprise-cache-provider-google-memorystore/
COPY packages/enterprise-cache-provider-managed-kit/package.json ./packages/enterprise-cache-provider-managed-kit/
COPY packages/enterprise-elevenlabs/package.json ./packages/enterprise-elevenlabs/
COPY packages/enterprise-event-transport-kafka/package.json ./packages/enterprise-event-transport-kafka/
COPY packages/enterprise-kafka-kit/package.json ./packages/enterprise-kafka-kit/
COPY packages/enterprise-kms-driver-aws/package.json ./packages/enterprise-kms-driver-aws/
COPY packages/enterprise-kms-driver-azure/package.json ./packages/enterprise-kms-driver-azure/
COPY packages/enterprise-kms-driver-gcp/package.json ./packages/enterprise-kms-driver-gcp/
COPY packages/enterprise-queue-azure-storage/package.json ./packages/enterprise-queue-azure-storage/
COPY packages/enterprise-queue-gcp-pubsub/package.json ./packages/enterprise-queue-gcp-pubsub/
COPY packages/enterprise-queue-kafka/package.json ./packages/enterprise-queue-kafka/
COPY packages/enterprise-queue-kit/package.json ./packages/enterprise-queue-kit/
COPY packages/enterprise-queue-rabbitmq/package.json ./packages/enterprise-queue-rabbitmq/
COPY packages/enterprise-rate-limit-aws-elasticache/package.json ./packages/enterprise-rate-limit-aws-elasticache/
COPY packages/enterprise-rate-limit-azure-managed-redis/package.json ./packages/enterprise-rate-limit-azure-managed-redis/
COPY packages/enterprise-rate-limit-cloudflare-durable-objects/package.json ./packages/enterprise-rate-limit-cloudflare-durable-objects/
COPY packages/enterprise-rate-limit-google-memorystore/package.json ./packages/enterprise-rate-limit-google-memorystore/
COPY packages/enterprise-rate-limit-kit/package.json ./packages/enterprise-rate-limit-kit/
COPY packages/enterprise-rate-limit-vercel-upstash/package.json ./packages/enterprise-rate-limit-vercel-upstash/
COPY packages/enterprise-queue-sqs/package.json ./packages/enterprise-queue-sqs/
COPY packages/enterprise-rate-limit-vercel-firewall/package.json ./packages/enterprise-rate-limit-vercel-firewall/
COPY packages/enterprise-storage-azure-blob/package.json ./packages/enterprise-storage-azure-blob/
COPY packages/enterprise-storage-cloudflare-r2/package.json ./packages/enterprise-storage-cloudflare-r2/
COPY packages/enterprise-storage-gcs/package.json ./packages/enterprise-storage-gcs/
COPY packages/enterprise-storage-kit/package.json ./packages/enterprise-storage-kit/
COPY packages/eslint-plugin-ds/package.json ./packages/eslint-plugin-ds/
COPY packages/events/package.json ./packages/events/
COPY packages/gateway-autopay/package.json ./packages/gateway-autopay/
COPY packages/gateway-stripe/package.json ./packages/gateway-stripe/
COPY packages/gateway-tpay/package.json ./packages/gateway-tpay/
COPY packages/google-auth/package.json ./packages/google-auth/
COPY packages/guided-tours/package.json ./packages/guided-tours/
COPY packages/gus-regon/package.json ./packages/gus-regon/
COPY packages/inbox-ops/package.json ./packages/inbox-ops/
COPY packages/enterprise-ocr-provider-antigravity/package.json ./packages/enterprise-ocr-provider-antigravity/
COPY packages/enterprise-ocr-provider-azure/package.json ./packages/enterprise-ocr-provider-azure/
COPY packages/enterprise-ocr-provider-claude/package.json ./packages/enterprise-ocr-provider-claude/
COPY packages/enterprise-ocr-provider-codex/package.json ./packages/enterprise-ocr-provider-codex/
COPY packages/enterprise-ocr-provider-google/package.json ./packages/enterprise-ocr-provider-google/
COPY packages/enterprise-ocr-provider-ollama/package.json ./packages/enterprise-ocr-provider-ollama/
COPY packages/enterprise-ocr-provider-openrouter/package.json ./packages/enterprise-ocr-provider-openrouter/
COPY packages/enterprise-ocr-provider-tesseract/package.json ./packages/enterprise-ocr-provider-tesseract/
COPY packages/ocr-provider-openai/package.json ./packages/ocr-provider-openai/
COPY packages/onboarding/package.json ./packages/onboarding/
COPY packages/ledger/package.json ./packages/ledger/
COPY packages/promotions/package.json ./packages/promotions/
COPY packages/product-configurator/package.json ./packages/product-configurator/
COPY packages/queue/package.json ./packages/queue/
COPY packages/queue-provider-bullmq/package.json ./packages/queue-provider-bullmq/
COPY packages/queue-provider-kit/package.json ./packages/queue-provider-kit/
COPY packages/queue-provider-local/package.json ./packages/queue-provider-local/
COPY packages/rate-limit-provider-memory/package.json ./packages/rate-limit-provider-memory/
COPY packages/rate-limit-provider-redis/package.json ./packages/rate-limit-provider-redis/
COPY packages/scheduler/package.json ./packages/scheduler/
COPY packages/search/package.json ./packages/search/
COPY packages/shared/package.json ./packages/shared/
COPY packages/starter/package.json ./packages/starter/
COPY packages/storage-provider-local/package.json ./packages/storage-provider-local/
COPY packages/storage-s3/package.json ./packages/storage-s3/
COPY packages/storefront-ui/package.json ./packages/storefront-ui/
COPY packages/sync-akeneo/package.json ./packages/sync-akeneo/
COPY packages/sync-shopify/package.json ./packages/sync-shopify/
COPY packages/telemetry/package.json ./packages/telemetry/
COPY packages/tillio/package.json ./packages/tillio/
COPY packages/ui/package.json ./packages/ui/
COPY packages/upgrade-actions/package.json ./packages/upgrade-actions/
COPY packages/web-research/package.json ./packages/web-research/
COPY packages/web-research-browser/package.json ./packages/web-research-browser/
COPY packages/web-research-exa/package.json ./packages/web-research-exa/
COPY packages/web-research-firecrawl/package.json ./packages/web-research-firecrawl/
COPY packages/web-research-model/package.json ./packages/web-research-model/
COPY packages/web-research-searxng/package.json ./packages/web-research-searxng/
COPY packages/web-research-serp/package.json ./packages/web-research-serp/
COPY packages/web-research-tavily/package.json ./packages/web-research-tavily/
COPY packages/webhooks/package.json ./packages/webhooks/
COPY scripts/official-modules-setup.mjs ./scripts/
COPY scripts/lib/official-modules.mjs ./scripts/lib/

RUN yarn install --immutable

COPY packages/ ./packages/
COPY apps/ ./apps/
COPY scripts/ ./scripts/
COPY AGENTS.md BACKWARD_COMPATIBILITY.md ./
COPY jest.config.cjs jest.setup.ts jest.dom.setup.ts ./
COPY eslint.config.mjs ./

# build -> generate (writes packages/core/generated/) -> rebuild so core picks
# up dist/generated — the same sequence dev-entrypoint.sh runs, done once here.
# `yarn generate` degrades gracefully without a database (skips cache purge).
ENV NODE_OPTIONS="--max-old-space-size=4096" \
    OM_BUILD_NODE_OPTIONS="--max-old-space-size=4096"
RUN yarn build:packages && yarn generate && yarn build:packages

# Self-contained operator CLI image; package compilation and generation only, no Next UI build.
FROM recovery-tools AS maintenance
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1
COPY --from=dev-build --chown=1001:1001 /app /app
USER 1001:1001
WORKDIR /app/apps/mercato
RUN --network=none node /app/apps/mercato/scripts/mercato-cli.mjs entities --help
ENTRYPOINT ["/usr/local/bin/om-recovery"]
CMD ["node", "/app/packages/enterprise/bin/mercato-backup.mjs", "--help"]

# Dev stage: lean runtime + /opt/prebuilt artifacts for volume seeding.
# Stage-to-stage COPY keeps a SINGLE copy of node_modules in the final image
# (moving it within one stage would double the layer size).
FROM recovery-tools AS dev

# Module registration is generated at build time; keep OSS defaults disabled.
ARG OM_ENABLE_ENTERPRISE_MODULES=false
ARG OM_ENABLE_ENTERPRISE_MODULES_BACKUPS=false
ARG OM_ENABLE_ENTERPRISE_MODULES_APM=false
ARG OM_ENABLE_ENTERPRISE_MODULES_SECURITY=false
ENV OM_ENABLE_ENTERPRISE_MODULES=${OM_ENABLE_ENTERPRISE_MODULES} \
    OM_ENABLE_ENTERPRISE_MODULES_BACKUPS=${OM_ENABLE_ENTERPRISE_MODULES_BACKUPS} \
    OM_ENABLE_ENTERPRISE_MODULES_APM=${OM_ENABLE_ENTERPRISE_MODULES_APM} \
    OM_ENABLE_ENTERPRISE_MODULES_SECURITY=${OM_ENABLE_ENTERPRISE_MODULES_SECURITY}

ENV NODE_ENV=development     NEXT_TELEMETRY_DISABLED=1     TURBO_CACHE_DIR=/app/node_modules/.cache/turbo

WORKDIR /app

# Corporate CA trust and Alpine mirror selection are inherited from recovery-tools.

# Build toolchain kept: the entrypoint's fallback `yarn install` (stale
# lockfile vs prebuilt image) still compiles native modules.
RUN apk add --no-cache python3 make g++ ca-certificates openssl
RUN corepack enable

# Prebuilt artifacts, staged OUTSIDE /app because the repo bind mount masks
# /app at runtime. dev-entrypoint.sh seeds the named volumes from here.
COPY --from=dev-build /app/yarn.lock /opt/prebuilt/yarn.lock
COPY --from=dev-build /app/node_modules /opt/prebuilt/node_modules
COPY --from=dev-build /app/packages/core/dist /opt/prebuilt/dist/core
COPY --from=dev-build /app/packages/shared/dist /opt/prebuilt/dist/shared
COPY --from=dev-build /app/packages/ui/dist /opt/prebuilt/dist/ui
COPY --from=dev-build /app/packages/cli/dist /opt/prebuilt/dist/cli
COPY --from=dev-build /app/packages/cache/dist /opt/prebuilt/dist/cache
COPY --from=dev-build /app/packages/cache-provider-jsonfile/dist /opt/prebuilt/dist/cache-provider-jsonfile
COPY --from=dev-build /app/packages/cache-provider-kit/dist /opt/prebuilt/dist/cache-provider-kit
COPY --from=dev-build /app/packages/cache-provider-memory/dist /opt/prebuilt/dist/cache-provider-memory
COPY --from=dev-build /app/packages/cache-provider-redis-legacy/dist /opt/prebuilt/dist/cache-provider-redis-legacy
COPY --from=dev-build /app/packages/cache-provider-sqlite/dist /opt/prebuilt/dist/cache-provider-sqlite
COPY --from=dev-build /app/packages/kms-driver-vault/dist /opt/prebuilt/dist/kms-driver-vault
COPY --from=dev-build /app/packages/enterprise-ocr-provider-antigravity/dist /opt/prebuilt/dist/enterprise-ocr-provider-antigravity
COPY --from=dev-build /app/packages/enterprise-ocr-provider-azure/dist /opt/prebuilt/dist/enterprise-ocr-provider-azure
COPY --from=dev-build /app/packages/enterprise-ocr-provider-claude/dist /opt/prebuilt/dist/enterprise-ocr-provider-claude
COPY --from=dev-build /app/packages/enterprise-ocr-provider-codex/dist /opt/prebuilt/dist/enterprise-ocr-provider-codex
COPY --from=dev-build /app/packages/enterprise-ocr-provider-google/dist /opt/prebuilt/dist/enterprise-ocr-provider-google
COPY --from=dev-build /app/packages/enterprise-ocr-provider-ollama/dist /opt/prebuilt/dist/enterprise-ocr-provider-ollama
COPY --from=dev-build /app/packages/enterprise-ocr-provider-openrouter/dist /opt/prebuilt/dist/enterprise-ocr-provider-openrouter
COPY --from=dev-build /app/packages/enterprise-ocr-provider-tesseract/dist /opt/prebuilt/dist/enterprise-ocr-provider-tesseract
COPY --from=dev-build /app/packages/ocr-provider-openai/dist /opt/prebuilt/dist/ocr-provider-openai
COPY --from=dev-build /app/packages/search-token-provider-postgres/dist /opt/prebuilt/dist/search-token-provider-postgres
COPY --from=dev-build /app/packages/fulltext-meilisearch/dist /opt/prebuilt/dist/fulltext-meilisearch
COPY --from=dev-build /app/packages/vector-store-pgvector/dist /opt/prebuilt/dist/vector-store-pgvector
COPY --from=dev-build /app/packages/vector-store-qdrant/dist /opt/prebuilt/dist/vector-store-qdrant
COPY --from=dev-build /app/packages/scheduler-provider-bullmq/dist /opt/prebuilt/dist/scheduler-provider-bullmq
COPY --from=dev-build /app/packages/scheduler-provider-local/dist /opt/prebuilt/dist/scheduler-provider-local
COPY --from=dev-build /app/packages/scheduler-provider-postgres/dist /opt/prebuilt/dist/scheduler-provider-postgres
COPY --from=dev-build /app/packages/content/dist /opt/prebuilt/dist/content
COPY --from=dev-build /app/packages/checkout/dist /opt/prebuilt/dist/checkout
COPY --from=dev-build /app/packages/assisted-selling/dist /opt/prebuilt/dist/assisted-selling
COPY --from=dev-build /app/packages/availability/dist /opt/prebuilt/dist/availability
COPY --from=dev-build /app/packages/cart/dist /opt/prebuilt/dist/cart
COPY --from=dev-build /app/packages/customer-groups/dist /opt/prebuilt/dist/customer-groups
COPY --from=dev-build /app/packages/ecommerce/dist /opt/prebuilt/dist/ecommerce
COPY --from=dev-build /app/packages/inbox-ops/dist /opt/prebuilt/dist/inbox-ops
COPY --from=dev-build /app/packages/ledger/dist /opt/prebuilt/dist/ledger
COPY --from=dev-build /app/packages/promotions/dist /opt/prebuilt/dist/promotions
COPY --from=dev-build /app/packages/events/dist /opt/prebuilt/dist/events
COPY --from=dev-build /app/packages/event-transport-provider-postgres/dist /opt/prebuilt/dist/event-transport-provider-postgres
COPY --from=dev-build /app/packages/onboarding/dist /opt/prebuilt/dist/onboarding
COPY --from=dev-build /app/packages/queue/dist /opt/prebuilt/dist/queue
COPY --from=dev-build /app/packages/queue-provider-bullmq/dist /opt/prebuilt/dist/queue-provider-bullmq
COPY --from=dev-build /app/packages/queue-provider-kit/dist /opt/prebuilt/dist/queue-provider-kit
COPY --from=dev-build /app/packages/queue-provider-local/dist /opt/prebuilt/dist/queue-provider-local
COPY --from=dev-build /app/packages/rate-limit-provider-memory/dist /opt/prebuilt/dist/rate-limit-provider-memory
COPY --from=dev-build /app/packages/rate-limit-provider-redis/dist /opt/prebuilt/dist/rate-limit-provider-redis
COPY --from=dev-build /app/packages/storage-provider-local/dist /opt/prebuilt/dist/storage-provider-local
COPY --from=dev-build /app/packages/search/dist /opt/prebuilt/dist/search
COPY --from=dev-build /app/packages/scheduler/dist /opt/prebuilt/dist/scheduler
COPY --from=dev-build /app/packages/ai-assistant/dist /opt/prebuilt/dist/ai-assistant
COPY --from=dev-build /app/packages/create-app/dist /opt/prebuilt/dist/create-app
# The documents-collab sidecar runs `dist/server/documents-collab-server.js` out of the shared
# pkg_documents_dist volume, so this package must be seedable like the rest.
COPY --from=dev-build /app/packages/documents/dist /opt/prebuilt/dist/documents
COPY --from=dev-build /app/packages/calendar-sync/dist /opt/prebuilt/dist/calendar-sync
COPY --from=dev-build /app/packages/google-auth/dist /opt/prebuilt/dist/google-auth
COPY --from=dev-build /app/packages/enterprise-channel-google-calendar/dist /opt/prebuilt/dist/enterprise-channel-google-calendar

# Entrypoint scripts are also bind-mounted at runtime (.:/app); baking them in
# keeps the image runnable/consistent on its own and matches the runner stage.
COPY docker/scripts/dev-entrypoint.sh /app/docker/scripts/dev-entrypoint.sh
COPY docker/scripts/init-or-migrate.sh /app/docker/scripts/init-or-migrate.sh
COPY packages/starter/src/encryption-preflight.mjs /app/docker/scripts/encryption-preflight.mjs
COPY docker/scripts/mcp-entrypoint.sh /app/docker/scripts/mcp-entrypoint.sh
RUN chmod +x /app/docker/scripts/dev-entrypoint.sh
RUN chmod +x /app/docker/scripts/init-or-migrate.sh
RUN chmod +x /app/docker/scripts/mcp-entrypoint.sh

EXPOSE 3000 4101
CMD ["/bin/sh", "/app/docker/scripts/dev-entrypoint.sh"]

# Production stage
FROM recovery-tools AS runner

ARG CONTAINER_PORT=3000
ARG DOCUMENTS_COLLAB_PORT=4101
# Chromium backs the Documents PDF export (puppeteer-core). Build with
# --build-arg INSTALL_CHROMIUM=1 to include it; PDF export otherwise returns 503.
ARG INSTALL_CHROMIUM=0

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=${CONTAINER_PORT} \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    UV_THREADPOOL_SIZE=16

WORKDIR /app

# Corporate CA trust and Alpine mirror selection are inherited from recovery-tools.

# Install only production system dependencies (Alpine uses apk)
# sudo runs only the fixed, root-owned storage mount initializer.
RUN if [ "$INSTALL_CHROMIUM" = "1" ]; then \
      apk add --no-cache ca-certificates chromium openssl sudo; \
    else \
      apk add --no-cache ca-certificates openssl sudo; \
    fi

# Enable Corepack for Yarn
RUN corepack enable

# Copy workspace configuration for production install
COPY package.json yarn.lock .yarnrc.yml turbo.json ./
COPY tsconfig.base.json tsconfig.json ./
COPY --from=builder /app/.yarn ./.yarn
COPY --from=builder /tmp/manifests/ ./

# Install only production dependencies
RUN yarn workspaces focus @open-mercato/app --production

# Copy workspace sources after production dependencies are installed.
COPY --from=builder /app/packages/ ./packages/

# Copy built Next.js application
COPY --from=builder /app/apps/mercato/.mercato/next ./apps/mercato/.mercato/next
COPY --from=builder /app/apps/mercato/public ./apps/mercato/public
COPY --from=builder /app/apps/mercato/next.config.ts ./apps/mercato/
COPY --from=builder /app/apps/mercato/components.json ./apps/mercato/
COPY --from=builder /app/apps/mercato/tsconfig.json ./apps/mercato/
COPY --from=builder /app/apps/mercato/postcss.config.mjs ./apps/mercato/

# Copy generated files and other runtime necessities
COPY --chown=1001:1001 --from=builder /app/apps/mercato/.mercato/generated ./apps/mercato/.mercato/generated
COPY --from=builder /app/apps/mercato/src ./apps/mercato/src
COPY --from=builder /app/apps/mercato/types ./apps/mercato/types
# The init/migration entrypoint invokes the workspace CLI through this launcher.
COPY --from=builder /app/apps/mercato/scripts ./apps/mercato/scripts

# Copy Railway entrypoint script
COPY docker/scripts/railway-entrypoint.sh /app/docker/scripts/railway-entrypoint.sh
COPY docker/scripts/init-or-migrate.sh /app/docker/scripts/init-or-migrate.sh
COPY packages/starter/src/encryption-preflight.mjs /app/docker/scripts/encryption-preflight.mjs
COPY docker/scripts/mcp-entrypoint.sh /app/docker/scripts/mcp-entrypoint.sh
# Make entrypoints executable and prepare storage directory for Railway volume mount
RUN chmod +x /app/docker/scripts/railway-entrypoint.sh \
             /app/docker/scripts/init-or-migrate.sh \
             /app/docker/scripts/mcp-entrypoint.sh \
 && mkdir -p /app/apps/mercato/storage

COPY docker/scripts/init-storage.sh /usr/local/sbin/om-init-storage

# The server writes its start lock into .mercato and optimized images into
# .mercato/next/cache. Pre-create named-volume mount points (/tmp/init-marker,
# /run/mcp-shared) and /app/node_modules/.cache with omuser ownership so fresh
# Docker named volumes inherit writable permissions without running as root.
# Keep these chowns non-recursive: a recursive one would copy the whole build
# cache into a new layer.
RUN adduser -D -u 1001 omuser \
 && mkdir -p /app/apps/mercato/.mercato/next/cache \
 && mkdir -p /app/node_modules/.cache /tmp/init-marker /run/mcp-shared \
 && mkdir -p /app/docker/opencode/agents /app/docker/opencode/skills \
 && chown omuser:omuser /app/apps/mercato/.mercato /app/apps/mercato/.mercato/next/cache \
 && chown omuser:omuser /app/apps/mercato/.mercato/generated \
 && find /app/packages \( -path '*/node_modules' -o -path '*/modules/*/api' \) -prune -o -type d -name generated -prune -exec chown -Rh omuser:omuser {} \; \
 && chown omuser:omuser /app/docker/opencode/agents /app/docker/opencode/skills \
 && chown omuser:omuser /app/node_modules/.cache /tmp/init-marker \
 && chmod 0750 /tmp/init-marker \
 && chown 1001:54817 /run/mcp-shared \
 && chmod 0750 /run/mcp-shared \
 && chown -R omuser:omuser /app/apps/mercato/storage \
 && chown root:root /usr/local/sbin/om-init-storage \
 && chmod 0755 /usr/local/sbin/om-init-storage \
 && echo 'omuser ALL=(root) NOPASSWD: /usr/local/sbin/om-init-storage ""' > /etc/sudoers.d/omuser \
 && chmod 0440 /etc/sudoers.d/omuser

USER omuser

EXPOSE ${CONTAINER_PORT} ${DOCUMENTS_COLLAB_PORT}

WORKDIR /app/apps/mercato
CMD ["yarn", "start"]
