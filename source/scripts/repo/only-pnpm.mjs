// Runs as `preinstall`: stop npm/yarn installs so the repo keeps a single lockfile (pnpm-lock.yaml).
/* global process, console */
const agent = process.env.npm_config_user_agent ?? '';
if (!agent.startsWith('pnpm/')) {
  console.error('\nThis repo uses pnpm. Run: corepack enable && pnpm install\n');
  process.exit(1);
}
