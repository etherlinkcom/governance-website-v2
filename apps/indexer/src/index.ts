import dotenv from 'dotenv';
dotenv.config();

import { setTimeout as delay } from 'node:timers/promises';
import { TzktListener } from "./TzktListener";
import { all_contracts } from "./contracts";
import { GovernanceContractIndexer } from "./GovernanceContractIndexer";
import { logger } from "./utils/logger";
import { sharedDatabase } from "./db/Database";

// Runs always on (Cloud Run worker pool): no web server, nothing outside calls in.
const RESCAN_EVERY_MS = 10 * 60 * 1000; // InfraMonitor's 120-block check assumes at most 10 min
const RETRY_EVERY_MS = 30 * 1000;
const WATCHDOG_EVERY_MS = 60 * 1000;
const SILENT_LISTENER_MS = 10 * 60 * 1000; // blocks come every few seconds
const SHUTDOWN_GRACE_MS = 8 * 1000; // Cloud Run kills the instance 10 s after SIGTERM

const active_contracts = all_contracts.filter(c => c.active);
const shutdown = new AbortController();
let listener: TzktListener | null = null;
let listener_starting = false;
let watchdog: NodeJS.Timeout | undefined;

// Ends early, without throwing, on shutdown.
const sleep = (ms: number): Promise<void> => delay(ms, undefined, { signal: shutdown.signal }).catch(() => {});

async function untilItWorks(what: string, fn: () => Promise<void>): Promise<void> {
  while (!shutdown.signal.aborted) {
    try {
      await fn();
      return;
    } catch (error) {
      logger.error(`[Indexer] ${what} failed, retrying in ${RETRY_EVERY_MS / 1000} s`, error);
      await sleep(RETRY_EVERY_MS);
    }
  }
}

// Starts the listener, replacing the current one if any. One start at a time.
export async function startListener(reason: string): Promise<void> {
  if (listener_starting || shutdown.signal.aborted) return;
  listener_starting = true;
  try {
    if (listener) {
      logger.error(`[Indexer] Restarting listener: ${reason}`);
      const old: TzktListener = listener;
      listener = null;
      await old.stop().catch(error => logger.warn(`[Indexer] Old listener did not stop cleanly: ${error}`));
    }
    await untilItWorks('Starting listener', async () => {
      const next = new TzktListener(active_contracts, error => { startListener(`connection closed (${error ?? 'no error'})`); });
      try {
        await next.start();
      } catch (error) {
        await next.stop().catch(() => {}); // don't leave a half-started connection open
        throw error;
      }
      listener = next;
    });
  } finally {
    listener_starting = false;
  }
}

// Restarts a listener that is up but has stopped receiving blocks.
export function checkListener(now: number = Date.now()): void {
  if (!listener || listener_starting) return;
  const last: Date | null = listener.lastHeadAt ?? listener.startedAt;
  if (last && now - last.getTime() > SILENT_LISTENER_MS) {
    startListener(`no block for over 10 min (last: ${listener.lastHeadAt?.toISOString() ?? 'never'})`);
  }
}

// INDEX_FROM_START=active|all: the first re-scan after start-up rebuilds those contracts from their start.
type RebuildScope = 'active' | 'all';
// Read on the first re-scan only (one attempt per process start), so tests can set it.
let rebuild_checked = false;
export const resetRebuildForTests = (): void => { rebuild_checked = false; };

function rebuildScope(value: string | undefined): RebuildScope | null {
  if (!value) return null;
  if (value === 'active' || value === 'all') return value;
  logger.error(`[Indexer] INDEX_FROM_START=${value} is not valid (use active or all); running a normal re-scan`);
  return null;
}

// Re-reads the active contracts from TzKT to fill in anything the listener missed. Writes are upserts.
// A rebuild re-reads the active (or all, old ones too) contracts from their start. One attempt per process start.
export async function rescan(): Promise<void> {
  const rebuild: RebuildScope | null = rebuild_checked ? null : rebuildScope(process.env.INDEX_FROM_START);
  rebuild_checked = true;
  if (rebuild) {
    logger.warn(`[Indexer] Rebuild (${rebuild}) started: re-indexing ${rebuild === 'all' ? 'every contract' : 'the active contracts'} from the start. Unset INDEX_FROM_START after this deploy, or every restart rebuilds again.`);
  } else {
    logger.info('[Indexer] Re-scan of active contracts started');
  }
  try {
    const indexer = new GovernanceContractIndexer();
    await indexer.initialize();
    const switched_off: number = await sharedDatabase.deactivateContracts(all_contracts.filter(c => !c.active).map(c => c.address));
    if (switched_off) logger.info(`[Indexer] Marked ${switched_off} old contracts inactive`);
    await indexer.indexContracts(rebuild === 'all' ? all_contracts : active_contracts, rebuild !== null);
  } catch (error) {
    if (rebuild) logger.error(`[Indexer] Rebuild (${rebuild}) failed. Restart the indexer to try again.`);
    throw error;
  }
  logger.info(rebuild ? `[Indexer] Rebuild (${rebuild}) finished` : '[Indexer] Re-scan finished');
}

// Every 10 min, start to start. The next one starts only after the last one finishes.
async function rescanLoop(): Promise<void> {
  while (!shutdown.signal.aborted) {
    const started: number = Date.now();
    try {
      await rescan();
    } catch (error) {
      logger.error('[Indexer] Re-scan failed', error);
    }
    await sleep(Math.max(0, RESCAN_EVERY_MS - (Date.now() - started)));
  }
}

async function stop(signal: string): Promise<void> {
  if (shutdown.signal.aborted) return;
  logger.info(`[Indexer] ${signal} received, shutting down`);
  shutdown.abort();
  clearInterval(watchdog);
  setTimeout(() => process.exit(0), SHUTDOWN_GRACE_MS).unref();
  await listener?.stop().catch(error => logger.warn(`[Indexer] Listener did not stop cleanly: ${error}`));
  await sharedDatabase.close().catch(error => logger.warn(`[Indexer] Database did not close cleanly: ${error}`));
  process.exit(0);
}

async function main(): Promise<void> {
  logger.info(`[Indexer] Starting. Network: ${process.env.NETWORK}, database: ${process.env.DB_NAME}`);
  // Log crashes as JSON with a severity so the error alert fires, then exit so the platform restarts us.
  const crash = (error: unknown) => {
    logger.error('[Indexer] Crashed', error);
    process.exit(1);
  };
  process.on('unhandledRejection', crash);
  process.on('uncaughtException', crash);
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));

  await untilItWorks('Connecting to the database', () => sharedDatabase.initialize());
  if (shutdown.signal.aborted) return;

  // Side by side: a TzKT websocket outage must not stop the re-scans.
  startListener('boot');
  watchdog = setInterval(checkListener, WATCHDOG_EVERY_MS);
  rescanLoop();
}

if (require.main === module) main();
