import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { assessRisk, type RiskFeatures } from './risk.js';
import { deliverPendingNotifications } from './notification-service.js';
type PreviousAssessment = { score: number | null; eligible: boolean; blockers: string[]; features: RiskFeatures };
export async function persistRiskAssessment(pool: Pool, mint: string, features: RiskFeatures) {
  const assessment = assessRisk(features);
  const previousResult = await pool.query<PreviousAssessment>(
    'SELECT score, eligible, blockers, features FROM risk_assessments WHERE mint = $1 AND scoring_version = $2',
    [mint, assessment.scoringVersion]);
  await pool.query(
    \`INSERT INTO risk_assessments
      (mint, scoring_version, score, eligible, confidence, coverage_pct, features, reasons, blockers)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb)
     ON CONFLICT (mint, scoring_version) DO UPDATE SET
       score = EXCLUDED.score, eligible = EXCLUDED.eligible, confidence = EXCLUDED.confidence,
       coverage_pct = EXCLUDED.coverage_pct, features = EXCLUDED.features,
       reasons = EXCLUDED.reasons, blockers = EXCLUDED.blockers, assessed_at = NOW()\`,
    [mint, assessment.scoringVersion, assessment.score, assessment.eligible, assessment.confidence,
      assessment.coveragePct, JSON.stringify(assessment.features), JSON.stringify(assessment.reasons), JSON.stringify(assessment.blockers)]);
  const previous = previousResult.rows[0];
  if (!previous) return assessment;
  const oldBlockers = previous.blockers ?? [];
  const changed = previous.score !== assessment.score || previous.eligible !== assessment.eligible
    || JSON.stringify(oldBlockers) !== JSON.stringify(assessment.blockers)
    || JSON.stringify(previous.features ?? {}) !== JSON.stringify(assessment.features);
  if (!changed) return assessment;
  const lostEligibility = previous.eligible && !assessment.eligible;
  const newCriticalRisk = assessment.blockers.some((item) => !oldBlockers.includes(item)
    && (item.startsWith('Critical check failed:') || item.startsWith('Missing critical evidence:')));
  const eventType = lostEligibility ? 'eligibility_lost' : newCriticalRisk ? 'critical_risk' : 'risk_update';
  const title = lostEligibility ? 'Watchlist token lost qualification'
    : newCriticalRisk ? 'Critical risk evidence changed' : 'Watchlist risk assessment updated';
  const body = lostEligibility
    ? mint + ' is no longer eligible for RugGuard’s 70–99 qualified feed. Review its latest blockers.'
    : newCriticalRisk ? mint + ' has new critical risk evidence. Review the token before taking action.'
      : mint + ' has a changed RugGuard quality assessment. Current score: ' + (assessment.score ?? 'unknown') + '/100.';
  const eventKey = createHash('sha256').update(JSON.stringify({
    old: { score: previous.score, eligible: previous.eligible, blockers: oldBlockers, features: previous.features },
    next: { score: assessment.score, eligible: assessment.eligible, blockers: assessment.blockers, features: assessment.features }
  })).digest('hex');
  const watchers = await pool.query<{ user_id: string; enabled: boolean; score_changes: boolean; eligibility_lost: boolean; critical_risks: boolean }>(
    \`SELECT w.user_id, COALESCE(p.enabled, TRUE) AS enabled,
       COALESCE(p.score_changes, TRUE) AS score_changes,
       COALESCE(p.eligibility_lost, TRUE) AS eligibility_lost,
       COALESCE(p.critical_risks, TRUE) AS critical_risks
     FROM user_watchlist w LEFT JOIN notification_preferences p ON p.user_id = w.user_id
     WHERE w.mint = $1\`, [mint]);
  for (const watcher of watchers.rows) {
    const enabled = watcher.enabled && (eventType === 'eligibility_lost' ? watcher.eligibility_lost
      : eventType === 'critical_risk' ? watcher.critical_risks : watcher.score_changes);
    if (!enabled) continue;
    const inserted = await pool.query(
      \`INSERT INTO notification_events (user_id, mint, event_key, event_type, title, body)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (user_id, mint, event_key) DO NOTHING RETURNING id\`,
      [watcher.user_id, mint, eventKey, eventType, title, body]);
    if (inserted.rowCount) await deliverPendingNotifications(pool, watcher.user_id);
  }
  return assessment;
}
