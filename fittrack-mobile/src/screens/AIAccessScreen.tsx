import React, { useCallback, useEffect, useState } from 'react';
import { View, Text, ScrollView, TouchableOpacity, ActivityIndicator, StyleSheet, Alert, Share } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ChevronLeft, Share as ShareIcon } from 'lucide-react-native';
import { useTheme } from '../theme/useTheme';
import { Fonts } from '../theme/fonts';
import { PillButton, SectionLabel } from '../components/ui';
import * as api from '../services/api';
import type { McpTokenInfo } from '../services/api';

const formatDay = (iso: string) =>
  new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

export function AIAccessScreen({ navigation }: { navigation: any }) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  // undefined = not known yet, null = no token
  const [info, setInfo] = useState<McpTokenInfo | null | undefined>();
  const [loadFailed, setLoadFailed] = useState(false);
  // Only ever held here: leaving the screen is what makes it "shown once".
  const [newToken, setNewToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoadFailed(false);
    try {
      setInfo(await api.getMcpToken());
    } catch {
      setLoadFailed(true);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const generate = async () => {
    setBusy(true);
    try {
      setNewToken(await api.createMcpToken());
      await load();
    } catch (e) {
      Alert.alert('Could not create a token', e instanceof Error ? e.message : 'Please try again.');
    } finally {
      setBusy(false);
    }
  };

  const revoke = async () => {
    setBusy(true);
    try {
      await api.revokeMcpToken();
      setNewToken(null);
      setInfo(null);
    } catch (e) {
      Alert.alert('Could not revoke the token', e instanceof Error ? e.message : 'It may still work. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  const confirmReplace = () => Alert.alert('Replace token?', 'Anything using the current token loses access until you give it the new one.', [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Replace', style: 'destructive', onPress: generate },
  ]);
  const confirmRevoke = () => Alert.alert('Revoke access?', 'Anything using this token stops being able to read your data right away.', [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Revoke', style: 'destructive', onPress: revoke },
  ]);

  // The share sheet includes Copy, so this needs no clipboard module (and no
  // new native build).
  const share = (message: string) => { Share.share({ message }).catch(() => {}); };

  const body = { fontFamily: Fonts.sans, fontSize: 12.5, lineHeight: 18, color: colors.mutedForeground };
  const copyBox = (value: string, label: string) => (
    <View style={[styles.copyBox, { backgroundColor: colors.surfaceInset }]}>
      <Text selectable style={{ flex: 1, fontFamily: 'Menlo', fontSize: 12, lineHeight: 17, color: colors.ink }}>{value}</Text>
      <TouchableOpacity onPress={() => share(value)} hitSlop={10} accessibilityRole="button" accessibilityLabel={label}>
        <ShareIcon size={16} color={colors.signal} />
      </TouchableOpacity>
    </View>
  );

  return (
    <View style={{ flex: 1, backgroundColor: colors.canvas }}>
      <View style={[styles.topBar, { paddingTop: insets.top + 12 }]}>
        <TouchableOpacity
          onPress={() => navigation.goBack()}
          style={[styles.circleBtn, { backgroundColor: colors.surface }]}
          accessibilityRole="button"
          accessibilityLabel="Back"
        >
          <ChevronLeft size={19} color={colors.ink} />
        </TouchableOpacity>
        <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 14, color: colors.ink, flex: 1, marginLeft: 12 }}>AI access</Text>
      </View>

      <ScrollView contentContainerStyle={{ padding: 16, gap: 16, paddingBottom: 40 }}>
        <View>
          <Text style={{ fontFamily: Fonts.serif, fontSize: 22, lineHeight: 27, color: colors.ink }}>Let your AI assistant read your FitTrack data</Text>
          <Text style={[body, { marginTop: 8 }]}>
            Works with assistants that support MCP servers and access tokens. They can read your plan, weight, food totals,
            workouts, habits and calorie deficit. They can't change anything, and they never see your photos, notes or email.
          </Text>
        </View>

        <View style={[styles.card, { backgroundColor: colors.surface }]}>
          <SectionLabel colors={colors}>Server address</SectionLabel>
          {copyBox(api.MCP_SERVER_URL, 'Copy or share server address')}
        </View>

        <View style={[styles.card, { backgroundColor: colors.surface }]}>
          <SectionLabel colors={colors}>Access token</SectionLabel>
          {newToken && (
            <>
              {copyBox(newToken, 'Copy or share token')}
              <Text style={[body, { color: colors.signalText }]}>
                Copy it now. You won't be able to see it again after leaving this page. Anyone who has it can read this data, so treat it like a password.
              </Text>
            </>
          )}

          {loadFailed ? (
            <>
              <Text style={body}>Couldn't check your token.</Text>
              <PillButton colors={colors} tone="ghost" label="Try again" onPress={load} />
            </>
          ) : info === undefined ? (
            <ActivityIndicator color={colors.signal} />
          ) : info === null ? (
            <>
              <Text style={body}>No token yet, so nothing can read your data this way.</Text>
              <PillButton colors={colors} label={busy ? 'Creating…' : 'Create token'} onPress={generate} disabled={busy} />
            </>
          ) : (
            <>
              <Text style={body}>
                Created {formatDay(info.createdAt)} · {info.lastUsedAt ? `last used ${formatDay(info.lastUsedAt)}` : 'not used yet'}
                {'\n'}Days follow {info.timezone.replace(/_/g, ' ')} time. Replace the token if you move.
              </Text>
              <PillButton colors={colors} tone="ghost" label="Replace token" onPress={confirmReplace} disabled={busy} />
              <TouchableOpacity onPress={confirmRevoke} disabled={busy} style={styles.revokeBtn} accessibilityRole="button">
                <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 13.5, color: colors.danger, opacity: busy ? 0.5 : 1 }}>Revoke access</Text>
              </TouchableOpacity>
            </>
          )}
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  topBar: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 20, paddingBottom: 4, gap: 10 },
  circleBtn: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  card: { borderRadius: 18, padding: 18, gap: 14 },
  copyBox: { flexDirection: 'row', alignItems: 'center', gap: 12, borderRadius: 12, padding: 13 },
  revokeBtn: { alignItems: 'center', paddingVertical: 8 },
});
