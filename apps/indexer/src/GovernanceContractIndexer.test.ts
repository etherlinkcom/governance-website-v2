import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GovernanceContractIndexer } from './GovernanceContractIndexer';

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
