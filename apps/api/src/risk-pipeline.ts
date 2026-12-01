import type { Pool } from 'pg';
import { assessRisk, type RiskFeatures } from './risk.js';

export async function persistRiskAssessment(pool: Pool, mint: string, features: RiskFeatures) {
  const assessment = assessRisk(features);
  await pool.query(
    `INSERT INTO risk_assessments (
      mint, scoring_version, score, eligible, confidence, coverage_pct, features, reasons, blockers
    ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb)
    ON CONFLICT (mint, scoring_version) DO UPDATE SET
      score = EXCLUDED.score,
      eligible = EXCLUDED.eligible,
      confidence = EXCLUDED.confidence,
      coverage_pct = EXCLUDED.coverage_pct,
      features = EXCLUDED.features,
      reasons = EXCLUDED.reasons,
      blockers = EXCLUDED.blockers,
      assessed_at = NOW()`,
    [
      mint,
      assessment.scoringVersion,
      assessment.score,
      assessment.eligible,
      assessment.confidence,
      assessment.coveragePct,
      JSON.stringify(assessment.features),
      JSON.stringify(assessment.reasons),
      JSON.stringify(assessment.blockers)
    ]
  );
  return assessment;
}
