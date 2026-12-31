import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants";
import { builtinModules } from 'node:module'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { resolveAllowedDevOrigins } from './src/lib/dev-origins'
import { telemetryServerExternalPackages } from '@open-mercato/telemetry/nextjs-config'
import {
  createContentSecurityPolicy,
  devServerLoopbackFrameAncestorOrigins,
} from '@open-mercato/shared/lib/security/contentSecurityPolicy'
import { stripeContentSecurityPolicy } from '@open-mercato/gateway-stripe/contentSecurityPolicy'
import { resolveDocumentsCollaborationCspOrigins } from '@open-mercato/documents/contentSecurityPolicy'
import { openMercatoServerExternalPackages } from '@open-mercato/shared/lib/nextjs/server-external-packages'
import { resolveGuidedTourFrameAncestors } from '@open-mercato/shared/lib/guided-tours/frame-ancestors'
import { normalizeBasePath } from '@open-mercato/shared/lib/url/basePath'

const isDevelopment = process.env.NODE_ENV !== 'production'
const isCiGateBuild = process.env.OM_SKIP_NEXT_BUILD_TYPECHECK === '1'
const allowedDevOrigins = isDevelopment ? resolveAllowedDevOrigins() : []

// Defensive hardening (refs #6132): `transpilePackages` below makes
// webpack/Turbopack process these packages' TypeScript source as first-party
// bundled code instead of treating them as opaque node_modules externals,
// which can skip the default server-target externalization for `node:`
// -prefixed builtin imports (e.g. `node:crypto` in @open-mercato/core's auth
// token hashing) in some bundler/version combinations — webpack would throw
// UnhandledSchemeError and Turbopack would hang. The bare specifier form
// (`crypto`) is unaffected, so rewrite `node:<name>` to `<name>` for every
// Node builtin rather than editing every affected import. This is a no-op
// when the bundler already resolves `node:` imports correctly.
const nodeProtocolResolveAlias = Object.fromEntries(
  builtinModules
    .filter((name) => !name.startsWith('_') && !name.startsWith('node:'))
    .map((name) => [`node:${name}`, name]),
)

const SANDBOXED_FILE_CONTENT_SECURITY_POLICY = "default-src 'none'; sandbox"
const SANDBOXED_FILE_ROUTE_SOURCES = [
  '/api/attachments/file/:path*',
  '/api/agent_orchestrator/artifacts/file/:path*',
  '/api/branding_profiles/logo/:path*',
  '/api/documents/:documentId/attachments/:attachmentId',
  '/api/forms/submissions/:submissionId/attachments/:attachmentId',
  '/api/forms/public/submissions/:submissionId/attachments/:attachmentId',
  '/api/forms/public/submissions/:submissionId/pdf',
  '/api/staff/portal/support-tickets/:ticketId/attachments',
  '/api/warranty_claims/portal/attachments',
  '/api/storage-providers/s3/download',
  '/api/storage-providers/public/:path*',
  '/api/storage-providers/:provider/objects/download',
]

type SecurityHeadersOptions = {
  allowLoopbackFraming: boolean
  extraFrameAncestorOrigins: readonly string[]
}

function buildSecurityHeaders({ allowLoopbackFraming, extraFrameAncestorOrigins }: SecurityHeadersOptions) {
  const originHeaderName = (process.env.CUSTOMER_DOMAIN_ORIGIN_HEADER ?? 'X-Open-Mercato-Origin').trim()
  const contentSecurityPolicy = createContentSecurityPolicy({
    env: process.env,
    ...stripeContentSecurityPolicy,
    connectOrigins: [...stripeContentSecurityPolicy.connectOrigins, ...resolveDocumentsCollaborationCspOrigins()],
    frameAncestorOrigins: [
      ...(allowLoopbackFraming ? devServerLoopbackFrameAncestorOrigins : []),
      ...extraFrameAncestorOrigins,
    ],
  })
  const globalFrameOptionsHeaders = allowLoopbackFraming || extraFrameAncestorOrigins.length > 0
    ? []
    : [{ key: 'X-Frame-Options', value: 'SAMEORIGIN' }]
  const transportSecurityHeaders = process.env.NODE_ENV === 'production'
    && !allowLoopbackFraming
    && parseBooleanWithDefault(process.env.OM_HSTS_ENABLED, true)
    ? [{ key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' }]
    : []
  return [
    {
      source: '/:path*',
      headers: [
        { key: 'Content-Security-Policy', value: contentSecurityPolicy },
        { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Permissions-Policy', value: 'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), usb=()' },
        ...transportSecurityHeaders,
        ...globalFrameOptionsHeaders,
      ],
    },
    // File-serving routes set their own restrictive CSP (sandbox) in the route
    // handler, but the Next.js config layer replaces a CSP set by a handler, so
    // re-declare it here. Add every new route that streams stored or
    // user/agent-authored bytes to SANDBOXED_FILE_ROUTE_SOURCES.
    ...SANDBOXED_FILE_ROUTE_SOURCES.map((source) => ({
      source,
      headers: [
        { key: 'Content-Security-Policy', value: SANDBOXED_FILE_CONTENT_SECURITY_POLICY },
        { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
      ],
    })),
    {
      // The Autopay launch page auto-submits a signed form to Autopay's hosted
      // gateway, which the global form-action 'self' would block. Keep this value
      // in step with LAUNCH_PAGE_CONTENT_SECURITY_POLICY in
      // @open-mercato/gateway-autopay (lib/launch.ts); the Next.js config layer
      // replaces a CSP set by the route handler, so it has to be declared here.
      source: '/api/gateway_autopay/launch',
      headers: [
        { key: 'Content-Security-Policy', value: "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; form-action https:; base-uri 'none'; frame-ancestors 'none'" },
        { key: 'Referrer-Policy', value: 'no-referrer' },
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'X-Frame-Options', value: 'DENY' },
      ],
    },
    {
      // Marker header consumed by the custom-domain DNS reverse-resolve check
      // (see SPEC 2026-04-08-portal-custom-domain-routing). Lets the verifier
      // tell "request reached our origin" from "request was answered by an
      // unrelated host that proxied it through Cloudflare/Fastly".
      source: '/_next/health',
      headers: [{ key: originHeaderName, value: '1' }],
    },
  ]
}

// OM_BASE_PATH serves the whole app under a path prefix (for example `/app`).
// Empty (the default) keeps the app at the origin root.
const omBasePath = normalizeBasePath(process.env.OM_BASE_PATH)

const nextConfig: NextConfig & { agentRules?: boolean } = {
  ...(omBasePath ? { basePath: omBasePath } : {}),
  distDir: '.mercato/next',
  // Disable the built-in Next.js image optimizer (`/_next/image`) so public
  // uploads served from local API routes cannot reach Next.js image decoders.
  images: { unoptimized: true },
  // `yarn ci` (scripts/ci.mjs) runs `tsc` in its typecheck step and sets this
  // flag for its build step only: Next's in-build type check would re-run it
  // while the compiled graph is still in memory, which OOMs a 7 GB CI runner.
  // A plain `yarn build` still type-checks.
  typescript: { ignoreBuildErrors: isCiGateBuild },
  // Mirror apps/mercato: scaffolded apps ship their own AGENTS.md/CLAUDE.md
  // from the template, so let Next 16.3+ leave them alone rather than
  // appending its managed agent-rules block on every `next dev`.
  agentRules: false,
  experimental: {
    serverMinification: false,
    turbopackMinify: false,
    // Mirror apps/mercato: treat these barrel-heavy packages as having
    // modularized exports so only the named exports actually used are
    // evaluated. Keeps scaffolded apps on the same client-bundle baseline.
    //   - lucide-react: icons used across the default backend components.
    //   - recharts: pairs with the next/dynamic chart split in @open-mercato/ui.
    //   - date-fns: already deep-imported; listed here as defense-in-depth.
    optimizePackageImports: ['lucide-react', 'recharts', 'date-fns'],
    // The `yarn ci` build starts cold and its cache is thrown away, but writing
    // Turbopack's build cache keeps the compiler's memory alive through static
    // generation, which OOM-kills a 7 GB CI runner.
    ...(isCiGateBuild ? { turbopackFileSystemCacheForBuild: false } : {}),
    ...(isDevelopment
      ? {
          preloadEntriesOnStart: false,
        }
      : {}),
  },
  allowedDevOrigins: allowedDevOrigins.length > 0 ? allowedDevOrigins : undefined,
  turbopack: {
    resolveAlias: nodeProtocolResolveAlias,
  },
  webpack: (config, { isServer, webpack }) => {
    if (isServer) {
      config.plugins.push(
        new webpack.NormalModuleReplacementPlugin(/^node:/, (resource: { request: string }) => {
          resource.request = resource.request.replace(/^node:/, '')
        }),
      )
    }
    return config
  },
  // Transpile @open-mercato packages that have TypeScript in src/
  // Note: @open-mercato/shared is excluded as it has pre-built dist/ files
  transpilePackages: [
    '@open-mercato/core',
    '@open-mercato/ui',
    '@open-mercato/events',
    '@open-mercato/cache',
    '@open-mercato/queue',
    '@open-mercato/search',
    '@open-mercato/content',
    '@open-mercato/onboarding',
    '@open-mercato/ai-assistant',
  ],
  serverExternalPackages: [
    'esbuild',
    '@esbuild/darwin-arm64',
    '@open-mercato/cli',
    'puppeteer-core',
    'jszip',
    'yjs',
    'pdfjs-dist',
    // Telemetry: the OTEL SDK + instrumentations must run as real Node modules,
    // not be bundled — the auto-instrumentations (pg/undici) monkey-patch the
    // underlying drivers at runtime. The full list is owned by
    // @open-mercato/telemetry so it can never drift into a partial (silently
    // "emits nothing") copy.
    ...telemetryServerExternalPackages,
    ...openMercatoServerExternalPackages,
  ],
  // Mirror server-only env vars that client components must observe. Keep this
  // list minimal — anything added here is inlined into the client bundle.
  env: {
    OM_SEARCH_MIN_LEN: process.env.OM_SEARCH_MIN_LEN,
    OM_DEV_SERVER_LOOPBACK_FRAMING: '',
    NEXT_PUBLIC_OM_BASE_PATH: omBasePath,
  },
  async headers() {
    return buildSecurityHeaders({ allowLoopbackFraming: false, extraFrameAncestorOrigins: resolveGuidedTourFrameAncestors(process.env) })
  },
}

// The Next.js phase, not NODE_ENV, decides the frame policy: `mercato server dev`
// runs `next dev` with NODE_ENV=production, and `next build` writes these headers
// into the routes manifest that `next start` serves. Only the development server
// lets local tools on another loopback port (for example the Cezar cockpit's
// Preview panel) frame the app. The phase-inlined OM_DEV_SERVER_LOOPBACK_FRAMING
// flag hands the same decision to src/proxy.ts, which re-emits the page CSP with
// a per-request nonce.
export default function resolveNextConfig(phase: string): typeof nextConfig {
  if (phase !== PHASE_DEVELOPMENT_SERVER) return nextConfig
  return {
    ...nextConfig,
    env: { ...nextConfig.env, OM_DEV_SERVER_LOOPBACK_FRAMING: '1' },
    headers: async () => buildSecurityHeaders({ allowLoopbackFraming: true, extraFrameAncestorOrigins: resolveGuidedTourFrameAncestors(process.env) }),
  }
}
