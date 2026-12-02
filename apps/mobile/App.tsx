import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, SafeAreaView, StatusBar, StyleSheet, Text, View } from 'react-native';

type Launch = {
  mint: string;
  name: string;
  symbol: string;
  launchedAt: string;
  evidence?: {
    creatorHistory?: {
      priorLaunchesObserved: number | null;
      firstSeenAt: string | null;
      source: string | null;
      verdict: string;
    };
    tradingDistribution?: {
      healthy: boolean | null;
      sampleSize: number | null;
      uniqueTraders: number | null;
      topWalletSharePct: number | null;
      sampleWindow: string;
    };
  };
  risk: {
    level: 'unknown' | 'low' | 'medium' | 'high';
    score: number | null;
    scoreType: 'quality';
    confidence: 'low' | 'medium' | 'high';
    coveragePct: number;
    eligible: boolean;
    reasons: string[];
    blockers: string[];
  };
};

const API_URL = process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:3001';

export default function App() {
  const [launches, setLaunches] = useState<Launch[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const response = await fetch(`${API_URL}/v1/launches?limit=20`);
      if (!response.ok) throw new Error(`API returned HTTP ${response.status}`);
      const payload = await response.json() as { data: Launch[] };
      setLaunches(payload.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load qualified launches');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  return (
    <SafeAreaView style={styles.screen}>
      <StatusBar barStyle="light-content" />
      <View style={styles.header}>
        <Text style={styles.eyebrow}>SOLANA TOKEN MONITOR</Text>
        <Text style={styles.title}>RugGuard</Text>
        <Text style={styles.subtitle}>Only evidence-qualified launches. No unfiltered token feed.</Text>
      </View>
      <View style={styles.sectionHeader}>
        <View>
          <Text style={styles.sectionTitle}>Qualified picks</Text>
          <Text style={styles.sectionHint}>RugGuard quality score: 70–99/100</Text>
        </View>
        <Pressable onPress={() => void load()}><Text style={styles.refresh}>Refresh</Text></Pressable>
      </View>
      {loading ? <ActivityIndicator color="#8b9cff" style={styles.loader} /> : error ? (
        <View style={styles.notice}><Text style={styles.error}>{error}</Text><Text style={styles.hint}>Check the API URL and make sure the API is running.</Text></View>
      ) : (
        <FlatList
          data={launches}
          keyExtractor={(item) => item.mint}
          contentContainerStyle={styles.list}
          ListEmptyComponent={
            <View style={styles.notice}>
              <Text style={styles.emptyTitle}>No qualified picks yet</Text>
              <Text style={styles.hint}>RugGuard only displays tokens after critical checks are verified and the quality score reaches 70. It will not lower the standard just to fill the feed.</Text>
            </View>
          }
          renderItem={({ item }) => (
            <View style={styles.card}>
              <View style={styles.tokenRow}>
                <View><Text style={styles.tokenName}>{item.name}</Text><Text style={styles.symbol}>{item.symbol}</Text></View>
                <View style={styles.score}>
                  <Text style={styles.qualityLabel}>QUALITY</Text>
                  <Text style={styles.scoreText}>{item.risk.score}/100</Text>
                </View>
              </View>
              <Text style={styles.reason}>{item.risk.reasons.join(' · ')}</Text>
              <Text style={styles.coverage}>Evidence coverage: {item.risk.coveragePct}% · Confidence: {item.risk.confidence}</Text>
              <View style={styles.evidencePanel}>
                <Text style={styles.evidenceHeading}>CREATOR HISTORY</Text>
                <Text style={styles.evidenceText}>
                  Earlier launches observed (indexed only): {item.evidence?.creatorHistory?.priorLaunchesObserved ?? 'Unknown'} · First seen by RugGuard: {item.evidence?.creatorHistory?.firstSeenAt ? new Date(item.evidence.creatorHistory.firstSeenAt).toLocaleDateString() : 'Unknown'} · Rug outcome: not verified
                </Text>
                <Text style={styles.evidenceHeading}>TRADING DISTRIBUTION</Text>
                <Text style={styles.evidenceText}>
                  {item.evidence?.tradingDistribution?.healthy === true
                    ? 'No major wallet concentration detected'
                    : item.evidence?.tradingDistribution?.healthy === false
                      ? 'High wallet concentration detected' : 'Unknown / insufficient evidence'}
                  {' · '}
                  {item.evidence?.tradingDistribution?.sampleSize ?? 0} valid transactions · {item.evidence?.tradingDistribution?.uniqueTraders ?? 0} wallets
                </Text>
                {item.evidence?.tradingDistribution?.topWalletSharePct !== null
                  && item.evidence?.tradingDistribution?.topWalletSharePct !== undefined ? (
                  <Text style={styles.evidenceText}>
                    Largest wallet activity share: {item.evidence?.tradingDistribution?.topWalletSharePct}%
                  </Text>
                ) : null}
              </View>
              <Text style={styles.mint} numberOfLines={1}>{item.mint}</Text>
            </View>
          )}
        />
      )}
      <Text style={styles.disclaimer}>A quality score is not a probability or guarantee of being rug-free. Always verify independently.</Text>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#0b1020', paddingHorizontal: 20, paddingTop: 22 },
  header: { marginBottom: 30 },
  eyebrow: { color: '#8b9cff', fontSize: 11, letterSpacing: 2, fontWeight: '700' },
  title: { color: '#f8fafc', fontSize: 36, fontWeight: '800', marginTop: 8 },
  subtitle: { color: '#9ca3b5', fontSize: 14, marginTop: 6 },
  sectionHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 },
  sectionTitle: { color: '#f8fafc', fontSize: 18, fontWeight: '700' },
  sectionHint: { color: '#9ca3b5', fontSize: 11, marginTop: 4 },
  refresh: { color: '#a5b4fc', fontWeight: '600' },
  loader: { marginTop: 48 },
  list: { gap: 12, paddingBottom: 20 },
  card: { backgroundColor: '#151d31', borderColor: '#26324c', borderWidth: 1, borderRadius: 16, padding: 16 },
  tokenRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  tokenName: { color: '#f8fafc', fontSize: 16, fontWeight: '700' },
  symbol: { color: '#9ca3b5', marginTop: 3 },
  score: { alignItems: 'flex-end' },
  qualityLabel: { color: '#34d399', fontSize: 10, fontWeight: '800', letterSpacing: 1 },
  scoreText: { color: '#f8fafc', marginTop: 4, fontSize: 17, fontWeight: '800' },
  reason: { color: '#cbd5e1', marginTop: 14, fontSize: 13 },
  coverage: { color: '#9ca3b5', fontSize: 11, marginTop: 8 },
  evidencePanel: { backgroundColor: '#10182a', borderRadius: 10, padding: 10, marginTop: 12, gap: 5 },
  evidenceHeading: { color: '#8b9cff', fontSize: 9, fontWeight: '800', letterSpacing: 1, marginTop: 3 },
  evidenceText: { color: '#cbd5e1', fontSize: 11, lineHeight: 16 },
  mint: { color: '#64748b', fontSize: 10, marginTop: 12 },
  notice: { backgroundColor: '#151d31', borderRadius: 14, padding: 16 },
  error: { color: '#fda4af' },
  emptyTitle: { color: '#f8fafc', fontWeight: '700' },
  hint: { color: '#9ca3b5', marginTop: 8, lineHeight: 19 },
  disclaimer: { color: '#64748b', fontSize: 11, textAlign: 'center', paddingVertical: 14 }
});
