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
  const migration = await readFile(join(process.cwd(), 'migrations/003_launch_indexing.sql'), 'utf8');
  await pool.query(migration);
  await pool.query('TRUNCATE TABLE launches');
  await app.register(launchRoutes, { pool });
  await app.ready();
});

after(async () => {
  await app.close();
  await pool.query('TRUNCATE TABLE launches');
  await pool.end();
});

test('launch feed reads persisted on-chain records', async (t) => {
  const mint = '11111111111111111111111111111111';
  await pool.query(
    `INSERT INTO launches (
      mint, name, symbol, uri, bonding_curve, user_address, creator, signature,
      slot, block_time, event_timestamp, virtual_token_reserves, virtual_sol_reserves,
      real_token_reserves, token_total_supply
    ) VALUES ($1,'Integration Coin','INT','https://example.test/meta','curve','user','creator',
      'integration-signature',123,NULL,1765000000,100,200,50,1000)`,
    [mint]
  );

  await t.test('returns stored launches with explicit unknown risk until scoring exists', async () => {
    const response = await app.inject({ method: 'GET', url: '/v1/launches?limit=10&offset=0' });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.data.length, 1);
    assert.equal(body.data[0].mint, mint);
    assert.equal(body.data[0].name, 'Integration Coin');
    assert.equal(body.data[0].risk.level, 'unknown');
    assert.equal(body.data[0].risk.score, null);
    assert.equal(body.data[0].risk.confidence, 'low');
    assert.equal(body.pagination.count, 1);
    assert.equal(body.data[0].evidence.source, 'solana');
  });

  await t.test('supports pagination and rejects invalid limits', async () => {
    const invalid = await app.inject({ method: 'GET', url: '/v1/launches?limit=500' });
    assert.equal(invalid.statusCode, 400);
    const page = await app.inject({ method: 'GET', url: '/v1/launches?limit=1&offset=1' });
    assert.equal(page.statusCode, 200);
    assert.equal(page.json().data.length, 0);
  });

  await t.test('looks up a launch by mint and returns 404 for an unknown mint', async () => {
    const found = await app.inject({ method: 'GET', url: `/v1/tokens/${mint}` });
    assert.equal(found.statusCode, 200);
    assert.equal(found.json().data.symbol, 'INT');
    const missing = await app.inject({ method: 'GET', url: '/v1/tokens/11111111111111111111111111111112' });
    assert.equal(missing.statusCode, 404);
    const invalid = await app.inject({ method: 'GET', url: '/v1/tokens/not-a-mint' });
    assert.equal(invalid.statusCode, 400);
  });
});
