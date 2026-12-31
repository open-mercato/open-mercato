import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  devIndicators: false,
  agentRules: false,
  // Disable the built-in Next.js image optimizer (`/_next/image`) so public
  // uploads cannot reach Next.js image decoders.
  images: { unoptimized: true },
}

export default nextConfig
