import { test } from 'node:test';
import assert from 'node:assert/strict';
import { persistRiskAssessment } from '../src/risk-pipeline.js';
import type { RiskFeatures } from '../src/risk.js';

const initial: RiskFeatures = {
  mintAuthorityRevoked: true, freezeAuthorityRevoked: true, holderConcentrationPct: 20,
  creatorHistoryClear: true, liquidityEvidenceVerified: true, tradingDistributionHealthy: true
};

test('creates one deduplicated watchlist alert only when a later assessment changes risk', async () => {
  let previous: { score: number | null; eligible: boolean; blockers: string[]; features: RiskFeatures } | null = null;
  const events: Array<{ userId: string; mint: string; key: string; type: string }> = [];
  const fakePool = {
    async query(sql: string, values: unknown[] = []) {
      if (sql.includes('SELECT score, eligible, blockers, features FROM risk_assessments')) {
        return { rows: previous ? [previous] : [], rowCount: previous ? 1 : 0 };
      }
      if (sql.includes('INSERT INTO risk_assessments')) {
        previous = {
          score: values[2] as number | null, eligible: values[3] as boolean,
          features: JSON.parse(String(values[6])) as RiskFeatures,
          blockers: JSON.parse(String(values[8])) as string[]
        };
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('FROM user_watchlist w')) {
        return { rows: [{ user_id: 'user-1', enabled: true, score_changes: true, eligibility_lost: true, critical_risks: true }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO notification_events')) {
        events.push({ userId: String(values[0]), mint: String(values[1]), key: String(values[2]), type: String(values[3]) });
        return { rows: [{ id: 'event-1' }], rowCount: 1 };
      }
      if (sql.includes('FROM push_devices')) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 0 };
    }
  } as never;

  await persistRiskAssessment(fakePool, 'Mint111111111111111111111111111111111111', initial);
  assert.equal(events.length, 0, 'the initial baseline is not a change alert');

  await persistRiskAssessment(fakePool, 'Mint111111111111111111111111111111111111', {
    ...initial, freezeAuthorityRevoked: false
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'eligibility_lost');

  await persistRiskAssessment(fakePool, 'Mint111111111111111111111111111111111111', {
    ...initial, freezeAuthorityRevoked: false
  });
  assert.equal(events.length, 1, 'an unchanged assessment must not duplicate its alert');
});
