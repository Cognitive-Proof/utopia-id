import type { NextConfig } from 'next'

// The pages are plain React; the OpenID provider, MongoDB and the wallet run in server.ts, outside Next's bundles
const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
}

export default nextConfig
