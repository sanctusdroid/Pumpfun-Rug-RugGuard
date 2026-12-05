export const SCORING_VERSION = 'rugguard-v1';

export interface RiskFeatures {
  mintAuthorityRevoked: boolean | null;
  freezeAuthorityRevoked: boolean | null;
  holderConcentrationPct: number | null;
  creatorHistoryClear: boolean | null;
  liquidityEvidenceVerified: boolean | null;
  tradingDistributionHealthy: boolean | null;
  /** Earlier launches by this creator observed by this indexer, not a rug-history verdict. */
  creatorPriorLaunches?: number | null;
  creatorFirstSeenAt?: string | null;
  creatorHistorySource?: 'indexed_launches_only' | null;
  /** Metrics from the bounded recent Pump-curve transaction sample. */
  tradingSampleSize?: number | null;
  tradingUniqueTraders?: number | null;
  tradingTopWalletSharePct?: number | null;
  /** Venues represented in the bounded recent transaction sample. */
  tradingVenues?: string[];
  pumpSwapPoolAddress?: string | null;
  pumpSwapQuoteMint?: string | null;
  pumpSwapBaseReserve?: string | null;
  pumpSwapQuoteReserve?: string | null;
}

export interface RiskAssessment {
  score: number | null;
  eligible: boolean;
  confidence: 'low' | 'medium' | 'high';
  coveragePct: number;
  scoringVersion: string;
  reasons: string[];
  blockers: string[];
  features: RiskFeatures;
}

const RULES = [
  { key: 'mintAuthorityRevoked', weight: 25, label: 'Mint authority is revoked', critical: true },
  { key: 'freezeAuthorityRevoked', weight: 20, label: 'Freeze authority is revoked', critical: true },
  { key: 'holderConcentrationPct', weight: 20, label: 'Holder concentration is within limits', critical: true },
  { key: 'creatorHistoryClear', weight: 15, label: 'Creator history has no known adverse signals', critical: false },
  { key: 'liquidityEvidenceVerified', weight: 10, label: 'Liquidity evidence is verified', critical: false },
  { key: 'tradingDistributionHealthy', weight: 10, label: 'Trading distribution appears healthy', critical: true }
] as const;

export function assessRisk(features: RiskFeatures): RiskAssessment {
  const reasons: string[] = [];
  const blockers: string[] = [];
  let score = 0;
  let knownWeight = 0;

  for (const rule of RULES) {
    const value = features[rule.key];
    if (value === null) {
      if (rule.critical) blockers.push(`Missing critical evidence: ${rule.label.toLowerCase()}`);
      continue;
    }
    knownWeight += rule.weight;
    let passed = false;
    if (rule.key === 'holderConcentrationPct') {
      const concentration = value as number;
      passed = Number.isFinite(concentration) && concentration >= 0 && concentration <= 35;
      if (!Number.isFinite(concentration) || concentration < 0 || concentration > 35) {
        blockers.push('Holder concentration is invalid or exceeds the 35% screening limit');
      }
    } else {
      passed = value === true;
      if (!passed && rule.critical) blockers.push(`Critical check failed: ${rule.label.toLowerCase()}`);
    }
    if (passed) {
      score += rule.weight;
      reasons.push(rule.label);
    } else if (!blockers.some((item) => item.toLowerCase().includes(rule.label.toLowerCase()))) {
      reasons.push(`Failed check: ${rule.label.toLowerCase()}`);
    }
  }

  const coveragePct = Math.round(knownWeight);
  const criticalKnown = features.mintAuthorityRevoked !== null
    && features.freezeAuthorityRevoked !== null
    && features.holderConcentrationPct !== null;
  const normalizedScore = Math.min(99, score);
  const eligible = criticalKnown && blockers.length === 0 && coveragePct >= 80
    && normalizedScore >= 70 && normalizedScore <= 99;
  const confidence = coveragePct >= 95 ? 'high' : coveragePct >= 80 ? 'medium' : 'low';

  return {
    score: criticalKnown ? normalizedScore : null,
    eligible,
    confidence,
    coveragePct,
    scoringVersion: SCORING_VERSION,
    reasons,
    blockers,
    features
  };
}
