import type { NextConfig } from 'next';

const config: NextConfig = {
  // Hosting runs the self-contained server next to the API.
  output: 'standalone',
  poweredByHeader: false,
  experimental: {
    // Next.js would otherwise query for upgrade advisories during builds and write agent
    // instruction files into the project.
    agentUpgrade: false,
  },
};

export default config;
