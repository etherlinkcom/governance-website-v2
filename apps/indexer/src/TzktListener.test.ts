import { mock, test } from 'node:test';
import { HubConnectionBuilder } from '@microsoft/signalr';
import assert from 'node:assert/strict';
import { TzktListener } from './TzktListener';

// Failed transactions used to be saved, which put fake proposals/upvotes on the site.
test('listener only handles applied governance transactions', () => {
  const listener: any = new TzktListener([{ type: 'fast', address: 'KT1Gov', active: true }]);
  const handled: string[] = [];
  listener.handleContractFunction = (event: any) => handled.push(event.hash);

  const event = (hash: string, status: string) => ({
    hash, status, type: 'transaction', id: 1,
    target: { address: 'KT1Gov' },
    parameter: { entrypoint: 'new_proposal' },
  });
  listener.processOperation(event('ooApplied', 'applied'));
  listener.processOperation(event('ooFailed', 'failed'));
  listener.processOperation(event('ooBacktracked', 'backtracked'));

  assert.deepEqual(handled, ['ooApplied']);
});

test('an error while handling a vote does not stop the listener', async () => {
  const listener: any = new TzktListener([{ type: 'fast', address: 'KT1Gov', active: true }]);
  listener.handleVote = async () => { throw new Error('node busy'); };
  await listener.handleContractFunction({ hash: 'oo', id: 1, target: { address: 'KT1Gov' } }, 'vote');
});

// BIN-1421: the period was only saved on its 3rd block, so when that block never arrived the new period was missed.
test('a new period is saved on the first block at or after its 3rd, once', async () => {
  const listener: any = new TzktListener([{ type: 'fast', address: 'KT1Gov', active: true }]);
  listener.contract_configs = { KT1Gov: { started_at_level: 100, period_length: 10 } };
  const rows = new Map<number, any>();
  let saves = 0;
  listener.database = {
    getPeriod: async (_address: string, index: number) => rows.get(index) ?? null,
    upsertPeriods: async (periods: any[]) => { saves++; for (const p of periods) rows.set(p.contract_voting_index, p); },
  };
  const indexer = listener.governance_contract_indexer;
  indexer.getDateFromLevel = async (level: number) => new Date(level * 1000);
  indexer.getTotalVotingPower = async () => 42;
  indexer.getPromotionHashAtPromotionLevel = async () => undefined;
  const block = (level: number) => ({ level, timestamp: new Date(level * 1000 + 500).toISOString() });

  await listener.handleBlock(block(112)); // 2 blocks in: too early
  assert.equal(saves, 0);
  await listener.handleBlock(block(114)); // period 0 missing: leave it to the re-scan, which resumes from the latest period
  assert.equal(saves, 0);
  rows.set(0, { contract_voting_index: 0 });

  await listener.handleBlock(block(114)); // block 113 never arrived
  assert.equal(saves, 1);
  assert.deepEqual(
    { ...rows.get(1), date_end: undefined },
    { contract_voting_index: 1, contract_address: 'KT1Gov', level_start: 110, level_end: 119, date_start: new Date(110_000), date_end: undefined,
      proposal_hashes: [], promotion_hash: undefined, total_voting_power: 42 },
  );
  await listener.handleBlock(block(115)); // already saved: must not save again (would wipe its proposal_hashes)
  assert.equal(saves, 1);
});

function fakeConnection() {
  const handlers: Record<string, (...args: any[]) => unknown> = {};
  const connection: any = {
    state: 'Connected',
    on: (name: string, fn: any) => { handlers[name] = fn; },
    onclose: (fn: any) => { handlers.close = fn; },
    onreconnected: (fn: any) => { handlers.reconnected = fn; },
    start: async () => {},
    invoke: async () => {},
    stop: async () => { connection.state = 'Disconnected'; handlers.close?.(); },
  };
  return { connection, handlers };
}

async function startWithFake(onClosed: (error?: Error) => void = () => {}) {
  const { connection, handlers } = fakeConnection();
  const build = mock.method(HubConnectionBuilder.prototype, 'build', () => connection);
  const listener: any = new TzktListener([{ type: 'fast', address: 'KT1Gov', active: true }], onClosed);
  listener.database = { initialize: async () => {} };
  listener.loadContractConfigs = async () => {};
  await listener.start();
  build.mock.restore();
  return { listener, connection, handlers };
}

// Unhandled rejections crash Node, which silently killed the listener.
test('listener errors never become unhandled rejections', async () => {
  const unhandled: unknown[] = [];
  const record = (err: unknown) => unhandled.push(err);
  process.on('unhandledRejection', record);
  try {
    const { listener, connection, handlers } = await startWithFake();
    listener.handleBlock = async () => { throw new Error('TzKT down'); };
    handlers.head({ type: 1, state: 1, data: { level: 5, timestamp: '2026-01-01T00:00:00Z' } });

    connection.invoke = async () => { throw new Error('not connected'); };
    await handlers.reconnected();
    assert.equal(connection.state, 'Disconnected', 'a failed re-subscribe closes the connection so the listener is restarted');

    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', record);
  }
});

// withAutomaticReconnect gives up after 4 tries; nothing noticed, so the listener stayed dead.
test('listener reports a closed connection, but not after stop()', async () => {
  const closed: unknown[] = [];
  const { connection } = await startWithFake((error) => closed.push(error));
  await connection.stop();
  assert.equal(closed.length, 1);

  const second = await startWithFake((error) => closed.push(error));
  await second.listener.stop();
  assert.equal(closed.length, 1);
});
