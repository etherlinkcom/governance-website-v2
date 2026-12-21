import { HubConnection, HubConnectionBuilder, HubConnectionState, LogLevel } from '@microsoft/signalr';
import { GovernanceContractIndexer } from './GovernanceContractIndexer';
import { logger } from './utils/logger';
import { Contract, TzktTransactionEvent, TzktContractStorageHistory, Voter, TzktApiHead, TzktContractStorage, PromotionContext, ContractConfig, OperationsPayload} from './types';
import { Period, Proposal, Upvote, Vote, Promotion, ContractAndConfig } from 'packages/types';
import { Database, sharedDatabase } from './db/Database';

export class TzktListener {
  private contracts: Contract[];
  private contract_configs: Record<string, ContractAndConfig> = {};
  private connection!: HubConnection;
  private governance_contract_indexer: GovernanceContractIndexer = new GovernanceContractIndexer();
  private database: Database = sharedDatabase;
  private readonly trackedFunctions: string[] = ['new_proposal', 'upvote_proposal', 'vote'];
  private readonly eventsUrl: string = process.env.TZKT_API_URL + '/ws';
  public lastHeadAt: Date | null = null;
  public startedAt: Date | null = null;
  private stopping: boolean = false;
  private handling_block: boolean = false;

  // onClosed: the connection closed for good (automatic reconnect gave up). The caller starts a new listener.
  constructor(contracts: Contract[], private readonly onClosed: (error?: Error) => void = () => {}) {
    logger.info(`[TzktListener] constructor(contracts=${contracts.map(c => c.address).join(',')})`);
    this.contracts = contracts;
  }

  public async start(): Promise<void> {
    logger.info('[TzktListener] start()');

    await this.database.initialize();
    await this.loadContractConfigs();

    this.connection = new HubConnectionBuilder()
      .withUrl(this.eventsUrl,)
      .configureLogging(LogLevel.Information)
      .withAutomaticReconnect()
      .build();

    this.connection.on('head', (head: TzktApiHead) => {
      this.lastHeadAt = new Date();
      logger.info(`[TzktListener] on "head" event (type=${head.type}, state=${head.state}, hasData=${!!head.data})`);
      // ponytail: just log and skip messages with no block until we know what they are (reorgs may need handling)
      if (!head.data) {
        logger.warn(`[TzktListener] head message without block data: ${JSON.stringify(head)}`);
        return;
      }
      logger.info(`[TzktListener] New block received: Level ${head.data.level}`);
      const level: number = head.data.level;
      this.handleBlock(head.data).catch(error => logger.error(`[TzktListener] Failed to handle block ${level}: ${error}`));
    });

    this.connection.on('operations', (operations_payload: OperationsPayload) => {
      logger.info('[TzktListener] on "operations" event');
      this.onOperations(operations_payload);
    });

    this.connection.onreconnected(async () => {
      logger.info('[TzktListener] Reconnected, re-subscribing...');
      try {
        await this.subscribe();
      } catch (error) {
        // Connected but not subscribed would look alive and receive nothing: close it so a new listener is started.
        logger.error(`[TzktListener] Re-subscribe failed, closing the connection: ${error}`);
        await this.connection.stop().catch(() => {});
      }
    });

    this.connection.onclose((error?: Error) => {
      if (this.stopping) return;
      logger.error(`[TzktListener] Connection closed: ${error ?? 'no error'}`);
      this.onClosed(error);
    });

    await this.connection.start();
    logger.info('[TzktListener] SignalR connected');
    await this.subscribe();
    this.startedAt = new Date();
  }

  private async subscribe(): Promise<void> {
    await this.connection.invoke('SubscribeToHead');
    logger.info('[TzktListener] Subscribed to head');

    for (const contract of this.contracts) {
      await this.connection.invoke('SubscribeToOperations', { address: contract.address, types: 'transaction' });
      logger.info(`[TzktListener] Subscribed to operations for ${contract.address}`);
    }
  }

  private async loadContractConfigs(): Promise<void> {
    logger.info('[TzktListener] loadContractConfigs()');
    const base_url: string = this.governance_contract_indexer.tzkt_api_url;

    await Promise.all(this.contracts.map(async contract => {
      const storage_history: TzktContractStorageHistory[] = await this.governance_contract_indexer.fetchJson<TzktContractStorageHistory[]>(
        `${base_url}/contracts/${contract.address}/storage/history`, { limit: '1' }
      );
      const on_chain_config: ContractConfig = storage_history[0].value.config;

      this.contract_configs[contract.address] = {
        contract_address: contract.address,
        started_at_level: Number(on_chain_config.started_at_level),
        period_length: Number(on_chain_config.period_length),
        adoption_period_sec: Number(on_chain_config.adoption_period_sec),
        upvoting_limit: Number(on_chain_config.upvoting_limit),
        scale: Number(on_chain_config.scale),
        proposal_quorum: Number(on_chain_config.proposal_quorum),
        promotion_quorum: Number(on_chain_config.promotion_quorum),
        promotion_supermajority: Number(on_chain_config.promotion_supermajority),
        delegation_contract: on_chain_config.delegation_contract,
        active: contract.active,
        governance_type: contract.type
      } as ContractAndConfig;
    }));

    logger.info('[TzktListener] Loaded contract configs:', this.contract_configs);
    await this.database.upsertContracts(Object.values(this.contract_configs));
    logger.info('[TzktListener] Contract configs saved to database');
  }

  private onOperations(operations_payload: OperationsPayload): void {
    logger.info('[TzktListener] onOperations()');
    const transactionEvents: TzktTransactionEvent[] = operations_payload.data || [];

    for (const transaction_event of transactionEvents) {
      this.processOperation(transaction_event);
    }
  }

  private processOperation(transaction_event: TzktTransactionEvent): void {
    logger.info(`[TzktListener] processOperation(type=${transaction_event.type}, id=${transaction_event.id})`);
    const contract: Contract | undefined = this.contracts.find(c => c.address === transaction_event.target.address);
    if (!contract) return;
    if (transaction_event.status !== 'applied') {
      logger.info(`[TzktListener] Skipping ${transaction_event.status} transaction ${transaction_event.hash}`);
      return;
    }

    const entrypoint: string = transaction_event.parameter!.entrypoint;
    if (this.trackedFunctions.includes(entrypoint)) this.handleContractFunction(transaction_event, entrypoint);
  }

  private async handleContractFunction(transaction_event: TzktTransactionEvent, entrypoint: string): Promise<void> {
    logger.info(`[TzktListener] handleContractFunction(contract=${transaction_event.target.address}, id=${transaction_event.id}, fn=${entrypoint})`);
    try {
      switch (entrypoint) {
        case 'new_proposal':
          await this.handleNewProposal(transaction_event);
          break;
        case 'upvote_proposal':
          await this.handleUpvoteProposal(transaction_event);
          break;
        case 'vote':
          await this.handleVote(transaction_event);
          break;
        default:
          logger.warn(`[TzktListener] Untracked function: ${entrypoint}`);
      }
    } catch (error) {
      // An uncaught error here would stop the process. The 10-minute re-scan saves what was missed.
      logger.error(`[TzktListener] Failed to handle ${entrypoint} ${transaction_event.hash}: ${error}`);
    }
  }

  private async handleNewProposal(transaction_event: TzktTransactionEvent): Promise<void> {
    logger.info(`[TzktListener] handleNewProposal(contract=${transaction_event.target.address}, id=${transaction_event.id})`);
    const contract_config: ContractAndConfig | undefined = this.contract_configs[transaction_event.target.address];
    if (!contract_config) {
      logger.error(`[TzktListener] handleNewProposal—no config for ${transaction_event.target.address}`);
      return;
    }

    const { started_at_level, period_length } = contract_config;
    const level: number = transaction_event.level;
    const level_difference: number = level - started_at_level;
    if (level_difference < 0) {
      logger.error(`[TzktListener] NewProposal at level ${level} is before started_at_level ${started_at_level}`);
      return;
    }

    const period_index: number = Math.floor(level_difference / period_length);
    const proposal_hash: string = transaction_event.parameter!.value;

    logger.info(`[TzktListener] new_proposal at ${transaction_event.target.address} level=${level} period=${period_index} hash=${proposal_hash}`);
    const global_voting_index: number = await this.governance_contract_indexer.getGlobalVotingPeriodIndex(level, level + 1);
    const delegates: Voter[] = await this.governance_contract_indexer.getVotersForAddress(
      transaction_event.sender.address, level, global_voting_index, contract_config.delegation_contract
    );

    const proposal: Proposal = {
      contract_period_index: period_index,
      level,
      time: transaction_event.timestamp,
      proposal_hash: proposal_hash,
      transaction_hash: transaction_event.hash,
      contract_address: transaction_event.target.address,
      proposer: delegates[0].address,
      alias: delegates[0].alias
    };

    logger.info(`[TzktListener] New proposal: ${JSON.stringify(proposal)}`);
    await this.database.upsertProposals([proposal]);

    logger.info(`[TzktListener] Registering automatic upvote for proposal ${proposal_hash} by proposer ${proposal.proposer}`);

    const upvotes: Upvote[] = [];
    for (const delegate of delegates) {
      const upvote: Upvote = {
        level,
        time: transaction_event.timestamp,
        proposal_hash: proposal_hash,
        voting_power: delegate.votingPower,
        contract_address: transaction_event.target.address,
        baker: delegate.address,
        alias: delegate.alias,
        transaction_hash: transaction_event.hash,
        contract_period_index: period_index
      };
      upvotes.push(upvote);
    }

    logger.info(`[TzktListener] Automatic upvote: ${JSON.stringify(upvotes, null, 2)}`);
    await this.database.upsertUpvotes(upvotes);


    const period_record: Period | null = await this.database.getPeriod(transaction_event.target.address, period_index);
    if (!period_record) {
      logger.error(`[TzktListener] No period record found for ${transaction_event.target.address} period ${period_index}`);
      const start_level: number = started_at_level + period_index * period_length;
      const end_level: number = start_level + period_length - 1;
      const start_date: Date = await this.governance_contract_indexer.getDateFromLevel(start_level);
      const end_date: Date = await this.governance_contract_indexer.getDateFromLevel(end_level);
      const total_voting_power: number = await this.governance_contract_indexer.getTotalVotingPower(start_level);
      logger.info(`[TzktListener] Creating missing period record for ${transaction_event.target.address} period ${period_index} from level ${start_level} to ${end_level}`);

      const new_period_record: Period = {
        contract_address: transaction_event.target.address,
        contract_voting_index: period_index,
        date_start: start_date,
        date_end: end_date,
        level_start: start_level,
        level_end: end_level,
        proposal_hashes: [proposal_hash],
        total_voting_power: total_voting_power
      };
      await this.database.upsertPeriods([new_period_record]);
      logger.info(`[TzktListener] Created new period record for ${transaction_event.target.address} period ${period_index} with proposal hash ${proposal_hash}`);
      return;
    }

    if (!period_record.proposal_hashes?.includes(proposal_hash)) {
      period_record.proposal_hashes?.push(proposal_hash);
      await this.database.upsertPeriods([period_record]);
      logger.info(`[TzktListener] Updated period ${transaction_event.target.address}-${period_index} with new proposal hash ${proposal_hash}`);
    } else {
      logger.info(`[TzktListener] Period ${transaction_event.target.address}-${period_index} already contains proposal hash ${proposal_hash}`);
    }
  }

  private async handleUpvoteProposal(transaction_event: TzktTransactionEvent): Promise<void> {
    logger.info(`[TzktListener] handleUpvoteProposal(contract=${transaction_event.target.address}, id=${transaction_event.id})`);
    const contract_config: ContractAndConfig = this.contract_configs[transaction_event.target.address];
    if (!contract_config) {
      logger.error(`[TzktListener] handleUpvoteProposal—no config for ${transaction_event.target.address}`);
      return;
    }

    const { started_at_level, period_length } = contract_config;
    const level: number = transaction_event.level;
    const level_difference: number = level - started_at_level;

    if (level_difference < 0) {
      logger.error(`[TzktListener] Upvote at level ${level} is before started_at_level ${started_at_level}`);
      return;
    }

    const period_index: number = Math.floor(level_difference / period_length);
    const global_voting_index: number = await this.governance_contract_indexer.getGlobalVotingPeriodIndex(level, level + 1);
    const delegates: Voter[] = await this.governance_contract_indexer.getVotersForAddress(transaction_event.sender.address, level, global_voting_index, contract_config.delegation_contract);

    const upvotes: Upvote[] = [];
    for (const delegate of delegates) {
      const upvote: Upvote = {
        level,
        time: transaction_event.timestamp,
        proposal_hash: transaction_event.parameter!.value,
        voting_power: delegate.votingPower,
        contract_address: transaction_event.target.address,
        baker: delegate.address,
        alias: delegate.alias,
        transaction_hash: transaction_event.hash,
        contract_period_index: period_index
      }
      upvotes.push(upvote);
    }

    logger.info(`[TzktListener] Upvotes: ${JSON.stringify(upvotes, null, 2)}`);
    await this.database.upsertUpvotes(upvotes);
  }

  private async handleVote(transaction_event: TzktTransactionEvent): Promise<void> {
    logger.info(`[TzktListener] handleVote(contract=${transaction_event.target.address}, id=${transaction_event.id})`);
    const contract_config: ContractAndConfig | undefined = this.contract_configs[transaction_event.target.address];
    if (!contract_config) {
      logger.error(`[TzktListener] handleVote—no config for ${transaction_event.target.address}`);
      return;
    }

    const { started_at_level, period_length } = contract_config;
    const level: number = transaction_event.level;
    const level_difference: number = level - started_at_level;
    if (level_difference < 0) {
      logger.error(`[TzktListener] Vote at level ${level} is before started_at_level ${started_at_level}`);
      return;
    }

    const promotion_period_index: number = Math.floor(level_difference / period_length);

    const global_voting_index: number = await this.governance_contract_indexer.getGlobalVotingPeriodIndex(level, level + 1);
    const delegates: Voter[] = await this.governance_contract_indexer.getVotersForAddress(transaction_event.sender.address, level, global_voting_index, contract_config.delegation_contract);
    const winning_candidate: string = transaction_event.storage?.voting_context?.period?.promotion?.winner_candidate;

    const votes: Vote[] = [];
    for (const delegate of delegates) {
      const voteRecord: Vote = {
        proposal_hash: winning_candidate,
        baker: delegate.address,
        alias: delegate.alias,
        contract_address: transaction_event.target.address,
        voting_power: delegate.votingPower,
        vote: transaction_event.parameter!.value,
        time: transaction_event.timestamp,
        transaction_hash: transaction_event.hash,
        level
      };
      votes.push(voteRecord);
    }

    await this.database.upsertVotes(votes);

    const storage_data: TzktContractStorage = await this.governance_contract_indexer.getContractStorageAtLevel(
      transaction_event.target.address, level
    );

    const promotion_context: PromotionContext | undefined = storage_data.voting_context?.period?.promotion;
    if (!promotion_context) {
      logger.error(`No on‑chain promotion context at lvl=${level} for ${transaction_event.target.address}`);
      return;
    }


    const promotion_record: Promotion = {
      proposal_hash: promotion_context.winner_candidate,
      contract_period_index: promotion_period_index,
      contract_address: transaction_event.target.address,
      yea_voting_power: Number(promotion_context.yea_voting_power),
      nay_voting_power: Number(promotion_context.nay_voting_power),
      pass_voting_power: Number(promotion_context.pass_voting_power),
      total_voting_power: Number(promotion_context.total_voting_power)
    };

    logger.info(`[TzktListener] promotion  ${JSON.stringify(promotion_record)}`);
    await this.database.upsertPromotions([promotion_record]);
  }

  private async handleBlock(head_block: { level: number; timestamp: string }): Promise<void> {
    logger.info(`[TzktListener] handleBlock(level=${head_block.level})`);
    // A slow lookup must not let two blocks save the same period (the second save would wipe new proposal_hashes).
    if (this.handling_block) return;
    this.handling_block = true;
    try {
      for (const contract of this.contracts) {
        try {
          await this.saveNewPeriod(contract.address, head_block.level);
        } catch (error) {
          // Retried on the next block; the 10-minute re-scan also saves the period.
          logger.error(`[TzktListener] Failed to save new period for ${contract.address} at level ${head_block.level}: ${error}`);
        }
      }
    } finally {
      this.handling_block = false;
    }
  }

  // Saves the current period once it is 3 blocks old. Not only on the 3rd block: that block can be missed (BIN-1421).
  private async saveNewPeriod(contract_address: string, level: number): Promise<void> {
    const contract_config: ContractAndConfig | undefined = this.contract_configs[contract_address];
    if (!contract_config) {
      logger.error(`[TzktListener] handleBlock—no config for ${contract_address}`);
      return;
    }

    const confirmation_blocks: number = 3;
    const { started_at_level, period_length } = contract_config;
    const level_difference: number = level - started_at_level;
    if (level_difference < 0) return;

    const period_index: number = Math.floor(level_difference / period_length);
    const blocks_into_period: number = level_difference % period_length;
    if (blocks_into_period < confirmation_blocks) {
      logger.info(`[TzktListener] ${confirmation_blocks - blocks_into_period} blocks until period ${period_index} is saved for ${contract_address}`);
      return;
    }
    // Already saved by this listener or the re-scan. Saving again would wipe its proposal_hashes.
    if (await this.database.getPeriod(contract_address, period_index)) return;
    // The re-scan resumes from the latest saved period: saving this one over a gap would hide the gap for good.
    if (period_index > 0 && !(await this.database.getPeriod(contract_address, period_index - 1))) {
      logger.warn(`[TzktListener] Period ${contract_address}-${period_index - 1} not saved yet; leaving period ${period_index} to the re-scan`);
      return;
    }

    const level_start: number = started_at_level + period_index * period_length;
    const level_end: number = level_start + period_length - 1;
    const date_start: Date = await this.governance_contract_indexer.getDateFromLevel(level_start);
    const date_end: Date = await this.governance_contract_indexer.getDateFromLevel(level_end);

    let promotion_hash: string | undefined = undefined;
    try {
      promotion_hash = await this.governance_contract_indexer.getPromotionHashAtPromotionLevel(contract_address, level_end, period_index);
      if (promotion_hash) await this.createPromotion(promotion_hash, period_index, contract_address);
    } catch (error) {
      logger.warn(`[TzktListener] No promotion hash found for ${contract_address} at period ${period_index}: ${error}`);
    }

    const total_voting_power: number = await this.governance_contract_indexer.getTotalVotingPower(level_start);

    const period_record: Period = {
      contract_voting_index: period_index,
      contract_address: contract_address,
      level_start: level_start,
      level_end: level_end,
      date_start: date_start,
      date_end: date_end,
      proposal_hashes: [],
      promotion_hash: promotion_hash,
      total_voting_power: total_voting_power
    };

    logger.info(`[TzktListener] New period ${contract_address}-${period_index}: ${JSON.stringify(period_record)}`);
    await this.database.upsertPeriods([period_record]);
  }

  private async createPromotion(promotion_hash: string, promotion_period_index: number, contract_address: string): Promise<void> {
    const promotion_record: Promotion = {
      proposal_hash: promotion_hash,
      contract_period_index: promotion_period_index,
      contract_address: contract_address,
      yea_voting_power: 0,
      nay_voting_power: 0,
      pass_voting_power: 0,
      total_voting_power: 0
    };
    await this.database.upsertPromotions([promotion_record]);
  }

  public isConnected(): boolean {
    return this.connection?.state === HubConnectionState.Connected;
  }

  public async stop(): Promise<void> {
    logger.info('[TzktListener] stop()');
    this.stopping = true;
    if (this.connection && this.connection.state !== HubConnectionState.Disconnected) await this.connection.stop();
    logger.info('[TzktListener] Listener stopped');
  }
}
