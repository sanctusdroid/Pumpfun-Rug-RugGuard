import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, SafeAreaView, StatusBar, StyleSheet, Text, View } from 'react-native';

type Launch = {
  mint: string;
  name: string;
  symbol: string;
  launchedAt: string;
  risk: { level: 'unknown' | 'low' | 'medium' | 'high'; score: number | null; confidence: 'low' | 'medium' | 'high'; reasons: string[] };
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
      const response = await fetch(`${API_URL}/v1/launches`);
      if (!response.ok) throw new Error(`API returned HTTP ${response.status}`);
      const payload = await response.json() as { data: Launch[] };
      setLaunches(payload.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load launches');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const riskColor = (level: Launch['risk']['level']) => level === 'high' ? '#fb7185' : level === 'medium' ? '#fbbf24' : level === 'low' ? '#34d399' : '#a1a1aa';

  return (
    <SafeAreaView style={styles.screen}>
      <StatusBar barStyle="light-content" />
      <View style={styles.header}>
        <Text style={styles.eyebrow}>SOLANA TOKEN MONITOR</Text>
        <Text style={styles.title}>RugGuard</Text>
        <Text style={styles.subtitle}>Spot risk signals before you trade.</Text>
      </View>
      <View style={styles.sectionHeader}>
        <Text style={styles.sectionTitle}>Recent launches</Text>
        <Pressable onPress={() => void load()}><Text style={styles.refresh}>Refresh</Text></Pressable>
      </View>
      {loading ? <ActivityIndicator color="#8b9cff" style={styles.loader} /> : error ? (
        <View style={styles.notice}><Text style={styles.error}>{error}</Text><Text style={styles.hint}>Check the API URL and make sure the API is running.</Text></View>
      ) : (
        <FlatList
          data={launches}
          keyExtractor={(item) => item.mint}
          contentContainerStyle={styles.list}
          ListEmptyComponent={<Text style={styles.hint}>No launches yet.</Text>}
          renderItem={({ item }) => (
            <View style={styles.card}>
              <View style={styles.tokenRow}>
                <View><Text style={styles.tokenName}>{item.name}</Text><Text style={styles.symbol}>{item.symbol}</Text></View>
                <View style={styles.score}><Text style={[styles.risk, { color: riskColor(item.risk.level) }]}>{item.risk.level.toUpperCase()}</Text><Text style={styles.scoreText}>{item.risk.score === null ? 'Not scored' : `${item.risk.score}/100`}</Text></View>
              </View>
              <Text style={styles.reason}>{item.risk.reasons.join(' · ')}</Text>
              <Text style={styles.mint} numberOfLines={1}>{item.mint}</Text>
            </View>
          )}
        />
      )}
      <Text style={styles.disclaimer}>Risk signals are informational, not financial advice. No score guarantees safety.</Text>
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
  refresh: { color: '#a5b4fc', fontWeight: '600' },
  loader: { marginTop: 48 },
  list: { gap: 12, paddingBottom: 20 },
  card: { backgroundColor: '#151d31', borderColor: '#26324c', borderWidth: 1, borderRadius: 16, padding: 16 },
  tokenRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  tokenName: { color: '#f8fafc', fontSize: 16, fontWeight: '700' },
  symbol: { color: '#9ca3b5', marginTop: 3 },
  score: { alignItems: 'flex-end' },
  risk: { fontSize: 11, fontWeight: '800', letterSpacing: 1 },
  scoreText: { color: '#cbd5e1', marginTop: 4, fontSize: 12 },
  reason: { color: '#cbd5e1', marginTop: 14, fontSize: 13 },
  mint: { color: '#64748b', fontSize: 10, marginTop: 12 },
  notice: { backgroundColor: '#151d31', borderRadius: 14, padding: 16 },
  error: { color: '#fda4af' },
  hint: { color: '#9ca3b5', marginTop: 8 },
  disclaimer: { color: '#64748b', fontSize: 11, textAlign: 'center', paddingVertical: 14 }
});