import React, { useState, useCallback } from 'react';
import { View, Text, ScrollView, TouchableOpacity, StyleSheet, Alert } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect } from '@react-navigation/native';
import { ChevronLeft, ChevronRight, Plus, Minus } from 'lucide-react-native';
import { useTheme } from '../theme/useTheme';
import { Ring, SwipeToDelete, CoachBubble } from '../components/ui';
import * as api from '../services/api';
import * as foodLog from '../services/food-log';
import { FinishSetupPrompt } from '../components/FinishSetupPrompt';
import { macroTargetsOrNull, shouldShowSetupPrompt } from '@fittrack/core';
import { moveTargets } from '@fittrack/core/src/algorithms/move-meal';
import { track } from '../services/analytics';
import type { FoodLogEntry, MacroTargets, ProfilePresence } from '@fittrack/core';

type MealType = 'breakfast' | 'lunch' | 'dinner' | 'snack';
const meals: MealType[] = ['breakfast', 'lunch', 'dinner', 'snack'];

function toDateString(d?: Date): string {
  const dt = d ?? new Date();
  const year = dt.getFullYear();
  const month = String(dt.getMonth() + 1).padStart(2, '0');
  const day = String(dt.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// Day log editor — view/edit what's logged for a date. Adding opens the same AI
// capture page as the Log tab (LogFoodScreen + AIFoodReviewScreen), set to the
// meal and day; manual search (FoodSearchScreen) is one tap from there.
export function NutritionScreen({ navigation }: { navigation: any }) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [date, setDate] = useState(toDateString());
  const [entries, setEntries] = useState<FoodLogEntry[]>([]);
  // No profile yet (skipped setup) means no targets — null, never the
  // invented 2000/180 this screen used to show while Today showed 0/0.
  const [targets, setTargets] = useState<MacroTargets | null>(null);
  const [profilePresence, setProfilePresence] = useState<ProfilePresence>('unknown');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editServings, setEditServings] = useState(1);

  const loadData = useCallback(async () => {
    const [log, profileState] = await Promise.all([
      api.getFoodLogByDate(date),
      api.getUserProfileState(),
    ]);
    setEntries(log);
    setProfilePresence(profileState.presence);
    // Adaptive changes only count once applied on the plan card (Settings).
    // Same macroTargetsOrNull Today uses, so the tabs always agree.
    setTargets(macroTargetsOrNull(profileState.profile));
  }, [date]);

  // On focus, not just mount: foods are added on separate pages (FoodSearch,
  // LogFood), so the log has to reload when this tab is shown again.
  useFocusEffect(useCallback(() => { loadData(); }, [loadData]));

  const totals = entries.reduce(
    (acc, e) => ({
      calories: acc.calories + e.calories,
      protein: acc.protein + e.protein,
      carbs: acc.carbs + e.carbs,
      fat: acc.fat + e.fat,
    }),
    { calories: 0, protein: 0, carbs: 0, fat: 0 },
  );

  const changeDate = (delta: number) => {
    const d = new Date(date + 'T00:00:00');
    d.setDate(d.getDate() + delta);
    setDate(toDateString(d));
  };

  const isToday = date === toDateString();

  const handleDeleteEntry = async (id: string) => {
    await foodLog.deleteFoodLogEntry(id);
    loadData();
  };

  const startEditEntry = (entry: FoodLogEntry) => {
    setEditingId(entry.id ?? null);
    setEditServings(entry.servings || 1);
  };

  const saveEditServings = async (entry: FoodLogEntry, servings: number) => {
    if (!entry.id || servings <= 0) return;
    const factor = servings / (entry.servings || 1);
    await foodLog.updateFoodLogEntry({ ...entry, id: entry.id }, {
      servings,
      calories: entry.calories * factor,
      protein: entry.protein * factor,
      carbs: entry.carbs * factor,
      fat: entry.fat * factor,
      fiber: entry.fiber != null ? entry.fiber * factor : undefined,
    });
    setEditingId(null);
    loadData();
  };

  // Move one item or a whole meal to another slot, same day (item 26).
  const promptMove = (moving: FoodLogEntry[], scope: 'item' | 'meal') => {
    const withIds = moving.filter((e): e is FoodLogEntry & { id: string } => !!e.id);
    if (withIds.length === 0) return;
    const fromMeal = withIds[0].meal;
    const label = scope === 'item' ? withIds[0].foodName : `${fromMeal.charAt(0).toUpperCase() + fromMeal.slice(1)} (${withIds.length} item${withIds.length === 1 ? '' : 's'})`;
    Alert.alert('Move to…', label, [
      ...moveTargets(fromMeal).map((toMeal) => ({
        text: toMeal.charAt(0).toUpperCase() + toMeal.slice(1),
        onPress: async () => {
          try {
            const moved = await foodLog.moveFoodLogEntries(withIds, toMeal);
            if (moved > 0) {
              track('food_moved', { from_meal: fromMeal, to_meal: toMeal, scope, item_count: moved });
              setEditingId(null);
              loadData();
            }
          } catch (e) {
            Alert.alert('Could not move', e instanceof Error ? e.message : 'Please try again.');
          }
        },
      })),
      { text: 'Cancel', style: 'cancel' as const },
    ]);
  };

  const remaining = targets ? Math.round(targets.calories - totals.calories) : null;
  const needsSetup = shouldShowSetupPrompt(profilePresence);

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      {/* Date Selector — pinned above the scroll view, not inside it. It used
          to live at the top of the scrollable content, which scrolled it out
          of reach as soon as the meal list grew past one screen (this screen
          also has no native header anymore now that it's a tab root, so it
          needs its own safe-area top padding too). */}
      <View style={[styles.dateRow, { paddingTop: insets.top + 12, paddingHorizontal: 16, paddingBottom: 10, backgroundColor: colors.background, borderBottomWidth: 1, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => changeDate(-1)} style={styles.dateBtn}>
          <ChevronLeft size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.dateText, { color: colors.foreground }]}>
          {isToday ? 'Today' : new Date(date + 'T00:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}
        </Text>
        <TouchableOpacity onPress={() => changeDate(1)} disabled={isToday} style={[styles.dateBtn, { opacity: isToday ? 0.3 : 1 }]}>
          <ChevronRight size={22} color={colors.foreground} />
        </TouchableOpacity>
      </View>

      <ScrollView
        // Clears the floating CoachBubble (48px tall, floating 16px above
        // the tab bar) so a swiped-to-delete entry at the bottom of the
        // last meal never rests underneath it.
        contentContainerStyle={{ paddingBottom: 80 }}
      >
        <View style={styles.content}>
          {needsSetup && (
            <FinishSetupPrompt
              source="food"
              body="Your daily targets come from your setup answers. Finish setup and we’ll set them — until then this page just shows what you logged, with no made-up numbers."
            />
          )}

          {/* Macro Summary. Without a profile there are no targets to be
              "remaining" against: show what was logged, plainly. */}
          <View style={[styles.macroCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[styles.remainingNum, { color: remaining !== null && remaining < 0 ? colors.destructive : colors.foreground }]}>
              {remaining ?? Math.round(totals.calories)}
            </Text>
            <Text style={{ fontSize: 13, color: colors.mutedForeground }}>
              {remaining !== null ? 'calories remaining' : 'calories logged'}
            </Text>
            {!targets && !needsSetup && (
              <Text style={{ fontSize: 12, color: colors.mutedForeground, marginTop: 4 }}>
                Targets unavailable right now
              </Text>
            )}

            <View style={styles.macroRow}>
              <MacroBar label="Protein" current={totals.protein} target={targets?.protein ?? null} color={colors.chart1} colors={colors} />
              <MacroBar label="Carbs" current={totals.carbs} target={targets?.carbs ?? null} color={colors.chart3} colors={colors} />
              <MacroBar label="Fat" current={totals.fat} target={targets?.fat ?? null} color={colors.chart4} colors={colors} />
            </View>
          </View>

          {/* Meals */}
          {meals.map((meal) => {
            const mealEntries = entries.filter((e) => e.meal === meal);
            const mealCals = mealEntries.reduce((a, e) => a + e.calories, 0);
            return (
              <View key={meal} style={[styles.mealCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
                <View style={styles.mealHeader}>
                  <View>
                    {/* A distinct accent color (not colors.foreground, which
                        food-item names also use) so meal headers read as
                        section titles at a glance instead of blending in
                        with the entries listed under them. */}
                    <Text style={[styles.mealTitle, { color: colors.primary }]}>
                      {meal.charAt(0).toUpperCase() + meal.slice(1)}
                    </Text>
                    <Text style={{ fontSize: 13, color: colors.mutedForeground, marginTop: 2 }}>
                      {Math.round(mealCals)} cal
                    </Text>
                  </View>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                    {mealEntries.length > 0 && (
                      <TouchableOpacity
                        style={[styles.moveBtn, { borderColor: colors.border }]}
                        onPress={() => promptMove(mealEntries, 'meal')}
                        activeOpacity={0.7}
                      >
                        <Text style={{ fontSize: 12, fontWeight: '600', color: colors.primary }}>Move</Text>
                      </TouchableOpacity>
                    )}
                    <TouchableOpacity
                      style={[styles.addBtn, { backgroundColor: colors.border }]}
                      onPress={() => navigation.getParent()?.navigate('LogFood', { screen: 'LogFoodMain', params: { meal, date } })}
                      activeOpacity={0.7}
                    >
                      <Plus size={18} color={colors.primary} />
                    </TouchableOpacity>
                  </View>
                </View>

                {mealEntries.map((entry) => {
                  const isEditing = editingId === entry.id;
                  const previewFactor = isEditing ? editServings / (entry.servings || 1) : 1;
                  return (
                    <View key={entry.id} style={[styles.entryRow, { borderTopColor: colors.border }]}>
                      <SwipeToDelete colors={colors} borderRadius={0} onDelete={() => handleDeleteEntry(entry.id!)}>
                        <TouchableOpacity
                          style={{ flexDirection: 'row', alignItems: 'center', backgroundColor: colors.card }}
                          onPress={() => (isEditing ? setEditingId(null) : startEditEntry(entry))}
                          activeOpacity={0.6}
                        >
                          <View style={{ flex: 1 }}>
                            <Text style={{ fontSize: 16, fontWeight: '600', color: colors.foreground }}>{entry.foodName}</Text>
                            <Text style={{ fontSize: 12.5, color: colors.mutedForeground, marginTop: 3 }}>
                              {Math.round(entry.calories * previewFactor)} cal · {Math.round(entry.protein * previewFactor)}p · {Math.round(entry.carbs * previewFactor)}c · {Math.round(entry.fat * previewFactor)}f
                            </Text>
                          </View>
                        </TouchableOpacity>
                      </SwipeToDelete>
                      {isEditing && (
                        <View style={[styles.editRow, { borderTopColor: colors.border }]}>
                          <Text style={{ fontSize: 12, color: colors.mutedForeground, marginRight: 10 }}>Quantity</Text>
                          <TouchableOpacity
                            style={[styles.stepBtn, { borderColor: colors.border }]}
                            onPress={() => setEditServings((s) => Math.max(0.25, Math.round((s - 0.25) * 100) / 100))}
                          >
                            <Minus size={14} color={colors.foreground} />
                          </TouchableOpacity>
                          <Text style={{ fontSize: 14, fontWeight: '600', color: colors.foreground, minWidth: 48, textAlign: 'center' }}>
                            {editServings}×
                          </Text>
                          <TouchableOpacity
                            style={[styles.stepBtn, { borderColor: colors.border }]}
                            onPress={() => setEditServings((s) => Math.round((s + 0.25) * 100) / 100)}
                          >
                            <Plus size={14} color={colors.foreground} />
                          </TouchableOpacity>
                          <TouchableOpacity
                            style={[styles.moveBtn, { borderColor: colors.border, marginLeft: 'auto' }]}
                            onPress={() => promptMove([entry], 'item')}
                          >
                            <Text style={{ fontSize: 12, fontWeight: '600', color: colors.primary }}>Move to…</Text>
                          </TouchableOpacity>
                          <TouchableOpacity
                            style={[styles.saveEditBtn, { backgroundColor: colors.primary }]}
                            onPress={() => saveEditServings(entry, editServings)}
                          >
                            <Text style={{ fontSize: 12, fontWeight: '700', color: colors.primaryForeground }}>Save</Text>
                          </TouchableOpacity>
                        </View>
                      )}
                    </View>
                  );
                })}
              </View>
            );
          })}
        </View>
      </ScrollView>

      <CoachBubble colors={colors} onPress={() => { track('coach_entry_tapped', { source: 'bubble' }); navigation.getParent()?.navigate('Coach'); }} />
    </View>
  );
}

function MacroBar({ label, current, target, color, colors }: {
  label: string; current: number; target: number | null; color: string; colors: any;
}) {
  const pct = target !== null && target > 0 ? Math.min(current / target, 1) : 0;
  return (
    <View style={{ flex: 1, alignItems: 'center' }}>
      <View style={{ width: 88, height: 88, alignItems: 'center', justifyContent: 'center' }}>
        <Ring size={88} stroke={8} percent={pct} trackColor={colors.muted} fillColor={color} />
        <View style={{ position: 'absolute', alignItems: 'center' }}>
          <Text style={{ fontSize: 18, fontWeight: '700', color: colors.foreground }}>{Math.round(current)}g</Text>
        </View>
      </View>
      <Text style={{ fontSize: 12, color: colors.mutedForeground, marginTop: 8 }}>
        {target !== null ? `/ ${Math.round(target)}g` : 'logged'}
      </Text>
      <Text style={{ fontSize: 12, color: colors.mutedForeground, marginTop: 2 }}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  content: { padding: 16, gap: 16 },
  dateRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  dateBtn: { padding: 8 },
  dateText: { fontSize: 16, fontWeight: '600' },
  macroCard: { borderWidth: 1, borderRadius: 12, padding: 20, alignItems: 'center' },
  remainingNum: { fontSize: 32, fontWeight: '700' },
  macroRow: { flexDirection: 'row', marginTop: 20, gap: 16, width: '100%' },
  mealCard: { borderWidth: 1, borderRadius: 16, padding: 18 },
  mealHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  mealTitle: { fontSize: 18, fontWeight: '700' },
  addBtn: { width: 36, height: 36, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  // Column, not row — SwipeToDelete is now the single child that needs to
  // stretch full width (column's default cross-axis stretch handles that),
  // with the quantity-edit row appearing as a second stacked child beneath it.
  entryRow: { borderTopWidth: 1, paddingTop: 14, marginTop: 14 },
  editRow: { flexDirection: 'row', alignItems: 'center', width: '100%', borderTopWidth: 1, marginTop: 12, paddingTop: 12, gap: 8 },
  stepBtn: { width: 28, height: 28, borderRadius: 14, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  saveEditBtn: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 8 },
  moveBtn: { borderWidth: 1, paddingHorizontal: 10, paddingVertical: 7, borderRadius: 8 },
});
