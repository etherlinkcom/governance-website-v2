import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TezosToolkit } from '@tezos-x/octez.js';
import { RpcClient } from '@tezos-x/octez.js-rpc';
import { GovernanceContractIndexer } from './GovernanceContractIndexer';
import { HistoricalRpcClient } from './utils/HistoricalRpcClient';

// The backfill must only fetch applied transactions, or failed ones get saved as real proposals/votes.
test('backfill only fetches applied transactions', async () => {
  const indexer: any = new GovernanceContractIndexer();
  indexer.database = { getLastProcessedPeriod: async () => null };
  let txParams: Record<string, string> | undefined;
  indexer.fetchJson = async (url: string, params: Record<string, string>) => {
    if (url.endsWith('/storage/history')) return [{ level: 1, value: { config: { started_at_level: '1', period_length: '10' } } }];
    if (url.endsWith('/operations/transactions')) { txParams = params; throw new Error('stop'); }
  };

  await assert.rejects(indexer.indexContract({ type: 'fast', address: 'KT1Gov', active: true }), /stop/);

  assert.equal(txParams?.status, 'applied');
});

// winner_candidate is set even when a proposal misses quorum; that must not become a promotion (period 963, Dec 2026).
test('a proposal only becomes a promotion when it meets the quorum', async () => {
  const promotionHash = (max_upvotes_voting_power: string) => {
    const indexer: any = new GovernanceContractIndexer();
    indexer.fetchJson = async () => ({
      config: { scale: '100', proposal_quorum: '5' },
      voting_context: {
        period_index: '962',
        period: { proposal: { winner_candidate: '0031', max_upvotes_voting_power, total_voting_power: '654936231230800' } },
      },
    });
    return indexer.getPromotionHashAtPromotionLevel('KT1Gov', 16267488, 963);
  };

  assert.equal(await promotionHash('2297020900075'), undefined); // 0.35%, the real case
  assert.equal(await promotionHash('32746811561539'), undefined); // 1 below 5%
  assert.equal(await promotionHash('32746811561540'), '0031'); // exactly 5%
});

// Nodes reject a wallet as view caller since Octez v26, which dropped every delegated vote.
test('a vote also counts for the bakers the sender votes for', async (t) => {
  const callers: string[] = [];
  const view = { executeView: async ({ viewCaller }: any) => { callers.push(viewCaller); return ['tz1Baker']; } };
  t.mock.getter(TezosToolkit.prototype, 'contract', () => ({ at: async () => ({ contractViews: { list_voters: () => view } }) }) as any);
  const indexer: any = new GovernanceContractIndexer();
  indexer.fetchJson = async (url: string) => url.endsWith('tz1Baker') ? { delegate: { address: 'tz1Baker' }, votingPower: 7 } : undefined;

  const voters = await indexer.getVotersForAddress('tz1Sender', 5, 1, 'KT1Delegation');
  assert.deepEqual(voters.map((v: any) => [v.address, v.votingPower]), [['tz1Baker', 7]]);
  assert.deepEqual(callers, ['KT1Delegation']);
});

// The latest block has today's delegations, not the ones at the time of the vote.
test('delegates are looked up at the block of the vote', async (t) => {
  const run = t.mock.method(RpcClient.prototype, 'runScriptView', async () => ({ data: [] }) as any);
  await new HistoricalRpcClient('http://node', 123).runScriptView({} as any);
  assert.deepEqual(run.mock.calls[0].arguments[1], { block: '123' });
});

test('a failed delegate lookup throws instead of saving only part of the votes', async () => {
  const indexer: any = new GovernanceContractIndexer();
  indexer.rpc_url = 'http://127.0.0.1:1'; // nothing listens here
  let retries = 0;
  indexer.sleep = async () => { retries++; };
  indexer.getVotingPowerForAddress = async (address: string) => ({ address, votingPower: 1 });

  await assert.rejects(indexer.getVotersForAddress('tz1', 5, 1, 'KT1Ut6kfrTV9tK967tDYgQPMvy9t578iN7iH'));
  assert.equal(retries, 3);
  // Old contracts have no delegation contract, so there is nothing to look up.
  assert.deepEqual(await indexer.getVotersForAddress('tz1', 5, 1, undefined), [{ address: 'tz1', votingPower: 1, alias: undefined }]);
});

// The rebuild looked up the winner one period too late and crashed when a new proposal was already there.
test('backfill handles a failed proposal followed by a new proposal', async () => {
  const indexer: any = new GovernanceContractIndexer();
  // Period 0 (levels 0-9): proposal "aa" misses quorum. Period 1 (levels 10-19): proposal "bb" meets it.
  indexer.getContractStorageAtLevel = async (_address: string, level: number) => ({
    config: { scale: '100', proposal_quorum: '5' },
    voting_context: level < 10
      ? { period_index: '0', period: { proposal: { winner_candidate: 'aa', max_upvotes_voting_power: '1', total_voting_power: '100' } } }
      : { period_index: '1', period: { proposal: { winner_candidate: 'bb', max_upvotes_voting_power: '50', total_voting_power: '100' } } },
  });
  indexer.fetchJson = async (_url: string, params: { level: string }) => indexer.getContractStorageAtLevel('', Number(params.level));
  indexer.getGlobalVotingPeriodIndex = async () => 1;
  indexer.getVotersForAddress = async () => [{ address: 'tz1', votingPower: 1 }];
  const periods: any = { 0: { level_end: 9 }, 1: { level_end: 19 }, 2: { level_end: 29 } };
  const proposal = (level: number, value: string) => ({ level, sender: { address: 'tz1' }, parameter: { entrypoint: 'new_proposal', value } });

  const { promotions } = await indexer.createProposalsPromotionsVotesAndUpvotes(
    { contract_address: 'KT1Gov', active: false }, periods, [proposal(5, 'aa'), proposal(15, 'bb')]
  );

  assert.deepEqual(promotions.map((p: any) => [p.contract_period_index, p.proposal_hash]), [[2, 'bb']]);
  assert.equal(periods[1].promotion_hash, undefined);
});
