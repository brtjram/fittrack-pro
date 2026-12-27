import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, ScrollView,
  Keyboard, Platform, Animated, ActivityIndicator, Alert,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  ArrowUp, ArrowUpRight, Sparkles, Check, ChevronDown, ChevronUp, ChevronLeft,
  Utensils, TrendingUp, Activity, CalendarDays, PencilLine, SquarePen,
} from 'lucide-react-native';
import { useTheme } from '../theme/useTheme';
import { Fonts } from '../theme/fonts';
import type { ThemeColors } from '../theme/colors';
import { Markdown } from '../components/Markdown';
import * as api from '../services/api';
import { getToken } from '../services/auth-storage';
import { analyticsHeaders, track } from '../services/analytics';
import type { AnalyticsSuggestion } from '@fittrack/core';

const API_BASE = __DEV__
  ? 'http://localhost:3000'
  : (process.env.EXPO_PUBLIC_API_URL ?? 'https://myfittrack.pro');

// `draft` only fills the box: planning replaces upcoming workouts, so it
// shouldn't happen on a single tap.
// `id` is what analytics records, never the text.
const SUGGESTED: Array<{ id: AnalyticsSuggestion; icon: typeof Utensils; label: string; draft?: string }> = [
  { id: 'plan_two_weeks', icon: CalendarDays, label: 'Plan my next two weeks', draft: 'Plan my workouts for this week and next. I can train on ' },
  { id: 'after_workout', icon: Utensils, label: 'What should I eat after a workout?' },
  { id: 'strength_plateau', icon: TrendingUp, label: 'How do I break a strength plateau?' },
  { id: 'train_hard_today', icon: Activity, label: 'Is today a good day to train hard?' },
];

const QUICK_REPLIES: Array<{ id: AnalyticsSuggestion; label: string }> = [
  { id: 'change_split', label: 'Change the split' },
  { id: 'adjust_pace', label: 'Adjust the pace' },
  { id: 'explain_numbers', label: 'Explain these numbers' },
];

const SPLIT_LABEL: Record<string, string> = {
  ppl: 'PPL', upper_lower: 'Upper/Lower', full_body: 'Full body', bro_split: 'Body part split',
};

const PLAN_MARKER = '<<<PLAN>>>';

interface PlanSummary {
  calories?: number;
  protein?: number;
  carbs?: number;
  fat?: number;
  split?: string;
  stepTarget?: number;
  applied?: string[];
  details?: string[];
}

interface Message {
  role: 'user' | 'assistant';
  content: string;
  plan?: PlanSummary | null;
}

function splitPlan(text: string): { display: string; plan: PlanSummary | null | undefined } {
  const idx = text.indexOf(PLAN_MARKER);
  if (idx === -1) return { display: text, plan: undefined };
  const display = text.slice(0, idx).replace(/\n$/, '');
  try {
    return { display, plan: JSON.parse(text.slice(idx + PLAN_MARKER.length)) };
  } catch {
    // Sentinel JSON hasn't fully arrived yet — keep showing prior plan state (undefined)
    return { display, plan: undefined };
  }
}

export function ChatScreen({ navigation }: { navigation: any }) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [restoring, setRestoring] = useState(true);
  const [clearing, setClearing] = useState(false);
  // Set by the first send, which wins over a conversation still being restored.
  const started = useRef(false);
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const scrollRef = useRef<ScrollView>(null);
  const inputRef = useRef<TextInput>(null);

  useEffect(() => {
    scrollRef.current?.scrollToEnd({ animated: true });
  }, [messages, loading]);

  // The composer works meanwhile, and if this fails the chat just starts empty.
  // Restored messages are text only: their plans were applied at the time.
  useEffect(() => {
    api.getCoachThread()
      .then((thread) => { if (!started.current) setMessages(thread); })
      .catch(() => {})
      .finally(() => setRestoring(false));
  }, []);

  // Reacts to the keyboard's own reported height instead of KeyboardAvoidingView's
  // measured on-screen position — that measurement can still be stale/zero when
  // this screen is reached mid-navigation-transition (e.g. from a dismissing
  // modal), which left the keyboard covering the input with no padding applied.
  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const showSub = Keyboard.addListener(showEvent, (e) => setKeyboardHeight(e.endCoordinates.height));
    const hideSub = Keyboard.addListener(hideEvent, () => setKeyboardHeight(0));
    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  const send = useCallback(async (text: string, source: 'typed' | 'suggestion' = 'typed') => {
    const trimmed = text.trim();
    if (!trimmed || loading || clearing) return;
    started.current = true;
    track('coach_message_sent', { source });

    const userMsg: Message = { role: 'user', content: trimmed };
    const next = [...messages, userMsg];
    setMessages([...next, { role: 'assistant', content: '' }]);
    setInput('');
    setLoading(true);

    try {
      const token = await getToken();
      const res = await fetch(`${API_BASE}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(await analyticsHeaders()),
        },
        body: JSON.stringify({ messages: next }),
      });

      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      let accumulated = '';
      const setFromAccumulated = () => {
        const { display, plan } = splitPlan(accumulated);
        setMessages([...next, { role: 'assistant', content: display, plan }]);
      };

      // Try streaming first; fall back to res.text() if body is unavailable (RN/Hermes limitation)
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          accumulated += decoder.decode(value, { stream: true });
          setFromAccumulated();
        }
      } else {
        accumulated = await res.text();
        setFromAccumulated();
      }
      // There is no Apply button: the server has already applied what's listed.
      if (splitPlan(accumulated).plan?.applied?.length) track('coach_plan_applied');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setMessages([...next, { role: 'assistant', content: `Sorry, something went wrong (${msg}). Please try again.` }]);
    } finally {
      setLoading(false);
    }
  }, [messages, loading, clearing]);

  const startNew = async () => {
    setClearing(true);
    try {
      await api.clearCoachThread();
      setMessages([]);
      track('coach_new_conversation');
    } catch (e) {
      Alert.alert('Could not start a new conversation', e instanceof Error ? e.message : 'Please try again.');
    } finally {
      setClearing(false);
    }
  };
  const confirmNew = () => Alert.alert('Start a new conversation?', 'This one will be deleted. Your coach still remembers the goals, preferences and injuries it has saved.', [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Start new', style: 'destructive', onPress: startNew },
  ]);

  const lastMessage = messages[messages.length - 1];
  const showQuickReplies = !loading && lastMessage?.role === 'assistant' && !!lastMessage.plan;
  const canSend = !!input.trim() && !loading && !clearing;

  return (
    <View
      style={{ flex: 1, backgroundColor: colors.canvas, paddingBottom: keyboardHeight }}
    >
      <View style={{ paddingTop: insets.top + 12, paddingHorizontal: 20, paddingBottom: 14, borderBottomWidth: 1, borderBottomColor: colors.hairline }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          {/* Coach is a pushed root-stack page (opened from the Ask Coach
              pill, Today card, or a profile drill-in), not a tab root, so
              it needs its own way back. */}
          <TouchableOpacity
            onPress={() => navigation.goBack()}
            accessibilityRole="button"
            accessibilityLabel="Back"
            hitSlop={8}
            style={{ width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surface }}
          >
            <ChevronLeft size={19} color={colors.ink} />
          </TouchableOpacity>
          <View style={{ flex: 1 }}>
            <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 16, color: colors.ink }}>Your coach</Text>
            <Text style={{ fontFamily: Fonts.sans, fontSize: 12, color: colors.mutedForeground, marginTop: 1 }}>
              Training and nutrition · not medical advice
            </Text>
          </View>
          {messages.length > 0 && (
            <TouchableOpacity
              onPress={confirmNew}
              disabled={loading || clearing}
              accessibilityRole="button"
              accessibilityLabel="New conversation"
              accessibilityState={{ disabled: loading || clearing, busy: clearing }}
              hitSlop={8}
              style={{ width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surface, opacity: loading || clearing ? 0.4 : 1 }}
            >
              <SquarePen size={16} color={colors.ink} />
            </TouchableOpacity>
          )}
        </View>
      </View>

      <ScrollView
        ref={scrollRef}
        style={{ flex: 1 }}
        contentContainerStyle={{ flexGrow: 1, paddingHorizontal: 20, paddingTop: 20 }}
        onContentSizeChange={() => scrollRef.current?.scrollToEnd({ animated: true })}
        keyboardShouldPersistTaps="handled"
      >
        {messages.length === 0 && restoring && (
          <View style={{ flex: 1, justifyContent: 'center' }}>
            <ActivityIndicator color={colors.mutedForeground} accessibilityLabel="Loading your conversation" />
          </View>
        )}
        {messages.length === 0 && !restoring && (
          <View style={{ flex: 1, justifyContent: 'center', paddingBottom: 12 }}>
            <View style={{ width: 56, height: 56, borderRadius: 28, backgroundColor: colors.signal, alignItems: 'center', justifyContent: 'center' }}>
              <Sparkles size={25} color={colors.signalForeground} strokeWidth={2.2} />
            </View>
            <Text style={{ fontFamily: Fonts.serif, fontSize: 32, lineHeight: 37, color: colors.ink, marginTop: 18 }}>
              What are we working on?
            </Text>
            <Text style={{ fontFamily: Fonts.sans, fontSize: 14.5, lineHeight: 22, color: colors.mutedStrong, marginTop: 8, marginBottom: 24 }}>
              Ask about training, food or recovery. I can also set your targets and put workouts on your schedule.
            </Text>
            <View style={{ gap: 9 }}>
              {SUGGESTED.map(({ id, icon: Icon, label, draft }) => (
                <TouchableOpacity
                  key={label}
                  onPress={() => {
                    track('coach_suggestion_tapped', { suggestion: id });
                    if (!draft) return send(label, 'suggestion');
                    setInput(draft);
                    inputRef.current?.focus();
                  }}
                  activeOpacity={0.7}
                  accessibilityRole="button"
                  accessibilityHint={draft ? 'Fills the message box so you can finish it' : 'Sends this question'}
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 13, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.hairline, borderRadius: 16, paddingHorizontal: 15, paddingVertical: 14 }}
                >
                  <Icon size={18} color={colors.signal} strokeWidth={2.1} />
                  <Text style={{ flex: 1, fontFamily: Fonts.sansMedium, fontSize: 14.5, color: colors.ink }}>{label}</Text>
                  {draft
                    ? <PencilLine size={15} color={colors.mutedForeground} />
                    : <ArrowUpRight size={15} color={colors.mutedForeground} />}
                </TouchableOpacity>
              ))}
            </View>
          </View>
        )}

        {messages.map((m, i) => (m.role === 'user' ? (
          <View key={i} style={{ alignSelf: 'flex-end', maxWidth: '84%', marginBottom: 22, backgroundColor: colors.signal, borderRadius: 20, borderBottomRightRadius: 6, paddingHorizontal: 16, paddingVertical: 11 }}>
            <Text selectable style={{ fontFamily: Fonts.sans, fontSize: 15, lineHeight: 22, color: colors.signalForeground }}>{m.content}</Text>
          </View>
        ) : (
          // No bubble: lists, tables and the plan card need the full width.
          <View key={i} style={{ marginBottom: 24, gap: 12 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
              <Sparkles size={14} color={colors.signal} strokeWidth={2.4} />
              <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 12.5, color: colors.mutedStrong }}>Coach</Text>
            </View>
            {!!m.content && <Markdown text={m.content} colors={colors} />}
            {loading && i === messages.length - 1 && <TypingDots color={colors.signal} />}
            {m.plan && <PlanCard colors={colors} plan={m.plan} />}
          </View>
        )))}

        {showQuickReplies && (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 7, marginBottom: 16 }}>
            {QUICK_REPLIES.map(({ id, label }) => (
              <TouchableOpacity
                key={id}
                onPress={() => {
                  track('coach_suggestion_tapped', { suggestion: id });
                  send(label, 'suggestion');
                }}
                accessibilityRole="button"
                style={{ borderRadius: 99, paddingHorizontal: 14, paddingVertical: 10, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.hairline }}
              >
                <Text style={{ fontFamily: Fonts.sansMedium, fontSize: 13, color: colors.ink }}>{label}</Text>
              </TouchableOpacity>
            ))}
          </View>
        )}

        <View style={{ height: 12 }} />
      </ScrollView>

      {/* The keyboard's height already includes the home indicator's. */}
      <View style={{ paddingHorizontal: 16, paddingTop: 8, paddingBottom: keyboardHeight > 0 ? 10 : Math.max(insets.bottom, 12) }}>
        <View style={{ flexDirection: 'row', alignItems: 'flex-end', gap: 8, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.trackMuted, borderRadius: 25, paddingLeft: 18, paddingRight: 5, paddingVertical: 5 }}>
          <TextInput
            ref={inputRef}
            value={input}
            onChangeText={setInput}
            placeholder="Ask your coach…"
            placeholderTextColor={colors.mutedForeground}
            multiline
            returnKeyType="send"
            onSubmitEditing={() => send(input)}
            editable={!loading}
            style={{ flex: 1, fontFamily: Fonts.sans, fontSize: 15, color: colors.ink, maxHeight: 120, paddingTop: 10, paddingBottom: 10 }}
          />
          <TouchableOpacity
            onPress={() => send(input)}
            disabled={!canSend}
            activeOpacity={0.85}
            accessibilityRole="button"
            accessibilityLabel="Send"
            accessibilityState={{ disabled: !canSend, busy: loading }}
            style={{
              width: 40,
              height: 40,
              borderRadius: 20,
              backgroundColor: canSend ? colors.signal : colors.surfaceInset,
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <ArrowUp size={19} color={canSend ? colors.signalForeground : colors.mutedForeground} strokeWidth={2.6} />
          </TouchableOpacity>
        </View>
      </View>
    </View>
  );
}

/** Shown until the reply is complete, under whatever text has arrived. */
function TypingDots({ color }: { color: string }) {
  const progress = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const loop = Animated.loop(Animated.timing(progress, { toValue: 1, duration: 1200, useNativeDriver: true }));
    loop.start();
    return () => loop.stop();
  }, [progress]);
  return (
    <View accessible accessibilityLabel="Your coach is replying" style={{ flexDirection: 'row', gap: 5, height: 20, alignItems: 'center' }}>
      {[0.2, 0.4, 0.6].map((peak) => (
        <Animated.View
          key={peak}
          style={{
            width: 7,
            height: 7,
            borderRadius: 4,
            backgroundColor: color,
            opacity: progress.interpolate({ inputRange: [0, peak, peak + 0.3, 1], outputRange: [0.25, 1, 0.25, 0.25] }),
          }}
        />
      ))}
    </View>
  );
}

function PlanCard({ colors, plan }: { colors: ThemeColors; plan: PlanSummary }) {
  const hasNutrition = typeof plan.calories === 'number';
  // Lighter-weight than a pre-apply preview: changes still apply immediately
  // (consistent with how every other auto-apply surface in the app works),
  // but the exact detail — which dates got which workouts, the reasoning
  // behind a nutrition change — is one tap away right here instead of hidden.
  const [expanded, setExpanded] = useState(false);
  return (
    <View style={{ backgroundColor: colors.surface, borderRadius: 16, borderWidth: 1, borderColor: colors.hairline, overflow: 'hidden' }}>
      <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 10, letterSpacing: 1, color: colors.progress, textTransform: 'uppercase', padding: 14, paddingBottom: 0 }}>
        Plan
      </Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', marginTop: 12 }}>
        {hasNutrition && (
          <>
            <PlanStat colors={colors} label="Calories" value={`${Math.round(plan.calories!).toLocaleString()}`} />
            {typeof plan.protein === 'number' && <PlanStat colors={colors} label="Protein" value={`${Math.round(plan.protein)} g`} />}
            {typeof plan.carbs === 'number' && <PlanStat colors={colors} label="Carbs" value={`${Math.round(plan.carbs)} g`} />}
            {typeof plan.fat === 'number' && <PlanStat colors={colors} label="Fat" value={`${Math.round(plan.fat)} g`} />}
          </>
        )}
        {plan.split && <PlanStat colors={colors} label="Training" value={SPLIT_LABEL[plan.split] ?? plan.split} />}
        {typeof plan.stepTarget === 'number' && <PlanStat colors={colors} label="Steps" value={plan.stepTarget.toLocaleString()} />}
      </View>
      {/* Built from exactly which tools succeeded server-side (see api/chat's
          succeededToolResults) — never shown for a tool that was only attempted,
          so this can't claim a change applied when it actually failed. */}
      {!!plan.applied?.length && (
        <View style={{ borderTopWidth: 1, borderTopColor: colors.hairline, marginTop: 4 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7, paddingHorizontal: 14, paddingTop: 12, paddingBottom: plan.details?.length ? 6 : 14 }}>
            <Check size={13} color={colors.progress} strokeWidth={3} />
            <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 11.5, color: colors.progress, flex: 1 }}>
              Applied · {plan.applied.join(' & ')} updated
            </Text>
          </View>
          {!!plan.details?.length && (
            <>
              <TouchableOpacity
                onPress={() => setExpanded((v) => !v)}
                activeOpacity={0.7}
                style={{ flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 14, paddingBottom: 12 }}
              >
                <Text style={{ fontFamily: Fonts.sansMedium, fontSize: 11, color: colors.mutedForeground }}>
                  {expanded ? 'Hide details' : 'See exactly what changed'}
                </Text>
                {expanded
                  ? <ChevronUp size={12} color={colors.mutedForeground} />
                  : <ChevronDown size={12} color={colors.mutedForeground} />}
              </TouchableOpacity>
              {expanded && (
                <View style={{ paddingHorizontal: 14, paddingBottom: 14, gap: 10 }}>
                  {plan.details.map((detail, i) => (
                    <Markdown key={i} text={detail} colors={colors} small />
                  ))}
                </View>
              )}
            </>
          )}
        </View>
      )}
    </View>
  );
}

function PlanStat({ colors, label, value }: { colors: ThemeColors; label: string; value: string }) {
  return (
    <View style={{ width: '50%', paddingHorizontal: 14, paddingBottom: 12 }}>
      <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 9, letterSpacing: 0.7, color: colors.mutedForeground, textTransform: 'uppercase' }}>{label}</Text>
      <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 15, color: colors.ink, marginTop: 4 }}>{value}</Text>
    </View>
  );
}
