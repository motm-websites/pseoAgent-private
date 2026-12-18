import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Load server/.env explicitly (by absolute path) so it works regardless of
// the process's current working directory, not just when run via
// `npm run dev --prefix server`.
dotenv.config({ path: path.join(path.dirname(fileURLToPath(import.meta.url)), '.env') });

const REQUIRED_ENV_VARS = [
  'ANTHROPIC_API_KEY',
  'MCP_BRIDGE_URL',
  'MCP_BRIDGE_TOKEN',
  'SUPABASE_URL',
  'SUPABASE_KEY',
  'GITHUB_TOKEN',
  'GITHUB_ORG',
  'SERPAPI_API_KEY',
];

const missing = REQUIRED_ENV_VARS.filter((key) => !process.env[key]);
if (missing.length) {
  console.error(
    `Missing required environment variable(s): ${missing.join(', ')}\n` +
      'Copy .env.example to server/.env and fill them in.'
  );
  process.exit(1);
}

// DEPLOY_SERVICE_URL/DEPLOY_SERVICE_TOKEN are only required when the active
// deploy provider actually needs them — today that's just 'vps_service'
// (the default). See CLAUDE.md §4.
if ((process.env.DEPLOY_PROVIDER || 'vps_service') === 'vps_service') {
  const missingDeploy = ['DEPLOY_SERVICE_URL', 'DEPLOY_SERVICE_TOKEN'].filter((key) => !process.env[key]);
  if (missingDeploy.length) {
    console.error(
      `Missing required environment variable(s) for DEPLOY_PROVIDER=vps_service: ${missingDeploy.join(', ')}\n` +
        'Copy .env.example to server/.env and fill them in.'
    );
    process.exit(1);
  }
}

// OPENAI_API_KEY is only required when AI_PROVIDER is actually set to
// 'openai' — same conditional pattern as DEPLOY_SERVICE_URL/TOKEN above.
// AI_PROVIDER itself is optional and defaults to 'openai' (server/lib/aiProvider.js);
// a server without OPENAI_API_KEY still boots, and OpenAI calls fail with a clear error.
if (process.env.AI_PROVIDER === 'openai' && !process.env.OPENAI_API_KEY) {
  console.error(
    'Missing required environment variable(s) for AI_PROVIDER=openai: OPENAI_API_KEY\n' +
      'Copy .env.example to server/.env and fill them in.'
  );
  process.exit(1);
}
