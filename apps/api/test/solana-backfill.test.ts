import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Pool } from 'pg';
import {
  oldestFirst,
  successfulSignature,
  SolanaSignatureBackfill
} from '../src/solana-backfill.js';

test('backfill processes signature pages oldest to newest', () => {
  const page = [
    { signature: 'newest', slot: 30, err: null },
    { signature: 'middle', slot: 20, err: null },
    { signature: 'oldest', slot: 10, err: null }
  ];
  assert.deepEqual(oldestFirst(page).map((item) => item.signature), ['oldest', 'middle', 'newest']);
  assert.deepEqual(page.map((item) => item.signature), ['newest', 'middle', 'oldest']);
});

test('failed and malformed signatures are not dispatched', () => {
  assert.equal(successfulSignature({ signature: 'ok', slot: 1, err: null }), true);
  assert.equal(successfulSignature({ signature: 'failed', slot: 2, err: { InstructionError: [0, 'x'] } }), false);
  assert.equal(successfulSignature({ signature: '', slot: 2, err: null }), false);
  assert.equal(successfulSignature({ signature: 'bad-slot', slot: -1, err: null }), false);
});

type State = {
  address: string;
  last_signature: string | null;
  last_slot: number | null;
  target_signature: string | null;
  target_slot: number | null;
  before_signature: string | null;
  status: string;
};

function fakePool() {
  let state: State | null = null;
  const pool = {
    async query<T>(sql: string, values: unknown[] = []) {
      if (sql.includes('SELECT address, last_signature')) {
        return { rows: state ? [{ ...state }] as T[] : [] };
      }
      if (sql.includes('INSERT INTO solana_backfill_checkpoints')) {
        if (!state) state = {
          address: String(values[1]),
          last_signature: values[2] as string | null,
          last_slot: values[3] as number | null,
          target_signature: null,
          target_slot: null,
          before_signature: null,
          status: 'caught_up'
        };
        return { rows: [] as T[] };
      }
      if (sql.includes('SET target_signature = $2')) {
        if (state) {
          state.target_signature = String(values[1]);
          state.target_slot = Number(values[2]);
          state.before_signature = null;
          state.status = 'running';
        }
        return { rows: [] as T[] };
      }
      if (sql.includes('SET last_signature = $2, last_slot = $3, status')) {
        if (state) {
          state.last_signature = String(values[1]);
          state.last_slot = Number(values[2]);
          state.status = 'caught_up';
        }
        return { rows: [] as T[] };
      }
      if (sql.includes('SET before_signature = $2')) {
        if (state) {
          state.before_signature = String(values[1]);
          state.status = 'running';
        }
        return { rows: [] as T[] };
      }
      if (sql.includes('SET last_signature = $2, last_slot = $3, target_signature = NULL')) {
        if (state) {
          state.last_signature = String(values[1]);
          state.last_slot = Number(values[2]);
          state.target_signature = null;
          state.target_slot = null;
          state.before_signature = null;
          state.status = 'caught_up';
        }
        return { rows: [] as T[] };
      }
      if (sql.includes('SET status =')) {
        if (state) state.status = String(values[0]);
        return { rows: [] as T[] };
      }
      return { rows: [] as T[] };
    },
    get state() { return state; }
  };
  return { pool: pool as unknown as Pool, get state() { return state; } };
}

test('backfill establishes a baseline, replays a bounded outage oldest-first, and checkpoints completion', async () => {
  const db = fakePool();
  let head = { signature: 'anchor', slot: 100, err: null };
  const recovered: string[] = [];
  const rpc = {
    async call<T>(_method: string, params: unknown[]): Promise<T | null> {
      const options = params[1] as { limit: number; before?: string; until?: string };
      if (options.limit === 1) return [head] as T;
      if (options.until === 'anchor' && !options.before) {
        return [
          { signature: 'newest', slot: 103, err: null },
          { signature: 'middle', slot: 102, err: null }
        ] as T;
      }
      return [] as T;
    }
  };
  const sources = [{
    source: 'pump_fun',
    address: 'pump-program',
    process: async (signature: string) => { recovered.push(signature); }
  }];
  const config = { intervalMs: 60_000, batchSize: 2, commitment: 'confirmed' as const };
  const firstWorker = new SolanaSignatureBackfill(db.pool, sources, rpc, config);

  firstWorker.start();
  await firstWorker.runOnce();
  assert.equal(db.state?.last_signature, 'anchor');

  head = { signature: 'new-head', slot: 104, err: null };
  await firstWorker.runOnce();
  assert.deepEqual(recovered, ['middle', 'newest']);
  assert.equal(db.state?.before_signature, 'middle');
  assert.equal(db.state?.status, 'running');

  // Simulate a process restart: the next worker has no in-memory state and
  // must resume solely from the persisted PostgreSQL checkpoint.
  await firstWorker.stop();
  const restartedWorker = new SolanaSignatureBackfill(db.pool, sources, rpc, config);
  restartedWorker.start();
  await restartedWorker.runOnce();

  assert.equal(db.state?.last_signature, 'new-head');
  assert.equal(db.state?.target_signature, null);
  assert.equal(db.state?.before_signature, null);
  assert.equal(db.state?.status, 'caught_up');
  await restartedWorker.stop();
});

test('failed transactions are skipped while a page can still advance', async () => {
  const db = fakePool();
  const recovered: string[] = [];
  let firstHead = true;
  const rpc = {
    async call<T>(_method: string, params: unknown[]): Promise<T | null> {
      const options = params[1] as { limit: number; before?: string; until?: string };
      if (options.limit === 1) {
        if (firstHead) { firstHead = false; return [{ signature: 'anchor', slot: 10, err: null }] as T; }
        return [{ signature: 'head', slot: 13, err: null }] as T;
      }
      return [
        { signature: 'head', slot: 13, err: null },
        { signature: 'failed', slot: 12, err: { InstructionError: [0, 'Custom'] } }
      ] as T;
    }
  };
  const worker = new SolanaSignatureBackfill(
    db.pool,
    [{ source: 'token_program', address: 'token-program', process: async (signature) => { recovered.push(signature); } }],
    rpc,
    { intervalMs: 60_000, batchSize: 2, commitment: 'confirmed' }
  );
  worker.start();
  await worker.runOnce();
  await worker.runOnce();
  assert.deepEqual(recovered, ['head']);
  await worker.stop();
});
