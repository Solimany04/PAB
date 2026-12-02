// Runs a Next.js command with every API call served by the in-browser mock,
// so the dashboard can be tried without the Django backend. Cross-platform
// (Windows shells can't prefix a command with VAR=value).
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const nextBin = require.resolve('next/dist/bin/next');
const child = spawn(process.execPath, [nextBin, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: { ...process.env, NEXT_PUBLIC_PAB_MOCK: 'all' },
});
child.on('exit', (code) => process.exit(code ?? 1));
