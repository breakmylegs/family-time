// The whole check. Stops at the first failure. Typecheck runs last, so it sees the final tree.
// The image's test stage runs this too (`--in-image`), with no network, before any deploy.
//
//   corepack pnpm gate                   on the laptop
//   corepack pnpm gate:full              on the laptop, plus the update.sh scenarios (slow here)
//   node scripts/gate.mjs --in-image     inside the test stage (run by update.sh)
import { spawnSync } from 'node:child_process';
import { availableParallelism } from 'node:os';

const inImage = process.argv.includes('--in-image');
// Each package's vitest already runs up to 3 workers. Two packages at once on a small machine starve the
// CPU-heavy property tests into timeouts, so below 8 CPUs the packages are tested one after another (ADR 0025).
const testConcurrency = process.env.GATE_TEST_CONCURRENCY ?? (availableParallelism() >= 8 ? '2' : '1');
// Turbo's default is 10 tasks at once. On a two-core server that is a dozen tsc processes side by
// side for no gain in speed, and it was most of a deploy's memory peak (ADR 0032). Below 8 CPUs,
// one task per CPU.
const buildConcurrency = process.env.GATE_BUILD_CONCURRENCY ?? (availableParallelism() >= 8 ? '10' : String(Math.max(1, availableParallelism())));
const withDeploy = inImage || process.argv.includes('--with-deploy');

const steps = [
  ['lint', ['exec', 'eslint', '.', '--max-warnings=0']],
  ['dashes', ['run', 'check:dashes']],
  ['secrets', ['run', 'check:secrets']],
  ['test', ['exec', 'turbo', 'run', 'test', `--concurrency=${testConcurrency}`, '--output-logs=errors-only']],
  ['build', ['exec', 'turbo', 'run', 'build', `--concurrency=${buildConcurrency}`, '--output-logs=errors-only']],
  // Browsers drive the real api on PGlite. The image has no browsers, so this runs here only.
  ...(inImage ? [] : [['e2e', ['exec', 'playwright', 'test']]]),
  // update.sh's scenario tests start a few hundred processes. That takes seconds on Linux and about
  // an hour on the Windows laptop, where every process start costs seconds. So they always run in
  // the image, which means update.sh tests the new version of itself before using it, and on the
  // laptop only with --with-deploy (pnpm gate:full) after a change to the deploy scripts.
  ...(withDeploy ? [['deploy-scripts', ['run', 'test:deploy']], ['ops-scripts', ['run', 'test:ops']]] : []),
  ['typecheck', ['exec', 'turbo', 'run', 'typecheck', `--concurrency=${buildConcurrency}`, '--output-logs=errors-only']],
];

const pnpm = process.env.npm_execpath?.includes('pnpm') ? process.env.npm_execpath : null;
const total = Date.now();
for (const [name, args] of steps) {
  const started = Date.now();
  process.stdout.write(`\n== gate: ${name}\n`);
  const r = pnpm
    ? spawnSync(process.execPath, [pnpm, ...args], { stdio: 'inherit' })
    : spawnSync('pnpm', args, { stdio: 'inherit', shell: process.platform === 'win32' });
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  if (r.status !== 0) {
    console.error(`\n== gate FAILED at ${name} (exit ${r.status ?? r.signal}) after ${secs}s`);
    process.exit(r.status || 1);
  }
  console.log(`== gate: ${name} ok in ${secs}s`);
}
console.log(`\n== gate passed in ${((Date.now() - total) / 1000).toFixed(0)}s`);
