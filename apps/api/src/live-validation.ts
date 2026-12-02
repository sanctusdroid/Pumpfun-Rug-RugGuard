import 'dotenv/config';
import { assessRisk } from './risk.js';
import {
  collectSolanaRiskFeatures,
  collectTradingDistributionEvidence,
  SolanaEvidenceRpc
} from './solana-evidence.js';

const PUMP_PROGRAM_ID = process.env.PUMP_PROGRAM_ID || '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const PUMPSWAP_PROGRAM_ID = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<void> {
  const endpoint = process.env.SOLANA_RPC_HTTP_URL || 'https://api.mainnet-beta.solana.com';
  const mint = argument('--mint');
  const bondingCurve = argument('--bonding-curve');
  if (!mint || !ADDRESS.test(mint) || !bondingCurve || !ADDRESS.test(bondingCurve)) {
    throw new Error('Usage: npm run validate:solana -- --mint <MINT_ADDRESS> --bonding-curve <CURVE_ADDRESS>');
  }

  const rpc = new SolanaEvidenceRpc(endpoint);
  const slot = await rpc.call<number>('getSlot', [{ commitment: 'confirmed' }]);
  if (typeof slot !== 'number' || !Number.isSafeInteger(slot) || slot <= 0) {
    throw new Error('Solana RPC did not return a valid confirmed slot; check endpoint/network availability.');
  }

  const [pumpProgram, pumpSwapProgram] = await Promise.all([
    rpc.call<{ owner?: string; executable?: boolean }>('getAccountInfo', [
      PUMP_PROGRAM_ID, { encoding: 'base64', commitment: 'confirmed' }
    ]),
    rpc.call<{ owner?: string; executable?: boolean }>('getAccountInfo', [
      PUMPSWAP_PROGRAM_ID, { encoding: 'base64', commitment: 'confirmed' }
    ])
  ]);
  if (!pumpProgram?.executable || !pumpSwapProgram?.executable) {
    throw new Error('Could not verify both Pump.fun and PumpSwap program accounts as executable on this RPC.');
  }

  const features = await collectSolanaRiskFeatures(rpc, {
    mint, bondingCurve, programId: PUMP_PROGRAM_ID
  });
  const trading = await collectTradingDistributionEvidence(rpc, {
    mint, bondingCurve, programId: PUMP_PROGRAM_ID
  });
  features.tradingDistributionHealthy = trading.healthy;
  features.tradingSampleSize = trading.sampleSize;
  features.tradingUniqueTraders = trading.uniqueTraders;
  features.tradingTopWalletSharePct = trading.topWalletSharePct;

  const assessment = assessRisk(features);
  process.stdout.write(JSON.stringify({
    validation: 'live-mainnet-read-only',
    commitment: 'confirmed',
    slot,
    programs: {
      pumpFun: { id: PUMP_PROGRAM_ID, executable: pumpProgram.executable },
      pumpSwap: { id: PUMPSWAP_PROGRAM_ID, executable: pumpSwapProgram.executable }
    },
    token: { mint, bondingCurve },
    evidence: features,
    tradingSample: trading,
    assessment: {
      score: assessment.score,
      eligible: assessment.eligible,
      confidence: assessment.confidence,
      coveragePct: assessment.coveragePct,
      blockers: assessment.blockers
    },
    interpretation: 'A successful RPC smoke test validates connectivity and decoders for this mint only. Unknown evidence remains unknown; the quality score is not a rug-free probability or guarantee.'
  }, null, 2) + '\n');
}

main().catch((error: unknown) => {
  process.stderr.write((error instanceof Error ? error.message : 'Live Solana validation failed') + '\n');
  process.exitCode = 1;
});
