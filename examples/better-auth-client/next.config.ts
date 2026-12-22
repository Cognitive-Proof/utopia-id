import type { NextConfig } from 'next'

// Its own folder is the root: the repo around it has a lock file too
const nextConfig: NextConfig = { turbopack: { root: import.meta.dirname } }

export default nextConfig
