import React, { useState } from 'react';
import {
  View, Text, ScrollView, TouchableOpacity, TextInput, Alert, Image,
  ActivityIndicator, KeyboardAvoidingView, Platform, StyleSheet,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ChevronLeft, ImagePlus, X } from 'lucide-react-native';
import * as ImagePicker from 'expo-image-picker';
import { FEEDBACK_CATEGORIES, FEEDBACK_MESSAGE_MAX, type FeedbackCategory } from '@fittrack/core';
import { useTheme } from '../theme/useTheme';
import { Fonts } from '../theme/fonts';
import { sendFeedback } from '../services/feedback';

const CATEGORY_LABEL: Record<FeedbackCategory, string> = {
  bug: 'Bug', idea: 'Idea', other: 'Other',
};

// Send feedback (queue item 30): from Profile, or by shaking the phone.
// Screenshot is picked from the library (TestFlight testers already have
// annotated screenshots there); no auto-capture dependency.
export function FeedbackScreen({ navigation, route }: { navigation: any; route: any }) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const source = route?.params?.source === 'shake' ? 'shake' : 'profile';
  const originScreen: string | undefined = route?.params?.originScreen;

  const [category, setCategory] = useState<FeedbackCategory>('bug');
  const [message, setMessage] = useState('');
  const [screenshot, setScreenshot] = useState<
    { image: string; mediaType: 'image/jpeg' | 'image/png'; uri: string } | null
  >(null);
  const [sending, setSending] = useState(false);

  const pickScreenshot = async () => {
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) {
      Alert.alert('Photo access needed', 'Allow photo access to attach a screenshot, or send without one.');
      return;
    }
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: 'images', quality: 0.7, base64: true,
    });
    const asset = result.assets?.[0];
    if (result.canceled || !asset?.base64) return;
    setScreenshot({
      image: asset.base64,
      mediaType: asset.mimeType === 'image/png' ? 'image/png' : 'image/jpeg',
      uri: asset.uri,
    });
  };

  const send = async () => {
    if (!message.trim() || sending) return;
    setSending(true);
    try {
      await sendFeedback({
        category,
        message: message.trim(),
        source,
        screen: originScreen,
        screenshot: screenshot
          ? { image: screenshot.image, mediaType: screenshot.mediaType }
          : undefined,
      });
      Alert.alert('Thanks!', 'Your feedback was sent.', [
        { text: 'Done', onPress: () => navigation.goBack() },
      ]);
    } catch (err) {
      Alert.alert('Could not send', err instanceof Error ? err.message : 'Please try again.');
    } finally {
      setSending(false);
    }
  };

  return (
    <KeyboardAvoidingView
      style={{ flex: 1, backgroundColor: colors.canvas }}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      <ScrollView contentContainerStyle={{ paddingBottom: 40 }} keyboardShouldPersistTaps="handled">
        <View style={{ paddingTop: insets.top + 12, paddingHorizontal: 16 }}>
          <TouchableOpacity
            onPress={() => navigation.goBack()}
            accessibilityRole="button"
            accessibilityLabel="Back"
            style={[styles.backBtn, { backgroundColor: colors.surface }]}
          >
            <ChevronLeft size={19} color={colors.ink} />
          </TouchableOpacity>
        </View>

        <View style={{ paddingHorizontal: 24, marginTop: 16 }}>
          <Text style={{ fontFamily: Fonts.serif, fontSize: 26, color: colors.ink }}>
            Send feedback
          </Text>
          <Text style={{ fontFamily: Fonts.sans, fontSize: 13, lineHeight: 19, color: colors.mutedForeground, marginTop: 6 }}>
            Bugs, ideas, anything confusing. Your app version
            {originScreen ? ` and the ${originScreen} screen` : ''} are attached
            automatically — no health data is sent.
          </Text>
        </View>

        <View style={styles.chipRow}>
          {FEEDBACK_CATEGORIES.map((c) => {
            const active = category === c;
            return (
              <TouchableOpacity
                key={c}
                onPress={() => setCategory(c)}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                style={[styles.chip, {
                  backgroundColor: active ? colors.signal : colors.surface,
                  borderColor: active ? colors.signal : colors.hairline,
                }]}
              >
                <Text style={{
                  fontFamily: Fonts.sansSemiBold, fontSize: 13.5,
                  color: active ? colors.signalForeground : colors.ink,
                }}>
                  {CATEGORY_LABEL[c]}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>

        <View style={{ paddingHorizontal: 16 }}>
          <TextInput
            value={message}
            onChangeText={(t) => setMessage(t.slice(0, FEEDBACK_MESSAGE_MAX))}
            placeholder="What happened? What did you expect?"
            placeholderTextColor={colors.mutedForeground}
            multiline
            textAlignVertical="top"
            accessibilityLabel="Feedback message"
            style={[styles.input, { backgroundColor: colors.surface, color: colors.ink, borderColor: colors.hairline }]}
          />
          <Text style={{ fontFamily: Fonts.sans, fontSize: 11, color: colors.mutedForeground, textAlign: 'right', marginTop: 6 }}>
            {message.length}/{FEEDBACK_MESSAGE_MAX}
          </Text>

          {screenshot ? (
            <View style={[styles.shotRow, { backgroundColor: colors.surface, borderColor: colors.hairline }]}>
              <Image source={{ uri: screenshot.uri }} style={styles.thumb} />
              <Text style={{ flex: 1, fontFamily: Fonts.sans, fontSize: 13, color: colors.ink }}>
                Screenshot attached
              </Text>
              <TouchableOpacity
                onPress={() => setScreenshot(null)}
                accessibilityRole="button"
                accessibilityLabel="Remove screenshot"
                hitSlop={8}
              >
                <X size={18} color={colors.mutedStrong} />
              </TouchableOpacity>
            </View>
          ) : (
            <TouchableOpacity
              onPress={pickScreenshot}
              accessibilityRole="button"
              style={[styles.shotRow, { backgroundColor: colors.surface, borderColor: colors.hairline }]}
            >
              <ImagePlus size={18} color={colors.mutedStrong} />
              <Text style={{ fontFamily: Fonts.sansMedium, fontSize: 13.5, color: colors.ink }}>
                Attach a screenshot (optional)
              </Text>
            </TouchableOpacity>
          )}

          <TouchableOpacity
            onPress={send}
            disabled={!message.trim() || sending}
            accessibilityRole="button"
            style={[styles.sendBtn, {
              backgroundColor: colors.signal,
              opacity: !message.trim() || sending ? 0.5 : 1,
            }]}
          >
            {sending
              ? <ActivityIndicator size="small" color={colors.signalForeground} />
              : <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 15, color: colors.signalForeground }}>Send</Text>}
          </TouchableOpacity>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  backBtn: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  chipRow: { flexDirection: 'row', gap: 8, paddingHorizontal: 16, marginTop: 20, marginBottom: 14 },
  chip: { paddingHorizontal: 16, paddingVertical: 9, borderRadius: 99, borderWidth: 1 },
  input: { minHeight: 140, borderRadius: 14, borderWidth: 1, padding: 14, fontSize: 15, lineHeight: 21 },
  shotRow: {
    flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 14,
    borderRadius: 14, borderWidth: 1, padding: 14,
  },
  thumb: { width: 44, height: 44, borderRadius: 8 },
  sendBtn: { alignItems: 'center', borderRadius: 14, paddingVertical: 15, marginTop: 18 },
});
