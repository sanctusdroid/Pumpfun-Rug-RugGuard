import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, SafeAreaView, StatusBar, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import * as Notifications from 'expo-notifications';

type Launch = { mint: string; name: string; symbol: string; risk: { score: number | null; confidence: string; coveragePct: number; reasons: string[] }; evidence?: { creatorHistory?: { priorLaunchesObserved: number | null }; tradingDistribution?: { sampleSize: number | null } } };
type Watch = { mint: string; name: string; symbol: string; score: number | null; eligible: boolean; confidence: string; blockers: string[] };
type Notice = { id: string; mint: string; eventType: string; title: string; body: string; deliveryStatus: string; createdAt: string };
type Preferences = { enabled: boolean; scoreChanges: boolean; eligibilityLost: boolean; criticalRisks: boolean };
type Session = { accessToken: string; refreshToken: string; email: string };
const API_URL = process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:3001';

export default function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [register, setRegister] = useState(false);
  const [picks, setPicks] = useState<Launch[]>([]);
  const [watchlist, setWatchlist] = useState<Watch[]>([]);
  const [notices, setNotices] = useState<Notice[]>([]);
  const [prefs, setPrefs] = useState<Preferences>({ enabled: true, scoreChanges: true, eligibilityLost: true, criticalRisks: true });
  const [tab, setTab] = useState<'picks' | 'watchlist' | 'alerts'>('picks');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [pushStatus, setPushStatus] = useState('');

  const persistSession = useCallback(async (value: Session | null) => {
    setSession(value);
    if (value) {
      await SecureStore.setItemAsync('rugguard_access_token', value.accessToken);
      await SecureStore.setItemAsync('rugguard_refresh_token', value.refreshToken);
      await SecureStore.setItemAsync('rugguard_email', value.email);
    } else {
      await SecureStore.deleteItemAsync('rugguard_access_token');
      await SecureStore.deleteItemAsync('rugguard_refresh_token');
      await SecureStore.deleteItemAsync('rugguard_email');
    }
  }, []);

  const api = useCallback(async (path: string, init: RequestInit = {}) => {
    if (!session) throw new Error('Sign in to continue.');
    const send = (accessToken: string) => fetch(API_URL + path, {
      ...init, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + accessToken }
    });
    let response = await send(session.accessToken);
    if (response.status === 401) {
      const refreshed = await fetch(API_URL + '/v1/auth/refresh', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refreshToken: session.refreshToken })
      });
      if (!refreshed.ok) { await persistSession(null); throw new Error('Session expired. Please sign in again.'); }
      const body = await refreshed.json() as { accessToken: string; refreshToken: string; user: { email: string } };
      const next = { accessToken: body.accessToken, refreshToken: body.refreshToken, email: body.user.email };
      await persistSession(next);
      response = await send(next.accessToken);
    }
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { error?: string };
      throw new Error(body.error ?? 'API returned HTTP ' + response.status);
    }
    return response.status === 204 ? null : response.json();
  }, [session, persistSession]);

  const load = useCallback(async () => {
    if (!session) return;
    setLoading(true); setError('');
    try {
      const [feed, saved, alerts, settings] = await Promise.all([
        fetch(API_URL + '/v1/launches?limit=20').then(async (r) => { if (!r.ok) throw new Error('Could not load qualified picks'); return r.json(); }),
        api('/v1/watchlist'), api('/v1/notifications'), api('/v1/notification-preferences')
      ]);
      setPicks(feed.data); setWatchlist(saved.data); setNotices(alerts.data); setPrefs(settings.data);
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not load RugGuard'); }
    finally { setLoading(false); }
  }, [api, session]);

  useEffect(() => {
    let active = true;
    void (async () => {
      const accessToken = await SecureStore.getItemAsync('rugguard_access_token');
      const refreshToken = await SecureStore.getItemAsync('rugguard_refresh_token');
      const savedEmail = await SecureStore.getItemAsync('rugguard_email');
      if (active && accessToken && refreshToken) setSession({ accessToken, refreshToken, email: savedEmail ?? '' });
      else if (active) setLoading(false);
    })();
    return () => { active = false; };
  }, []);
  useEffect(() => { if (session) void load(); }, [session, load]);

  const authenticate = async () => {
    setLoading(true); setError('');
    try {
      const response = await fetch(API_URL + (register ? '/v1/auth/register' : '/v1/auth/login'), {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password })
      });
      const body = await response.json() as { error?: string; accessToken?: string; refreshToken?: string; user?: { email: string } };
      if (!response.ok || !body.accessToken || !body.refreshToken) throw new Error(body.error ?? 'Authentication failed');
      await persistSession({ accessToken: body.accessToken, refreshToken: body.refreshToken, email: body.user?.email ?? email });
    } catch (err) { setError(err instanceof Error ? err.message : 'Authentication failed'); }
    finally { setLoading(false); }
  };

  const changeWatch = async (mint: string, saved: boolean) => {
    try {
      await api(saved ? '/v1/watchlist/' + mint : '/v1/watchlist', {
        method: saved ? 'DELETE' : 'POST', body: saved ? undefined : JSON.stringify({ mint })
      });
      await load();
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not update watchlist'); }
  };
  const changePref = async (key: keyof Preferences, value: boolean) => {
    setPrefs((old) => ({ ...old, [key]: value }));
    try { const result = await api('/v1/notification-preferences', { method: 'PATCH', body: JSON.stringify({ [key]: value }) }); setPrefs(result.data); }
    catch (err) { setError(err instanceof Error ? err.message : 'Could not update settings'); }
  };
  const enablePush = async () => {
    try {
      const permission = await Notifications.getPermissionsAsync();
      const granted = permission.granted || (await Notifications.requestPermissionsAsync()).granted;
      if (!granted) { setPushStatus('Notification permission was not granted.'); return; }
      if (process.env.EXPO_OS === 'android') await Notifications.setNotificationChannelAsync('default', { name: 'RugGuard alerts', importance: Notifications.AndroidImportance.HIGH });
      const projectId = process.env.EXPO_PUBLIC_EAS_PROJECT_ID;
      const token = await Notifications.getExpoPushTokenAsync(projectId ? { projectId } : undefined);
      await api('/v1/push-devices', { method: 'POST', body: JSON.stringify({ expoPushToken: token.data }) });
      await SecureStore.setItemAsync('rugguard_expo_push_token', token.data);
      setPushStatus('Push notifications registered on this device.');
    } catch (err) { setPushStatus(err instanceof Error ? err.message : 'Could not enable push notifications'); }
  };
  const signOut = async () => {
    try {
      const deviceToken = await SecureStore.getItemAsync('rugguard_expo_push_token');
      if (deviceToken) await api('/v1/push-devices', { method: 'DELETE', body: JSON.stringify({ expoPushToken: deviceToken }) });
      await SecureStore.deleteItemAsync('rugguard_expo_push_token');
    } catch { /* token cleanup is best effort */ }
    try { await fetch(API_URL + '/v1/auth/logout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refreshToken: session?.refreshToken }) }); } catch { /* continue local sign-out */ }
    await persistSession(null); setWatchlist([]); setNotices([]);
  };

  if (!session) return (
    <SafeAreaView style={styles.screen}>
      <StatusBar barStyle="light-content" />
      <View style={styles.header}><Text style={styles.eyebrow}>SOLANA TOKEN MONITOR</Text><Text style={styles.title}>RugGuard</Text><Text style={styles.subtitle}>Free account · Evidence-qualified token monitoring</Text></View>
      <View style={styles.panel}>
        <Text style={styles.sectionTitle}>{register ? 'Create free account' : 'Sign in'}</Text>
        <TextInput autoCapitalize="none" keyboardType="email-address" placeholder="Email" placeholderTextColor="#718096" value={email} onChangeText={setEmail} style={styles.input} />
        <TextInput secureTextEntry placeholder="Password (12+ characters)" placeholderTextColor="#718096" value={password} onChangeText={setPassword} style={styles.input} />
        {error ? <Text style={styles.error}>{error}</Text> : null}
        <Pressable style={styles.primary} onPress={() => void authenticate()}><Text style={styles.buttonText}>{register ? 'Create account' : 'Sign in'}</Text></Pressable>
        <Pressable onPress={() => { setRegister(!register); setError(''); }}><Text style={styles.link}>{register ? 'Already registered? Sign in' : 'Create a free account'}</Text></Pressable>
      </View>
      <Text style={styles.disclaimer}>Quality scores are not probabilities or guarantees of being rug-free.</Text>
    </SafeAreaView>
  );

  return (
    <SafeAreaView style={styles.screen}>
      <StatusBar barStyle="light-content" />
      <View style={styles.header}>
        <View style={styles.headerRow}><View><Text style={styles.eyebrow}>SOLANA TOKEN MONITOR</Text><Text style={styles.title}>RugGuard</Text></View><Pressable onPress={() => void signOut()}><Text style={styles.link}>Sign out</Text></Pressable></View>
        <Text style={styles.subtitle}>{session.email} · Free account</Text>
      </View>
      <View style={styles.tabs}>{(['picks', 'watchlist', 'alerts'] as const).map((name) => <Pressable key={name} onPress={() => setTab(name)} style={[styles.tab, tab === name && styles.activeTab]}><Text style={styles.tabText}>{name === 'picks' ? 'Qualified picks' : name === 'watchlist' ? 'Watchlist' : 'Alerts'}</Text></Pressable>)}</View>
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {loading ? <ActivityIndicator color="#8b9cff" style={styles.loader} /> : tab === 'picks' ? (
        <FlatList data={picks} keyExtractor={(item) => item.mint} contentContainerStyle={styles.list}
          ListEmptyComponent={<View style={styles.panel}><Text style={styles.tokenName}>No qualified picks yet</Text><Text style={styles.hint}>RugGuard will not lower its evidence standard just to fill the feed.</Text></View>}
          renderItem={({ item }) => {
            const saved = watchlist.some((w) => w.mint === item.mint);
            return <View style={styles.card}>
              <View style={styles.row}><View style={{ flex: 1 }}><Text style={styles.tokenName}>{item.name}</Text><Text style={styles.muted}>{item.symbol}</Text></View><Text style={styles.score}>{item.risk.score}/100</Text></View>
              <Text style={styles.reason}>{item.risk.reasons.join(' · ')}</Text>
              <Text style={styles.muted}>Coverage {item.risk.coveragePct}% · {item.risk.confidence} confidence</Text>
              <Text style={styles.muted}>Creator launches observed: {item.evidence?.creatorHistory?.priorLaunchesObserved ?? 'Unknown'} · Trading sample: {item.evidence?.tradingDistribution?.sampleSize ?? 'Unknown'}</Text>
              <Pressable style={saved ? styles.secondary : styles.primary} onPress={() => void changeWatch(item.mint, saved)}><Text style={styles.buttonText}>{saved ? 'Remove from watchlist' : '＋ Add to watchlist'}</Text></Pressable>
              <Text style={styles.mint}>{item.mint}</Text>
            </View>;
          }} />
      ) : tab === 'watchlist' ? (
        <FlatList data={watchlist} keyExtractor={(item) => item.mint} contentContainerStyle={styles.list}
          ListEmptyComponent={<View style={styles.panel}><Text style={styles.tokenName}>Your watchlist is empty</Text><Text style={styles.hint}>Save tokens from Qualified picks to track their later risk assessments.</Text></View>}
          renderItem={({ item }) => <View style={styles.card}><View style={styles.row}><View style={{ flex: 1 }}><Text style={styles.tokenName}>{item.name}</Text><Text style={styles.muted}>{item.symbol}</Text></View><Text style={styles.score}>{item.score ?? '—'}/100</Text></View><Text style={styles.muted}>{item.eligible ? 'Still qualified' : 'Not currently qualified'} · {item.confidence ?? 'unknown'} confidence</Text>{item.blockers?.length ? <Text style={styles.error}>{item.blockers.join(' · ')}</Text> : null}<Pressable style={styles.secondary} onPress={() => void changeWatch(item.mint, true)}><Text style={styles.buttonText}>Remove</Text></Pressable><Text style={styles.mint}>{item.mint}</Text></View>} />
      ) : (
        <FlatList data={notices} keyExtractor={(item) => item.id} contentContainerStyle={styles.list}
          ListHeaderComponent={<View style={styles.panel}><Text style={styles.sectionTitle}>Notification settings</Text>
            {([['enabled', 'Push alerts'], ['scoreChanges', 'Score / evidence updates'], ['eligibilityLost', 'Token loses qualification'], ['criticalRisks', 'New critical risk evidence']] as [keyof Preferences, string][]).map(([key, label]) => <View key={key} style={styles.setting}><Text style={styles.muted}>{label}</Text><Switch value={prefs[key]} onValueChange={(value) => void changePref(key, value)} /></View>)}
            <Pressable style={styles.primary} onPress={() => void enablePush()}><Text style={styles.buttonText}>Enable push on this device</Text></Pressable>
            {pushStatus ? <Text style={styles.hint}>{pushStatus}</Text> : null}
            <Text style={styles.hint}>Expo acceptance means submitted to the push service, not confirmed displayed on your device.</Text>
          </View>}
          ListEmptyComponent={<View style={styles.panel}><Text style={styles.tokenName}>No alerts yet</Text><Text style={styles.hint}>Changes to watched token assessments will appear here.</Text></View>}
          renderItem={({ item }) => <View style={styles.card}><Text style={styles.tokenName}>{item.title}</Text><Text style={styles.reason}>{item.body}</Text><Text style={styles.muted}>{item.eventType.replaceAll('_', ' ')} · {item.deliveryStatus} · {new Date(item.createdAt).toLocaleString()}</Text><Text style={styles.mint}>{item.mint}</Text></View>} />
      )}
      <Text style={styles.disclaimer}>A quality score is not a rug-free probability or guarantee. Verify independently.</Text>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#0b1020', paddingHorizontal: 20, paddingTop: 22 },
  header: { marginBottom: 18 }, headerRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  eyebrow: { color: '#8b9cff', fontSize: 11, letterSpacing: 2, fontWeight: '700' }, title: { color: '#f8fafc', fontSize: 34, fontWeight: '800', marginTop: 7 },
  subtitle: { color: '#9ca3b5', fontSize: 12, marginTop: 6 }, tabs: { flexDirection: 'row', gap: 7, marginBottom: 12 },
  tab: { flex: 1, paddingVertical: 10, borderRadius: 9, backgroundColor: '#151d31', alignItems: 'center' }, activeTab: { backgroundColor: '#303d67' },
  tabText: { color: '#e2e8f0', fontSize: 11, fontWeight: '700' }, loader: { marginTop: 42 }, list: { gap: 11, paddingBottom: 16 },
  panel: { backgroundColor: '#151d31', borderRadius: 14, padding: 16, marginBottom: 10 }, card: { backgroundColor: '#151d31', borderColor: '#26324c', borderWidth: 1, borderRadius: 15, padding: 15, gap: 8 },
  sectionTitle: { color: '#f8fafc', fontSize: 18, fontWeight: '700', marginBottom: 12 }, row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  tokenName: { color: '#f8fafc', fontSize: 15, fontWeight: '700' }, muted: { color: '#9ca3b5', fontSize: 11 }, score: { color: '#f8fafc', fontSize: 16, fontWeight: '800' },
  reason: { color: '#cbd5e1', fontSize: 12 }, mint: { color: '#64748b', fontSize: 9 }, primary: { backgroundColor: '#4858a8', borderRadius: 9, padding: 11, alignItems: 'center', marginTop: 5 },
  secondary: { backgroundColor: '#34415d', borderRadius: 9, padding: 10, alignItems: 'center' }, buttonText: { color: '#f8fafc', fontWeight: '700', fontSize: 12 },
  input: { backgroundColor: '#0b1020', borderColor: '#34415d', borderWidth: 1, borderRadius: 9, color: '#f8fafc', padding: 12, marginBottom: 10 },
  link: { color: '#a5b4fc', fontSize: 12, fontWeight: '600', marginTop: 14 }, error: { color: '#fda4af', fontSize: 11, marginVertical: 5 },
  hint: { color: '#9ca3b5', fontSize: 11, lineHeight: 17, marginTop: 8 }, setting: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 6 },
  disclaimer: { color: '#64748b', fontSize: 10, textAlign: 'center', paddingVertical: 10 }
});
