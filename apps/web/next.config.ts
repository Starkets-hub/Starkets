import type { NextConfig } from 'next';
import { parseWebConfig, type WebConfig } from './lib/config.ts';
import { securityHeaders } from './lib/security-headers.ts';

function loadConfig(): WebConfig {
  try {
    return parseWebConfig(process.env);
  } catch (error) {
    // One sentence that names the variable, without a stack trace, and exit 2 as the API and
    // the indexer do on a bad setting.
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
}

const web = loadConfig();

const config: NextConfig = {
  // Hosting runs the self-contained server next to the API.
  output: 'standalone',
  poweredByHeader: false,
  // next dev would otherwise write its own instruction file into the project.
  agentRules: false,
  images: {
    // Creator images come only through the configured IPFS gateway, and SVG is refused (the
    // default of dangerouslyAllowSVG).
    remotePatterns: [
      {
        protocol: 'https',
        hostname: web.ipfsGateway.hostname,
        port: web.ipfsGateway.port,
        pathname: `${web.ipfsGateway.pathname}**`,
        search: '',
      },
    ],
  },
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders() }];
  },
  experimental: {
    // Next.js would otherwise query for upgrade advisories and nudge about them.
    agentUpgrade: false,
  },
};

export default config;
