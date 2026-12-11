#!/usr/bin/env node
import { Command } from 'commander';
import {
  CliError,
  collectImageSource,
  collectKeywordSource,
  collectOffersSource,
  collectSimilarSource,
  doctor1688,
  get1688ProfileStatus,
  getLast1688DebugEvent,
  list1688DebugEvents,
  list1688Profiles,
  login1688,
  logout1688,
  setOutputFlags,
  show1688DebugEvent,
  whoami1688,
} from '@standalone-1688/adapters-1688';

const program = new Command();
program
  .name('1688-claw')
  .description('Standalone 1688 collection CLI')
  .version('0.1.0')
  .option('--json', 'Output JSON')
  .option('--json-v2', 'Output the agent JSON envelope')
  .option('--pretty', 'Pretty-print JSON')
  .option('--get <path>', 'Output one dot-path from JSON data')
  .option('--pick <paths>', 'Output selected comma-separated JSON paths')
  .hook('preAction', (command) => {
    const opts = command.optsWithGlobals();
    setOutputFlags({ ...opts, cmd: command.name() });
  });

program.command('login')
  .description('Log in to 1688 by scanning a QR code')
  .option('--force', 'Re-login even if a session already exists')
  .option('--timeout <seconds>', 'Seconds to wait for QR scan', '300')
  .option('--profile <name>', 'Profile name')
  .option('--headed', 'Open a real browser window instead of terminal QR')
  .action((opts) => runSilentResult(login1688(opts)));

program.command('logout')
  .description('Log out and clear the local 1688 session')
  .option('-y, --yes', 'Skip the confirmation prompt')
  .option('--profile <name>', 'Profile name')
  .action((opts) => runSilentResult(logout1688(opts)));

program.command('whoami')
  .description('Show the current logged-in 1688 account')
  .option('--verify', 'Verify the session online')
  .option('--profile <name>', 'Profile name')
  .action((opts) => runResult(whoami1688(opts)));

program.command('doctor')
  .description('Check Node.js, profile, Chromium, lock, session, and artifacts')
  .option('--no-launch', 'Skip the Chromium launch test')
  .option('--live', 'Run event log, artifact, and risk-event probes')
  .option('--profile <name>', 'Profile name')
  .action((opts) => runSilentResult(doctor1688(opts)));

const profile = program.command('profile').description('Inspect local 1688 profiles');
profile.command('list').description('List local profiles').action(() => list1688Profiles());
profile.command('status').description('Show profile status').argument('[name]', 'Profile name', 'default').action((name) => get1688ProfileStatus(name));

const debug = program.command('debug').description('Inspect recent command events and artifacts');
debug.command('list').description('List recent command events').option('--limit <n>', 'Max requests to show', '20').option('--failed', 'Only show failed requests').action((opts) => list1688DebugEvents(opts));
debug.command('last').description('Show the most recent command event').option('--failed', 'Show the most recent failed request').action((opts) => getLast1688DebugEvent(opts));
debug.command('show').description('Show events and artifact location for a request').argument('<requestId>', 'Request ID').action((requestId) => show1688DebugEvent({ requestId }));

const source = program.command('source').description('Search and deep-collect 1688 offers');
source.command('keyword').description('Search by keyword, then deep collect each offer').argument('<keyword>', 'Keyword to search').option('--max <n>', 'Maximum qualified products', '20').option('--sort <sort>', 'relevance | price-asc | price-desc', 'relevance').option('--price-min <n>', 'Minimum unit price').option('--price-max <n>', 'Maximum unit price').option('--sku-max <n>', 'Only retain products with at most n SKUs').option('--profile <name>', 'Primary profile name').option('--fallback-profile <name>', 'Second logged-in profile after 3 failures').option('--headed', 'Open browser for manual verification').action((keyword, opts) => runCollection(() => collectKeywordSource({ keyword, max: numberOption(opts.max), sort: opts.sort, filters: { priceMin: optionalNumber(opts.priceMin), priceMax: optionalNumber(opts.priceMax) }, skuMax: integerOption(opts.skuMax), profile: opts.profile, fallbackProfile: opts.fallbackProfile, headed: opts.headed })));
source.command('image').description('Search by image, then deep collect each offer').argument('<imagePath>', 'Local image path').option('--max <n>', 'Maximum candidates', '20').option('--profile <name>', 'Primary profile name').option('--fallback-profile <name>', 'Second logged-in profile after 3 failures').option('--headed', 'Open browser for manual verification').action((imagePath, opts) => runCollection(() => collectImageSource({ imagePath, max: numberOption(opts.max), profile: opts.profile, fallbackProfile: opts.fallbackProfile, headed: opts.headed })));
source.command('offers').description('Deep collect one or more 1688 offer IDs').argument('<offerIds...>', 'One or more offer IDs').option('--profile <name>', 'Primary profile name').option('--fallback-profile <name>', 'Second logged-in profile after 3 failures').option('--headed', 'Open browser for manual verification').action((offerIds, opts) => runCollection(() => collectOffersSource({ offerIds, profile: opts.profile, fallbackProfile: opts.fallbackProfile, headed: opts.headed })));
source.command('similar').description('Use official similar entry, then deep collect each offer').argument('<offerId>', 'Seed offer ID').option('--max <n>', 'Maximum candidates', '20').option('--profile <name>', 'Primary profile name').option('--fallback-profile <name>', 'Second logged-in profile after 3 failures').option('--headed', 'Open browser for manual verification').action((offerId, opts) => runCollection(() => collectSimilarSource({ offerId, max: numberOption(opts.max), profile: opts.profile, fallbackProfile: opts.fallbackProfile, headed: opts.headed })));

void program.parseAsync().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`error: ${message}\n`);
  process.exitCode = error instanceof CliError ? error.exitCode : 1;
});

async function runResult(result: Promise<{ ok: boolean; data?: unknown; errors: Array<{ code: string; message: string }> }>): Promise<void> {
  const value = await result;
  if (value.ok) {
    process.stdout.write(JSON.stringify(value.data ?? { ok: true }, null, 2) + '\n');
    return;
  }
  for (const error of value.errors) process.stderr.write(`error: ${error.code}: ${error.message}\n`);
  process.exitCode = 1;
}

async function runSilentResult(result: Promise<{ ok: boolean; errors: Array<{ code: string; message: string }> }>): Promise<void> {
  const value = await result;
  if (value.ok) return;
  for (const error of value.errors) process.stderr.write(`error: ${error.code}: ${error.message}\n`);
  process.exitCode = 1;
}

async function runCollection(fn: () => Promise<unknown>): Promise<void> {
  try {
    process.stdout.write(JSON.stringify(await fn(), null, 2) + '\n');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`error: ${message}\n`);
    process.exitCode = error instanceof CliError ? error.exitCode : 1;
  }
}

function numberOption(value: string | undefined): number | undefined {
  return value === undefined ? undefined : Number(value);
}
function optionalNumber(value: string | undefined): number | null { return value === undefined ? null : Number(value); }
function integerOption(value: string | undefined): number | undefined { return value === undefined ? undefined : Number.parseInt(value, 10); }
