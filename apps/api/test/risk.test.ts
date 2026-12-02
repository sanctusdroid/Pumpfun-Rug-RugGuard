import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessRisk, type RiskFeatures } from '../src/risk.js';

const complete: RiskFeatures = {
  mintAuthorityRevoked: true,
  freezeAuthorityRevoked: true,
  holderConcentrationPct: 20,
  creatorHistoryClear: true,
  liquidityEvidenceVerified: true,
  tradingDistributionHealthy: true
};

test('scores a fully evidenced candidate and caps the quality score at 99', () => {
  const result = assessRisk(complete);
  assert.equal(result.score, 99);
  assert.equal(result.eligible, true);
  assert.equal(result.coveragePct, 100);
  assert.equal(result.confidence, 'high');
});

test('does not score when critical evidence is unknown', () => {
  const result = assessRisk({ ...complete, mintAuthorityRevoked: null });
  assert.equal(result.score, null);
  assert.equal(result.eligible, false);
  assert.ok(result.blockers.some((item) => item.includes('Missing critical evidence')));
});

test('rejects failed critical checks regardless of the numerical score', () => {
  const result = assessRisk({ ...complete, freezeAuthorityRevoked: false });
  assert.equal(result.eligible, false);
  assert.ok(result.blockers.length > 0);
});

test('rejects holder concentration above the screening limit', () => {
  const result = assessRisk({ ...complete, holderConcentrationPct: 36 });
  assert.equal(result.eligible, false);
  assert.ok(result.blockers.some((item) => item.includes('35%')));
});

test('requires at least 80% evidence coverage before discovery eligibility', () => {
  const result = assessRisk({
    ...complete,
    creatorHistoryClear: null,
    liquidityEvidenceVerified: null,
    tradingDistributionHealthy: null
  });
  assert.equal(result.coveragePct, 65);
  assert.equal(result.eligible, false);
});

test('unknown creator history lowers coverage without blocking otherwise qualified evidence', () => {
  const result = assessRisk({ ...complete, creatorHistoryClear: null });
  assert.equal(result.coveragePct, 85);
  assert.equal(result.eligible, true);
  assert.equal(result.score, 84);
});

test('blocks discovery when trading distribution is unsafe or unknown', () => {
  for (const tradingDistributionHealthy of [false, null]) {
    const result = assessRisk({ ...complete, tradingDistributionHealthy });
    assert.equal(result.eligible, false);
    assert.ok(result.blockers.some((item) => item.toLowerCase().includes('trading distribution')));
  }
});

test('rejects negative, non-finite and above-limit holder concentration as critical evidence failures', () => {
  for (const concentration of [-1, Number.NaN, Number.POSITIVE_INFINITY, 35.01]) {
    const result = assessRisk({ ...complete, holderConcentrationPct: concentration });
    assert.equal(result.eligible, false);
    assert.ok(result.blockers.some((item) => item.includes('Holder concentration')));
  }
});
