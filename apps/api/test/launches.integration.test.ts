import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import pg from 'pg';
import { launchRoutes } from '../src/launches.js';

const { Pool } = pg;
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL must point to the disposable PostgreSQL test database');
const pool = new Pool({ connectionString: databaseUrl, max: 3 });
const app = Fastify();

before(async () => {
  for (const migrationName of ['003_launch_indexing.sql', '004_risk_assessments.sql']) {
    const migration = await readFile(join(process.cwd(), `migrations/${migrationName}`), 'utf8');
    await pool.query(migration);
  }
  await pool.query('TRUNCATE TABLE launches CASCADE');
  await app.register(launchRoutes, { pool });
  await app.ready();
});

after(async () => {
  await app.close();
  await pool.query('TRUNCATE TABLE launches CASCADE');
  await pool.end();
});

test('discovery feed includes only eligible launches with scores from 70 to 99', async (t) => {
  const mint = '11111111111111111111111111111111';
  const rejectedMint = '11111111111111111111111111111112';
  for (const [tokenMint, tokenName] of [[mint, 'Qualified Coin'], [rejectedMint, 'Unqualified Coin']]) {
    await pool.query(
      `INSERT INTO launches (
        mint, name, symbol, uri, bonding_curve, user_address, creator, signature,
        slot, block_time, event_timestamp, virtual_token_reserves, virtual_sol_reserves,
        real_token_reserves, token_total_supply
      ) VALUES ($1,$2,'INT','https://example.test/meta','curve','user','creator',
        'integration-signature',123,NULL,1765000000,100,200,50,1000)`,
      [tokenMint, tokenName]
    );
  }
  await pool.query(
    `INSERT INTO risk_assessments
      (mint, scoring_version, score, eligible, confidence, coverage_pct, features, reasons, blockers)
     VALUES ($1,'rugguard-v1',89,TRUE,'high',100,
              '{"creatorPriorLaunches":2,"creatorFirstSeenAt":"2026-11-01T00:00:00.000Z","creatorHistorySource":"indexed_launches_only","tradingDistributionHealthy":true,"tradingSampleSize":24,"tradingUniqueTraders":9,"tradingTopWalletSharePct":22.5}',
              '["Mint authority is revoked"]','[]'),
            ($2,'rugguard-v1',69,FALSE,'medium',90,'{}','[]','["Score below threshold"]')`,
    [mint, rejectedMint]
  );

  await t.test('returns only qualified launches and labels score as quality, not probability', async () => {
    const response = await app.inject({ method: 'GET', url: '/v1/launches?limit=10&offset=0' });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.data.length, 1);
    assert.equal(body.data[0].mint, mint);
    assert.equal(body.data[0].risk.score, 89);
    assert.equal(body.data[0].risk.scoreType, 'quality');
    assert.equal(body.data[0].risk.eligible, true);
    assert.equal(body.data[0].evidence.creatorHistory.priorLaunchesObserved, 2);
    assert.equal(body.data[0].evidence.creatorHistory.verdict, 'unknown');
    assert.equal(body.data[0].evidence.tradingDistribution.healthy, true);
    assert.equal(body.data[0].evidence.tradingDistribution.sampleSize, 24);
    assert.equal(body.pagination.count, 1);
  });

  await t.test('supports pagination and rejects invalid limits', async () => {
    const invalid = await app.inject({ method: 'GET', url: '/v1/launches?limit=500' });
    assert.equal(invalid.statusCode, 400);
    const page = await app.inject({ method: 'GET', url: '/v1/launches?limit=1&offset=1' });
    assert.equal(page.statusCode, 200);
    assert.equal(page.json().data.length, 0);
  });

  await t.test('token detail remains available for an unqualified token with its blockers', async () => {
    const found = await app.inject({ method: 'GET', url: `/v1/tokens/${rejectedMint}` });
    assert.equal(found.statusCode, 200);
    assert.equal(found.json().data.risk.eligible, false);
    assert.equal(found.json().data.risk.score, 69);
    const missing = await app.inject({ method: 'GET', url: '/v1/tokens/11111111111111111111111111111113' });
    assert.equal(missing.statusCode, 404);
    const invalid = await app.inject({ method: 'GET', url: '/v1/tokens/not-a-mint' });
    assert.equal(invalid.statusCode, 400);
  });
});
