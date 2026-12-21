# Etherlink Governance Indexer

## Overview
A Node.js worker that indexes Tezos governance data into MySQL. It runs always on (a Cloud Run worker pool): no web server, no port, nothing outside calls it.

Data is updated two ways: the live listener writes new proposals, upvotes and votes within seconds, and a built-in re-scan (every 10 min) re-reads the active contracts from TzKT to fill in anything the listener missed. Writes are upserts, so overlap is safe.

## How it runs
- **Boot**: connect to MySQL and run migrations, retrying every 30 s until it works.
- **Listener**: started after the DB. If its connection closes for good (automatic reconnect gives up), or no block arrives for over 10 min, it is stopped and a new one is started (retrying every 30 s). Each block logs `New block received: Level N`.
- **Re-scan**: runs at boot, then every 10 min start to start. The next one starts only after the last one finishes. Errors are logged; the loop keeps going.
- **New period**: the listener saves a new period on the first block at or after block 3 of the period, once (if the DB has no row for it yet). If the period before it is missing, it leaves both to the re-scan, which resumes from the latest saved period.
- **Timeouts**: every TzKT/RPC request times out after 30 s and is retried up to 5 times. Every DB query times out after 60 s: its connection is dropped from the pool, the error is logged, the re-scan fails and the next one runs as usual (a listener event that hits it is logged and left to the re-scan). A migration slower than 60 s would also be cut; today's tables are small enough that this does not happen.
- **Shutdown**: on `SIGTERM`/`SIGINT` it stops the timers and the listener and closes the DB pool. An unhandled error is logged as JSON (severity `ERROR`) and the process exits 1 so the platform restarts it.

## Core Features
- **Database Management**: MySQL migrations for the governance data schema
- **Real-time Indexing**: SignalR listener for live events from the TzKT API
- **Historical Data**: Full governance history indexing with incremental updates

## Technical Stack
- Node.js, TypeScript
- MySQL with automated migrations
- TzKT API and Tezos RPC (Octez.js) for chain data

## Key Components
- **Migrations**: SQL schema in `src/db/migrations/`
- **Contracts**: Governance contracts per network in `src/contracts.ts`
- **Listener**: Live governance event processing (`src/TzktListener.ts`)
- **Contract Indexer**: Historical and incremental sync (`src/GovernanceContractIndexer.ts`)

## Setup & Usage
```sh
cp .env.sample .env     # then fill in DB_* values
npm run dev             # Run the indexer (ts-node)
npm run build           # Build for production
npm run start           # Build and run the production build
npm test                # Run the tests
```

## Environment Variables
- `NETWORK`: `mainnet` uses mainnet contracts; any other value uses testnet contracts
- `RPC_URL`: Tezos RPC node
- `TZKT_API_URL`: TzKT API
- `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`: MySQL database
- `INDEX_FROM_START`: set to `active` or `all` for one deploy to rebuild from the start (see below). Leave unset otherwise.

## Rebuild from the start
Re-reads governance contracts from their start and saves everything again. Use it after a schema change, a wiped table, or data you think is wrong. Writes are upserts, so it is safe to run again; it does not delete rows.

- `INDEX_FROM_START=active`: only the active contracts. Usually enough: old contracts no longer change.
- `INDEX_FROM_START=all`: every contract, old ones too. Use it for a wiped database. Slower, and more TzKT calls.
- Any other value is logged as an error and ignored.

1. Set `INDEX_FROM_START` on the indexer and deploy.
2. Watch the logs: `Rebuild (active|all) started` (warning), then `Rebuild (active|all) finished`. It can take longer than the usual 10-min re-scan; the next re-scan waits for it.
3. Unset `INDEX_FROM_START` and deploy again. While it is set, every restart (deploy, crash, new instance) rebuilds again.

It runs once per start: the first re-scan is the rebuild, later re-scans are normal. If it fails (`Rebuild (...) failed`), restart the indexer to try again.

## Data Sources

| Source | What the indexer gets |
|---|---|
| **Contract storage** (read via TzKT `/contracts/{address}/storage`) | Contract settings (start level, period length, quorums, upvote limit); period index at a level; winning proposal hash for promotion periods |
| **TzKT API** | Contract transactions (proposals, upvotes, votes); block dates and levels; Tezos voting periods; baker voting power and alias; who a voting key votes for at a level (`voting_delegations` in the delegation contract, from the governance contract's config); live events over SignalR |
| **Tezos RPC** (`RPC_URL`) | Total voting power at a level; `get_voting_state` view on the governance contract (is this a promotion period?) |

## Components

```mermaid
flowchart LR
  subgraph indexer["Indexer (worker pool)"]
    main["index.ts<br/>boot, 10-min re-scan,<br/>listener restarts"]
    gci["GovernanceContractIndexer<br/>history + catch-up"]
    tl["TzktListener<br/>live events"]
    dbc["db/Database.ts<br/>pool + migrations"]
  end
  tzkt["TzKT API"]
  rpc["Tezos RPC"]
  db[("MySQL")]

  main -->|1| dbc
  main -->|2| gci
  main -->|3| tl
  tzkt -->|4| gci
  rpc -->|5| gci
  tzkt -->|6| tl
  tl -->|7| gci
  gci -->|8| dbc
  tl -->|9| dbc
  dbc -->|10| db
```

1. `index.ts` connects to the DB and runs migrations (retrying until it works), then starts the listener and the re-scan loop.
2. Every 10 minutes the re-scan runs `GovernanceContractIndexer` on the active contracts to catch up.
3. `index.ts` starts `TzktListener`, and starts a new one if it closes or goes silent.
4. The indexer reads from TzKT over REST:
   - Contract storage: settings (start level, period length, quorums, upvote limit)
   - Contract storage: period index at a given level
   - Contract storage: winning proposal hash for promotion periods
   - Contract transactions (proposals, upvotes, votes)
   - Block dates and levels
   - Tezos voting periods
   - Baker voting power and alias
   - `voting_delegations` in the delegation contract (who a voting key votes for)
5. The indexer reads from the Tezos RPC:
   - Total voting power at a level
   - `get_voting_state` view on the governance contract (is this a promotion period?)
6. TzKT pushes new blocks and contract transactions to the listener over SignalR.
7. The listener reuses the indexer's lookups (voting power, voters, period index) to build each record.
8. The indexer saves periods, proposals, promotions, upvotes and votes.
9. The listener saves new proposals, upvotes and votes, and updates periods when a new one starts.
10. `Database.ts` writes to MySQL as upserts, so running both paths is safe.
