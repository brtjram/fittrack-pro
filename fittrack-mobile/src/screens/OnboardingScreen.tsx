// Guided first-run setup (queue item 31). Shown after sign-in only when the
// account has no FitnessProfile yet or a previous run was left unfinished —
// see decideOnboarding in @fittrack/core. Every step can be skipped (that
// step's defaults apply), progress is saved on the phone after each change
// so an abandoned run resumes where it stopped, and nothing is written to
// the server until the plan step saves the profile through the existing
// profile API and generates the first week through the existing generator.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, ScrollView, ActivityIndicator,
  KeyboardAvoidingView, Platform,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  ChevronLeft, Check, Flame, Dumbbell, Sparkles, Heart, Bell, Target,
  Utensils, CalendarDays, Footprints,
} from 'lucide-react-native';
import { useTheme } from '../theme/useTheme';
import { Fonts } from '../theme/fonts';
import { PillButton, SegmentedControl } from '../components/ui';
import * as api from '../services/api';
import { track } from '../services/analytics';
import { saveOnboardingState } from '../services/onboarding';
import { requestHealthKitPermissions, setHealthKitEnabled } from '../services/healthkit';
import { requestNotificationPermissions } from '../services/notifications';
import type {
  ActivityLevel, EquipmentAccess, ExperienceLevel, MacroTargets,
  OnboardingDraft, OnboardingErrors, OnboardingGoal, OnboardingState, OnboardingStep, UserProfile,
  WorkoutSession,
} from '@fittrack/core';
import {
  DEFAULT_ONBOARDING_DRAFT, ONBOARDING_STEPS, adjustMacrosForCalories,
  buildOnboardingProfile, calculateMacroTargets, calculateTDEE,
  derivedTargetWeightLbs, nextOnboardingStep,
  previousOnboardingStep, splitForDays, validateOnboardingStats,
  validateOnboardingTargets,
} from '@fittrack/core';

const GOAL_OPTIONS: { value: OnboardingGoal; label: string; desc: string; icon: any }[] = [
  { value: 'fat_loss', label: 'Lose fat', desc: 'A steady deficit that protects muscle', icon: Flame },
  { value: 'muscle', label: 'Build muscle', desc: 'A small surplus and progressive training', icon: Dumbbell },
  { value: 'marathon', label: 'Train for a marathon', desc: 'Your coach builds the run block around your life', icon: Footprints },
  { value: 'general', label: 'General fitness', desc: 'Get stronger and feel better, no extremes', icon: Heart },
];

const ACTIVITY_OPTIONS: { value: ActivityLevel; label: string; desc: string }[] = [
  { value: 'sedentary', label: 'Sedentary', desc: 'Desk job, little walking' },
  { value: 'light', label: 'Light', desc: 'On your feet some of the day' },
  { value: 'moderate', label: 'Moderate', desc: 'Active job or regular walks' },
  { value: 'active', label: 'Active', desc: 'Physical job, training most days' },
  { value: 'very_active', label: 'Very active', desc: 'Athlete-level daily load' },
];

const EQUIPMENT_OPTIONS: { value: EquipmentAccess; label: string; desc: string }[] = [
  { value: 'full_gym', label: 'Full gym', desc: 'Barbells, cables, machines — everything' },
  { value: 'dumbbells', label: 'Dumbbells', desc: 'Adjustable or a rack at home' },
  { value: 'bodyweight', label: 'Bodyweight', desc: 'No equipment, anywhere' },
  { value: 'minimal', label: 'Minimal', desc: 'Bands and whatever is around' },
];

const EXPERIENCE_OPTIONS: { value: ExperienceLevel; label: string; desc: string }[] = [
  { value: 'beginner', label: 'Beginner', desc: 'New to lifting, or back after a break' },
  { value: 'intermediate', label: 'Intermediate', desc: 'Training consistently for a year or more' },
  { value: 'advanced', label: 'Advanced', desc: 'Years in, chasing small gains' },
];

const SPLIT_LABEL: Record<string, string> = {
  full_body: 'Full body', upper_lower: 'Upper / Lower',
  bro_split: 'Body part split', ppl: 'Push / Pull / Legs',
};

const STEP_TITLES: Record<OnboardingStep, string> = {
  welcome: 'Welcome to FitTrack Pro',
  goal: 'What are you training for?',
  stats: 'A few basics',
  training: 'How do you want to train?',
  nutrition: 'Your daily targets',
  plan: 'Your first week',
  permissions: 'Stay in sync',
  done: "You're all set",
};

const num = (s: string) => {
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : NaN;
};
const cmToFtIn = (cm: number) => {
  const totalIn = cm / 2.54;
  return { ft: Math.floor(totalIn / 12), inch: Math.round(totalIn % 12) };
};

export function OnboardingScreen({
  user,
  initialState,
  onFinished,
  onSkipped,
}: {
  user: { id: string; name: string };
  initialState: OnboardingState | null;
  onFinished: (destination: 'today' | 'coach') => void;
  onSkipped: () => void;
}) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [step, setStep] = useState<OnboardingStep>(initialState?.step ?? 'welcome');
  const [draft, setDraft] = useState<OnboardingDraft>(initialState?.draft ?? DEFAULT_ONBOARDING_DRAFT);
  const [errors, setErrors] = useState<OnboardingErrors>({});
  const [targetTouched, setTargetTouched] = useState(
    () => !!initialState && initialState.draft.targetWeightLbs
      !== derivedTargetWeightLbs(initialState.draft.goal, initialState.draft.weightLbs),
  );

  // Text fields for the numeric steps, seeded from the draft. The draft only
  // takes values that parse, so a half-typed field never poisons resume.
  const seedFtIn = cmToFtIn(draft.heightCm);
  const [fields, setFields] = useState({
    age: String(draft.age),
    heightFt: String(seedFtIn.ft),
    heightIn: String(seedFtIn.inch),
    weight: String(draft.weightLbs),
    targetWeight: String(draft.targetWeightLbs),
  });
  const [targetFields, setTargetFields] = useState<Record<keyof MacroTargets, string> | null>(null);

  const [planStatus, setPlanStatus] = useState<'idle' | 'saving' | 'generating' | 'done' | 'save_error' | 'generate_error'>(
    draft.planGenerated ? 'done' : 'idle',
  );
  const [planSessions, setPlanSessions] = useState<WorkoutSession[]>([]);
  const [healthState, setHealthState] = useState<'idle' | 'asking' | 'granted' | 'declined'>('idle');
  const [notifState, setNotifState] = useState<'idle' | 'asking' | 'granted' | 'declined'>('idle');
  const planAttempted = useRef(false);
  const completedFired = useRef(false);
  const exited = useRef(false);
  const lastStepFired = useRef<OnboardingStep | null>(null);

  const firstName = user.name?.trim().split(' ')[0];

  // Funnel: started once for a fresh run (a resumed run already counted),
  // then one step event each time a step becomes visible.
  useEffect(() => {
    if (!initialState) track('onboarding_started');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (lastStepFired.current === step) return;
    lastStepFired.current = step;
    track('onboarding_step', { step });
    if (step === 'done' && !completedFired.current) {
      completedFired.current = true;
      track('onboarding_completed');
    }
  }, [step]);

  // Persist progress after every change so killing the app mid-flow resumes
  // here. The done step persists as completed.
  useEffect(() => {
    if (exited.current) return;
    void saveOnboardingState(user.id, {
      status: step === 'done' ? 'completed' : 'in_progress',
      step,
      draft,
    });
  }, [user.id, step, draft]);

  const patch = useCallback((p: Partial<OnboardingDraft>) => {
    setDraft((d) => ({ ...d, ...p }));
  }, []);

  // The profile the current answers would save, for target math. The
  // override is stripped so computed targets are always the formula's.
  const profileLike = useMemo<UserProfile>(() => ({
    ...(buildOnboardingProfile(draft, user.name) as UserProfile),
    nutritionTargetOverride: null,
    createdAt: '', updatedAt: '',
  }), [draft, user.name]);
  const computedTargets = useMemo(() => calculateMacroTargets(profileLike), [profileLike]);
  const maintenance = useMemo(() => calculateTDEE(profileLike), [profileLike]);

  // Seed the editable target fields when the nutrition step is reached.
  useEffect(() => {
    if (step !== 'nutrition') return;
    const base = draft.targetsEdited && draft.editedTargets ? draft.editedTargets : computedTargets;
    setTargetFields({
      calories: String(base.calories), protein: String(base.protein),
      carbs: String(base.carbs), fat: String(base.fat),
    });
    // Only on entering the step, not on every recompute while editing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  const currentTargets: MacroTargets | null = targetFields
    ? {
      calories: num(targetFields.calories), protein: num(targetFields.protein),
      carbs: num(targetFields.carbs), fat: num(targetFields.fat),
    }
    : null;

  const statsCandidate = useCallback((): OnboardingDraft => ({
    ...draft,
    age: num(fields.age),
    heightCm: (num(fields.heightFt) * 12 + num(fields.heightIn)) * 2.54,
    weightLbs: num(fields.weight),
    targetWeightLbs: num(fields.targetWeight),
  }), [draft, fields]);

  const goNext = useCallback(() => {
    setErrors({});
    setStep((s) => nextOnboardingStep(s));
  }, []);

  const skipStep = useCallback(() => {
    // Skipping a step applies that step's defaults, it does not exit setup.
    setErrors({});
    if (step === 'goal') patch({ goal: DEFAULT_ONBOARDING_DRAFT.goal, goalDetail: '' });
    if (step === 'stats') {
      patch({
        age: DEFAULT_ONBOARDING_DRAFT.age, gender: DEFAULT_ONBOARDING_DRAFT.gender,
        heightCm: DEFAULT_ONBOARDING_DRAFT.heightCm,
        weightLbs: DEFAULT_ONBOARDING_DRAFT.weightLbs,
        targetWeightLbs: derivedTargetWeightLbs(draft.goal, DEFAULT_ONBOARDING_DRAFT.weightLbs),
        activityLevel: DEFAULT_ONBOARDING_DRAFT.activityLevel,
      });
      const ftIn = cmToFtIn(DEFAULT_ONBOARDING_DRAFT.heightCm);
      setFields({
        age: String(DEFAULT_ONBOARDING_DRAFT.age), heightFt: String(ftIn.ft),
        heightIn: String(ftIn.inch), weight: String(DEFAULT_ONBOARDING_DRAFT.weightLbs),
        targetWeight: String(derivedTargetWeightLbs(draft.goal, DEFAULT_ONBOARDING_DRAFT.weightLbs)),
      });
    }
    if (step === 'training') {
      patch({
        daysPerWeek: DEFAULT_ONBOARDING_DRAFT.daysPerWeek,
        equipment: DEFAULT_ONBOARDING_DRAFT.equipment,
        experienceLevel: DEFAULT_ONBOARDING_DRAFT.experienceLevel,
      });
    }
    if (step === 'nutrition') patch({ targetsEdited: false, editedTargets: null });
    goNext();
  }, [step, draft.goal, patch, goNext]);

  const exitSetup = useCallback(async () => {
    exited.current = true;
    track('onboarding_skipped', { at_step: step });
    await saveOnboardingState(user.id, { status: 'skipped', step, draft });
    onSkipped();
  }, [step, draft, user.id, onSkipped]);

  const continueFrom = useCallback(() => {
    if (step === 'stats') {
      const candidate = statsCandidate();
      const errs = validateOnboardingStats(candidate);
      if (Object.keys(errs).length > 0) { setErrors(errs); return; }
      patch({
        age: candidate.age, heightCm: candidate.heightCm,
        weightLbs: candidate.weightLbs, targetWeightLbs: candidate.targetWeightLbs,
      });
    }
    if (step === 'nutrition' && currentTargets) {
      const errs = validateOnboardingTargets(currentTargets);
      if (Object.keys(errs).length > 0) { setErrors(errs); return; }
      const edited = (Object.keys(computedTargets) as (keyof MacroTargets)[])
        .some((k) => Math.round(currentTargets[k]) !== computedTargets[k]);
      patch({
        targetsEdited: edited,
        editedTargets: edited
          ? {
            calories: Math.round(currentTargets.calories),
            protein: Math.round(currentTargets.protein),
            carbs: Math.round(currentTargets.carbs),
            fat: Math.round(currentTargets.fat),
          }
          : null,
      });
    }
    goNext();
  }, [step, statsCandidate, currentTargets, computedTargets, patch, goNext]);

  // Plan step: save the profile, then generate the first week with the
  // existing generator. A save failure blocks (retry); a generation failure
  // does not — Train can generate later, and setup should not dead-end.
  const runPlan = useCallback(async () => {
    setPlanStatus('saving');
    try {
      await api.saveUserProfile(buildOnboardingProfile(draft, user.name));
    } catch {
      setPlanStatus('save_error');
      return;
    }
    if (draft.planGenerated) { setPlanStatus('done'); return; }
    setPlanStatus('generating');
    try {
      const sessions = await api.generateWeekWorkouts();
      if (sessions.length === 0) throw new Error('no sessions');
      setPlanSessions([...sessions].sort((a, b) => a.date.localeCompare(b.date)));
      patch({ planGenerated: true });
      setPlanStatus('done');
    } catch {
      setPlanStatus('generate_error');
    }
  }, [draft, user.name, patch]);

  useEffect(() => {
    if (step !== 'plan' || planAttempted.current) return;
    planAttempted.current = true;
    if (draft.planGenerated) {
      // Resumed after the plan was made: show what is already scheduled.
      const today = new Date().toISOString().slice(0, 10);
      api.getRecentWorkouts(30)
        .then((all) => setPlanSessions(
          all.filter((s) => s.date >= today).sort((a, b) => a.date.localeCompare(b.date)),
        ))
        .catch(() => {});
      return;
    }
    void runPlan();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  const connectHealth = useCallback(async () => {
    setHealthState('asking');
    try {
      const granted = await requestHealthKitPermissions();
      if (granted) await setHealthKitEnabled(true);
      setHealthState(granted ? 'granted' : 'declined');
    } catch {
      setHealthState('declined');
    }
  }, []);

  const enableNotifications = useCallback(async () => {
    setNotifState('asking');
    try {
      const granted = await requestNotificationPermissions();
      setNotifState(granted ? 'granted' : 'declined');
    } catch {
      setNotifState('declined');
    }
  }, []);

  const stepIndex = ONBOARDING_STEPS.indexOf(step);
  const progressSteps = ONBOARDING_STEPS.length - 1; // done is the finish line
  // Only the plan step gates Continue (profile must save first). Other steps
  // validate on tap so the user sees what to fix instead of a dead button.
  const canContinue = step !== 'plan'
    || planStatus === 'done' || planStatus === 'generate_error';
  const showSkipStep = ['goal', 'stats', 'training', 'nutrition'].includes(step);
  const showExit = stepIndex < ONBOARDING_STEPS.indexOf('plan');

  const optionCard = (
    selected: boolean,
    onPress: () => void,
    label: string,
    desc: string,
    Icon?: any,
  ) => (
    <TouchableOpacity
      key={label}
      onPress={onPress}
      style={[
        styles.optionCard,
        {
          backgroundColor: selected ? 'rgba(201,232,74,.09)' : colors.surface,
          borderColor: selected ? colors.progress : colors.hairline,
        },
      ]}
    >
      {Icon ? <Icon size={20} color={selected ? colors.progress : colors.mutedForeground} /> : null}
      <View style={{ flex: 1 }}>
        <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 14.5, color: colors.ink }}>{label}</Text>
        <Text style={{ fontFamily: Fonts.sans, fontSize: 12, lineHeight: 17, color: colors.mutedForeground, marginTop: 2 }}>{desc}</Text>
      </View>
      <View style={[
        styles.radio,
        { borderColor: selected ? colors.progress : colors.faint, backgroundColor: selected ? colors.progress : 'transparent' },
      ]}>
        {selected && <Check size={12} color={colors.canvas} strokeWidth={3} />}
      </View>
    </TouchableOpacity>
  );

  const numberField = (
    label: string,
    value: string,
    onChange: (v: string) => void,
    suffix?: string,
    error?: string,
  ) => (
    <View style={{ flex: 1 }}>
      <Text style={styles.fieldLabel(colors)}>{label}</Text>
      <View style={[styles.inputRow, { backgroundColor: colors.surfaceInset }]}>
        <TextInput
          style={[styles.input, { color: colors.ink }]}
          value={value}
          onChangeText={(v) => onChange(v.replace(/[^0-9.]/g, ''))}
          keyboardType="decimal-pad"
          placeholderTextColor={colors.mutedForeground}
        />
        {suffix ? <Text style={{ fontFamily: Fonts.sans, fontSize: 12, color: colors.mutedForeground }}>{suffix}</Text> : null}
      </View>
      {error ? <Text style={[styles.errorText, { color: colors.danger }]}>{error}</Text> : null}
    </View>
  );

  const goalLabel = GOAL_OPTIONS.find((g) => g.value === draft.goal)?.label ?? 'General fitness';
  const finalTargets = draft.targetsEdited && draft.editedTargets ? draft.editedTargets : computedTargets;

  return (
    <KeyboardAvoidingView
      style={{ flex: 1, backgroundColor: colors.canvas }}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <View style={[styles.topBar, { paddingTop: insets.top + 12 }]}>
        {stepIndex > 0 && step !== 'done' ? (
          <TouchableOpacity
            onPress={() => { setErrors({}); setStep(previousOnboardingStep(step)); }}
            style={[styles.circleBtn, { backgroundColor: colors.surface }]}
          >
            <ChevronLeft size={19} color={colors.ink} />
          </TouchableOpacity>
        ) : (
          <View style={styles.circleBtn} />
        )}
        <View style={{ flex: 1, marginHorizontal: 12 }}>
          <View style={[styles.progressTrack, { backgroundColor: colors.trackMuted }]}>
            <View style={[
              styles.progressFill,
              { backgroundColor: colors.progress, width: `${Math.min(100, (stepIndex / progressSteps) * 100)}%` },
            ]} />
          </View>
        </View>
        {showExit ? (
          <TouchableOpacity onPress={() => void exitSetup()} hitSlop={8}>
            <Text style={{ fontFamily: Fonts.sansMedium, fontSize: 12.5, color: colors.mutedForeground }}>Skip setup</Text>
          </TouchableOpacity>
        ) : (
          <View style={{ width: 62 }} />
        )}
      </View>

      <ScrollView contentContainerStyle={{ padding: 20, paddingBottom: 24, gap: 16 }} keyboardShouldPersistTaps="handled">
        <Text style={{ fontFamily: Fonts.serif, fontSize: 27, lineHeight: 32, color: colors.ink }}>
          {step === 'welcome' && firstName ? `Welcome, ${firstName}` : STEP_TITLES[step]}
        </Text>

        {step === 'welcome' && (
          <>
            <Text style={styles.body(colors)}>
              Two minutes of setup and FitTrack builds your first week of training,
              your daily nutrition targets, and a coach who knows your goal.
            </Text>
            {[
              { icon: Target, text: 'Pick a goal — fat loss, muscle, marathon, or general fitness' },
              { icon: Utensils, text: 'Get calorie and macro targets from your stats, editable' },
              { icon: CalendarDays, text: 'Your first week of workouts, scheduled for you' },
              { icon: Sparkles, text: 'A coach who adjusts the plan as you log and train' },
            ].map(({ icon: Icon, text }) => (
              <View key={text} style={[styles.card, { backgroundColor: colors.surface, flexDirection: 'row', gap: 12, alignItems: 'center' }]}>
                <Icon size={19} color={colors.signal} />
                <Text style={{ flex: 1, fontFamily: Fonts.sans, fontSize: 13.5, lineHeight: 19, color: colors.ink }}>{text}</Text>
              </View>
            ))}
            <Text style={[styles.body(colors), { fontSize: 12.5 }]}>
              Every step can be skipped, and you can change any of this later in Profile.
            </Text>
          </>
        )}

        {step === 'goal' && (
          <>
            {GOAL_OPTIONS.map((g) => optionCard(
              draft.goal === g.value,
              () => {
                patch({ goal: g.value });
                if (!targetTouched) {
                  setFields((f) => ({
                    ...f,
                    targetWeight: String(derivedTargetWeightLbs(g.value, num(f.weight) || draft.weightLbs)),
                  }));
                }
              },
              g.label, g.desc, g.icon,
            ))}
            <View>
              <Text style={styles.fieldLabel(colors)}>Anything specific? (optional)</Text>
              <TextInput
                style={[styles.goalInput, { backgroundColor: colors.surfaceInset, color: colors.ink }]}
                value={draft.goalDetail}
                onChangeText={(v) => patch({ goalDetail: v.slice(0, 280) })}
                placeholder={draft.goal === 'marathon'
                  ? 'e.g. "Chicago marathon in October, first one"'
                  : 'e.g. "Down 20 lb by summer, keep my strength"'}
                placeholderTextColor={colors.mutedForeground}
                multiline
              />
              <Text style={[styles.body(colors), { fontSize: 12, marginTop: 6 }]}>
                Your coach reads this and builds around it.
              </Text>
            </View>
          </>
        )}

        {step === 'stats' && (
          <>
            <Text style={styles.body(colors)}>
              These set your calorie math. Nothing here is shared, and you can edit it any time.
            </Text>
            <View>
              <Text style={styles.fieldLabel(colors)}>Sex (for the calorie formula)</Text>
              <SegmentedControl
                colors={colors}
                value={draft.gender}
                onChange={(v: 'male' | 'female') => patch({ gender: v })}
                options={[
                  { value: 'male' as const, label: 'Male' },
                  { value: 'female' as const, label: 'Female' },
                ]}
              />
            </View>
            <View style={{ flexDirection: 'row', gap: 12 }}>
              {numberField('Age', fields.age, (v) => setFields((f) => ({ ...f, age: v })), 'yrs', errors.age)}
              {numberField('Height ft', fields.heightFt, (v) => setFields((f) => ({ ...f, heightFt: v })), 'ft', errors.heightCm)}
              {numberField('Height in', fields.heightIn, (v) => setFields((f) => ({ ...f, heightIn: v })), 'in')}
            </View>
            <View style={{ flexDirection: 'row', gap: 12 }}>
              {numberField('Current weight', fields.weight, (v) => {
                setFields((f) => ({
                  ...f,
                  weight: v,
                  targetWeight: targetTouched
                    ? f.targetWeight
                    : String(derivedTargetWeightLbs(draft.goal, num(v) || draft.weightLbs)),
                }));
              }, 'lb', errors.weightLbs)}
              {numberField('Target weight', fields.targetWeight, (v) => {
                setTargetTouched(true);
                setFields((f) => ({ ...f, targetWeight: v }));
              }, 'lb', errors.targetWeightLbs)}
            </View>
            <View>
              <Text style={styles.fieldLabel(colors)}>Daily activity (outside training)</Text>
              <View style={{ gap: 10 }}>
                {ACTIVITY_OPTIONS.map((a) => optionCard(
                  draft.activityLevel === a.value,
                  () => patch({ activityLevel: a.value }),
                  a.label, a.desc,
                ))}
              </View>
            </View>
          </>
        )}

        {step === 'training' && (
          <>
            <View>
              <Text style={styles.fieldLabel(colors)}>Days a week you can train</Text>
              <View style={{ flexDirection: 'row', gap: 8 }}>
                {[2, 3, 4, 5, 6].map((d) => (
                  <TouchableOpacity
                    key={d}
                    onPress={() => patch({ daysPerWeek: d })}
                    style={[
                      styles.dayChip,
                      { backgroundColor: draft.daysPerWeek === d ? colors.ink : colors.surfaceInset },
                    ]}
                  >
                    <Text style={{
                      fontFamily: Fonts.sansSemiBold, fontSize: 15,
                      color: draft.daysPerWeek === d ? colors.canvas : colors.mutedForeground,
                    }}>{d}</Text>
                  </TouchableOpacity>
                ))}
              </View>
              <Text style={[styles.body(colors), { fontSize: 12.5, marginTop: 8 }]}>
                That maps to a {SPLIT_LABEL[splitForDays(draft.daysPerWeek)]} split
                {draft.goal === 'marathon' ? ' for strength alongside your runs' : ''}.
                Change the split or the exact days later in Profile.
              </Text>
            </View>
            <View>
              <Text style={styles.fieldLabel(colors)}>Equipment</Text>
              <View style={{ gap: 10 }}>
                {EQUIPMENT_OPTIONS.map((e) => optionCard(
                  draft.equipment === e.value,
                  () => patch({ equipment: e.value }),
                  e.label, e.desc,
                ))}
              </View>
            </View>
            <View>
              <Text style={styles.fieldLabel(colors)}>Experience</Text>
              <View style={{ gap: 10 }}>
                {EXPERIENCE_OPTIONS.map((e) => optionCard(
                  draft.experienceLevel === e.value,
                  () => patch({ experienceLevel: e.value }),
                  e.label, e.desc,
                ))}
              </View>
            </View>
          </>
        )}

        {step === 'nutrition' && targetFields && (
          <>
            <Text style={styles.body(colors)}>
              {draft.goal === 'fat_loss' && `Your maintenance is about ${maintenance.toLocaleString()} kcal. This target is a steady deficit below it, with protein high enough to protect muscle.`}
              {draft.goal === 'muscle' && `Your maintenance is about ${maintenance.toLocaleString()} kcal. This target is a small surplus above it to fuel growth.`}
              {draft.goal === 'marathon' && `Your maintenance is about ${maintenance.toLocaleString()} kcal. Start here — your coach will raise this for long-run weeks once your block is built.`}
              {draft.goal === 'general' && `Your maintenance is about ${maintenance.toLocaleString()} kcal, and this target holds you there while training does the work.`}
            </Text>
            <View style={[styles.card, { backgroundColor: colors.surface, alignItems: 'center', paddingVertical: 22 }]}>
              <Text style={{ fontFamily: Fonts.serif, fontSize: 40, color: colors.ink }}>
                {num(targetFields.calories) ? Math.round(num(targetFields.calories)).toLocaleString() : '—'}
              </Text>
              <Text style={{ fontFamily: Fonts.sansMedium, fontSize: 11, letterSpacing: 1, textTransform: 'uppercase', color: colors.mutedForeground, marginTop: 2 }}>
                kcal / day
              </Text>
            </View>
            <View style={{ flexDirection: 'row', gap: 12 }}>
              {numberField('Calories', targetFields.calories, (v) => {
                const cal = num(v);
                setTargetFields((t) => {
                  if (!t) return t;
                  if (!Number.isFinite(cal) || cal <= 0) return { ...t, calories: v };
                  const adjusted = adjustMacrosForCalories(computedTargets, Math.round(cal));
                  return {
                    calories: v, protein: String(adjusted.protein),
                    carbs: String(adjusted.carbs), fat: String(adjusted.fat),
                  };
                });
              }, 'kcal', errors.calories)}
              {numberField('Protein', targetFields.protein, (v) => setTargetFields((t) => t && ({ ...t, protein: v })), 'g', errors.protein)}
            </View>
            <View style={{ flexDirection: 'row', gap: 12 }}>
              {numberField('Carbs', targetFields.carbs, (v) => setTargetFields((t) => t && ({ ...t, carbs: v })), 'g', errors.carbs)}
              {numberField('Fat', targetFields.fat, (v) => setTargetFields((t) => t && ({ ...t, fat: v })), 'g', errors.fat)}
            </View>
            <Text style={[styles.body(colors), { fontSize: 12.5 }]}>
              Edit anything — or leave the computed numbers and they will keep
              tracking your weight as it changes. Your coach can adjust them too.
            </Text>
          </>
        )}

        {step === 'plan' && (
          <>
            {(planStatus === 'saving' || planStatus === 'generating') && (
              <View style={[styles.card, { backgroundColor: colors.surface, alignItems: 'center', paddingVertical: 28, gap: 12 }]}>
                <ActivityIndicator size="large" color={colors.signal} />
                <Text style={styles.body(colors)}>
                  {planStatus === 'saving' ? 'Saving your profile…' : 'Building your first week…'}
                </Text>
              </View>
            )}
            {planStatus === 'save_error' && (
              <View style={[styles.card, { backgroundColor: colors.surface, gap: 12 }]}>
                <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 14, color: colors.ink }}>
                  We could not save your profile
                </Text>
                <Text style={styles.body(colors)}>
                  Check your connection and try again — your answers are kept on this phone either way.
                </Text>
                <PillButton label="Try again" colors={colors} onPress={() => void runPlan()} />
              </View>
            )}
            {planStatus === 'generate_error' && (
              <View style={[styles.card, { backgroundColor: colors.surface, gap: 8 }]}>
                <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 14, color: colors.ink }}>
                  Profile saved. The first week did not generate.
                </Text>
                <Text style={styles.body(colors)}>
                  No problem — open Train after setup and generate it there, or ask your coach to schedule it.
                </Text>
              </View>
            )}
            {planStatus === 'done' && (
              <>
                <Text style={styles.body(colors)}>
                  {SPLIT_LABEL[splitForDays(draft.daysPerWeek)]}, {draft.daysPerWeek} days a week.
                  {draft.goal === 'marathon'
                    ? ' This is your strength baseline — your coach will layer the running block on top.'
                    : ' Start light, form first; loads build as you log.'}
                </Text>
                <View style={[styles.card, { backgroundColor: colors.surface, padding: 0, overflow: 'hidden' }]}>
                  {planSessions.length === 0 ? (
                    <Text style={[styles.body(colors), { padding: 16 }]}>
                      Your week is scheduled — see it in Train.
                    </Text>
                  ) : planSessions.map((s, i) => (
                    <View
                      key={s.sessionId}
                      style={[
                        styles.planRow,
                        i > 0 && { borderTopWidth: 1, borderTopColor: colors.hairline },
                      ]}
                    >
                      <Text style={{ width: 76, fontFamily: Fonts.sansSemiBold, fontSize: 11.5, color: colors.mutedForeground }}>
                        {new Date(`${s.date}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}
                      </Text>
                      <View style={{ flex: 1 }}>
                        <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 13.5, color: colors.ink }}>{s.name}</Text>
                        <Text style={{ fontFamily: Fonts.sans, fontSize: 11.5, color: colors.mutedForeground, marginTop: 2 }}>
                          {s.exercises.length} exercises
                        </Text>
                      </View>
                    </View>
                  ))}
                </View>
              </>
            )}
            <View style={[styles.card, { backgroundColor: 'rgba(245,145,72,.10)', gap: 8 }]}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <Sparkles size={17} color={colors.signal} />
                <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 14, color: colors.ink }}>Meet your coach</Text>
              </View>
              <Text style={styles.body(colors)}>
                {draft.goal === 'marathon'
                  ? 'Your coach already has your marathon goal. Open chat after setup and it will turn it into a running block, weekly targets and adjustments as you progress.'
                  : `Your coach knows your goal (${goalLabel.toLowerCase()}), your targets and your first week. Ask it anything, or let it adjust the plan when life gets in the way.`}
              </Text>
            </View>
          </>
        )}

        {step === 'permissions' && (
          <>
            <Text style={styles.body(colors)}>
              Optional, and changeable any time in Profile. Nothing is shared with anyone.
            </Text>
            {Platform.OS === 'ios' ? (
              <View style={[styles.card, { backgroundColor: colors.surface, gap: 10 }]}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                  <Heart size={19} color={colors.danger2} />
                  <Text style={{ flex: 1, fontFamily: Fonts.sansSemiBold, fontSize: 14.5, color: colors.ink }}>Apple Health</Text>
                  {healthState === 'granted' && <Check size={18} color={colors.progress} strokeWidth={3} />}
                </View>
                <Text style={styles.body(colors)}>
                  Sync steps, workouts, weight and sleep automatically, and write your logged food back.
                </Text>
                {healthState !== 'granted' && (
                  <PillButton
                    label={healthState === 'asking' ? 'Asking…' : healthState === 'declined' ? 'Try again' : 'Connect Apple Health'}
                    colors={colors}
                    disabled={healthState === 'asking'}
                    onPress={() => void connectHealth()}
                  />
                )}
                {healthState === 'declined' && (
                  <Text style={[styles.body(colors), { fontSize: 12 }]}>
                    Not connected — you can turn this on later in Profile → Apple Health.
                  </Text>
                )}
              </View>
            ) : (
              <View style={[styles.card, { backgroundColor: colors.surface, gap: 10 }]}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                  <Heart size={19} color={colors.danger2} />
                  <Text style={{ flex: 1, fontFamily: Fonts.sansSemiBold, fontSize: 14.5, color: colors.ink }}>Health Connect</Text>
                </View>
                <Text style={styles.body(colors)}>
                  Health Connect sync is coming to Android soon. Until then, log weigh-ins and workouts in the app and everything still works.
                </Text>
              </View>
            )}
            <View style={[styles.card, { backgroundColor: colors.surface, gap: 10 }]}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <Bell size={19} color={colors.signal} />
                <Text style={{ flex: 1, fontFamily: Fonts.sansSemiBold, fontSize: 14.5, color: colors.ink }}>Reminders</Text>
                {notifState === 'granted' && <Check size={18} color={colors.progress} strokeWidth={3} />}
              </View>
              <Text style={styles.body(colors)}>
                A nudge on training days and a weekly check-in. No spam, and the schedule is yours to set.
              </Text>
              {notifState !== 'granted' && (
                <PillButton
                  label={notifState === 'asking' ? 'Asking…' : notifState === 'declined' ? 'Try again' : 'Enable reminders'}
                  colors={colors}
                  disabled={notifState === 'asking'}
                  onPress={() => void enableNotifications()}
                />
              )}
              {notifState === 'declined' && (
                <Text style={[styles.body(colors), { fontSize: 12 }]}>
                  Not enabled — turn them on later in Profile → Notifications, or in system Settings.
                </Text>
              )}
            </View>
          </>
        )}

        {step === 'done' && (
          <>
            <View style={[styles.card, { backgroundColor: colors.surface, gap: 10 }]}>
              {[
                ['Goal', goalLabel],
                ['Daily targets', `${finalTargets.calories.toLocaleString()} kcal · ${finalTargets.protein}g protein`],
                ['Training', `${SPLIT_LABEL[splitForDays(draft.daysPerWeek)]}, ${draft.daysPerWeek} days a week`],
                ['Target weight', `${Math.round(draft.targetWeightLbs)} lb`],
              ].map(([label, value]) => (
                <View key={label} style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 16 }}>
                  <Text style={{ fontFamily: Fonts.sans, fontSize: 13, color: colors.mutedForeground }}>{label}</Text>
                  <Text style={{ flex: 1, textAlign: 'right', fontFamily: Fonts.sansSemiBold, fontSize: 13, color: colors.ink }}>{value}</Text>
                </View>
              ))}
            </View>
            <Text style={styles.body(colors)}>
              Log your first meal, do your first session, and let the coach adjust from real data.
              Everything here lives in Profile if you want to change it.
            </Text>
          </>
        )}
      </ScrollView>

      <View style={[styles.footer, { paddingBottom: insets.bottom + 16 }]}>
        {step === 'done' ? (
          <>
            <PillButton label="Meet your coach" colors={colors} onPress={() => onFinished('coach')} />
            <TouchableOpacity onPress={() => onFinished('today')} style={styles.footerLink}>
              <Text style={{ fontFamily: Fonts.sansMedium, fontSize: 13.5, color: colors.mutedForeground }}>Go to Today</Text>
            </TouchableOpacity>
          </>
        ) : (
          <>
            <PillButton
              label={step === 'welcome' ? 'Get started' : step === 'permissions' ? 'Finish setup' : 'Continue'}
              colors={colors}
              disabled={!canContinue}
              onPress={continueFrom}
            />
            {showSkipStep && (
              <TouchableOpacity onPress={skipStep} style={styles.footerLink}>
                <Text style={{ fontFamily: Fonts.sansMedium, fontSize: 13.5, color: colors.mutedForeground }}>
                  Skip this step
                </Text>
              </TouchableOpacity>
            )}
            {step === 'welcome' && (
              <TouchableOpacity onPress={() => void exitSetup()} style={styles.footerLink}>
                <Text style={{ fontFamily: Fonts.sansMedium, fontSize: 13.5, color: colors.mutedForeground }}>
                  I'll do this later
                </Text>
              </TouchableOpacity>
            )}
          </>
        )}
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = {
  topBar: {
    flexDirection: 'row', alignItems: 'center', paddingHorizontal: 20, paddingBottom: 8,
  } as const,
  circleBtn: {
    width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center',
  } as const,
  progressTrack: { height: 5, borderRadius: 3, overflow: 'hidden' } as const,
  progressFill: { height: 5, borderRadius: 3 } as const,
  card: { borderRadius: 18, padding: 16 } as const,
  optionCard: {
    borderWidth: 1.5, borderRadius: 18, padding: 16,
    flexDirection: 'row', alignItems: 'center', gap: 12,
  } as const,
  radio: {
    width: 20, height: 20, borderRadius: 11, borderWidth: 2,
    alignItems: 'center', justifyContent: 'center',
  } as const,
  dayChip: {
    flex: 1, alignItems: 'center', borderRadius: 12, paddingVertical: 14,
  } as const,
  planRow: {
    flexDirection: 'row', alignItems: 'center', gap: 12,
    paddingHorizontal: 16, paddingVertical: 13,
  } as const,
  footer: { paddingHorizontal: 20, paddingTop: 8, gap: 4 } as const,
  footerLink: { alignItems: 'center', paddingVertical: 10 } as const,
  errorText: { fontFamily: Fonts.sans, fontSize: 11.5, marginTop: 5 } as const,
  goalInput: {
    borderRadius: 12, padding: 12, minHeight: 64,
    fontFamily: Fonts.sans, fontSize: 14, textAlignVertical: 'top',
  } as const,
  inputRow: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    borderRadius: 12, paddingHorizontal: 12,
  } as const,
  input: {
    flex: 1, paddingVertical: 12, fontFamily: Fonts.sansSemiBold, fontSize: 16,
  } as const,
  body: (colors: any) => ({
    fontFamily: Fonts.sans, fontSize: 13.5, lineHeight: 20, color: colors.mutedForeground,
  } as const),
  fieldLabel: (colors: any) => ({
    fontFamily: Fonts.sansMedium, fontSize: 11, letterSpacing: 0.8,
    textTransform: 'uppercase', color: colors.mutedForeground, marginBottom: 8,
  } as const),
};
