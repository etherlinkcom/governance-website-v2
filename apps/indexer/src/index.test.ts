import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { TzktListener } from './TzktListener';
import { GovernanceContractIndexer } from './GovernanceContractIndexer';
import { all_contracts } from './contracts';
import { sharedDatabase } from './db/Database';
import { Contract } from './types';
import { checkListener, rescan, resetRebuildForTests, startListener } from './index';

// In a worker pool nothing calls /start-listener any more, so the indexer must restart a dead listener itself.
test('a closed or silent listener is replaced by a new one', async () => {
  const started: any[] = [];
  const stopped: any[] = [];
  mock.method(TzktListener.prototype, 'start', async function (this: any) { this.startedAt = new Date(); started.push(this); });
  mock.method(TzktListener.prototype, 'stop', async function (this: any) { stopped.push(this); });
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  await startListener('boot');
  assert.equal(started.length, 1);

  started[0].onClosed(new Error('reconnect gave up'));
  await settle();
  assert.equal(started.length, 2);
  assert.deepEqual(stopped, [started[0]]);

  checkListener(); // a block just arrived: nothing to do
  started[1].lastHeadAt = new Date();
  checkListener(Date.now() + 9 * 60_000);
  await settle();
  assert.equal(started.length, 2);

  checkListener(Date.now() + 11 * 60_000); // no block for over 10 min
  await settle();
  assert.equal(started.length, 3);
  assert.deepEqual(stopped, [started[0], started[1]]);
  mock.restoreAll();
});

// With the web server gone, INDEX_FROM_START is the only way to rebuild governance data from the start.
const active_addresses: string[] = all_contracts.filter(c => c.active).map(c => c.address);
for (const [setting, first_run] of [
  ['all', { addresses: all_contracts.map(c => c.address), from_start: true }],
  ['active', { addresses: active_addresses, from_start: true }],
  ['true', { addresses: active_addresses, from_start: false }], // not valid: normal re-scan
] as const) {
  test(`INDEX_FROM_START=${setting} on the first re-scan only`, async () => {
    process.env.INDEX_FROM_START = setting;
    resetRebuildForTests();
    const runs: { addresses: string[]; from_start: boolean | undefined }[] = [];
    mock.method(GovernanceContractIndexer.prototype, 'initialize', async () => {});
    mock.method(GovernanceContractIndexer.prototype, 'indexContracts', async (contracts: Contract[], from_start?: boolean) => {
      runs.push({ addresses: contracts.map(c => c.address), from_start });
      return [];
    });
    mock.method(sharedDatabase, 'deactivateContracts', async () => 0);

    try {
      await rescan();
      await rescan();
      assert.deepEqual(runs, [first_run, { addresses: active_addresses, from_start: false }]);
    } finally {
      mock.restoreAll();
      delete process.env.INDEX_FROM_START;
    }
  });
}

// A DB query that never answered used to hang the re-scan, and so every later re-scan, for good.
test('a DB query that never answers fails the re-scan, and the next re-scan works', { timeout: 5_000 }, async () => {
  let queries = 0;
  const execute = async () => (++queries === 1 ? new Promise(() => {}) : [[]]); // the first query never answers
  const connections: { released: boolean; destroyed: boolean }[] = [];
  const pool = {
    execute,
    getConnection: async () => {
      const connection = { released: false, destroyed: false, execute, release() { this.released = true; }, destroy() { this.destroyed = true; } };
      connections.push(connection);
      return connection;
    },
  };
  const database: any = sharedDatabase;
  const timeout_before: number = database.query_timeout_ms;
  database.query_timeout_ms = 50;
  mock.method(sharedDatabase, 'getPool', async () => pool);
  mock.method(sharedDatabase, 'deactivateContracts', async () => 0);
  mock.method(GovernanceContractIndexer.prototype, 'initialize', async () => {});
  // Like the real one: each contract starts by reading its last saved period.
  mock.method(GovernanceContractIndexer.prototype, 'indexContracts', async function (this: GovernanceContractIndexer, contracts: Contract[]) {
    return Promise.all(contracts.map(async (c) => { await this.database.getLastProcessedPeriod(c.address); }));
  });

  try {
    await assert.rejects(rescan(), (error: any) => error.code === 'QUERY_TIMEOUT');
    assert.equal(connections[0].destroyed, true, 'the stuck connection must leave the pool, or later queries queue behind it');
    assert.equal(connections[0].released, false);
    await rescan();
  } finally {
    mock.restoreAll();
    database.query_timeout_ms = timeout_before;
  }
});
