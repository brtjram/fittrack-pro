import React, { useState, useEffect, useRef } from 'react';
import {
  View, Text, TouchableOpacity,
  TextInput, FlatList, ActivityIndicator, StyleSheet,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ChevronLeft, ChevronRight, Plus, Search, Clock, Camera, ScanBarcode } from 'lucide-react-native';
import { useTheme } from '../theme/useTheme';
import * as api from '../services/api';
import * as foodLog from '../services/food-log';
import { track } from '../services/analytics';
import { foods as COMMON_FOODS } from '@fittrack/core/src/data/foods';
import type { FoodItem, MealType } from '@fittrack/core';

// "Add to <meal>" — manual search, as its own page, opened from LogFoodScreen.
// The tabs reload when they regain focus, so this only saves and goes back.
export function FoodSearchScreen({ navigation, route }: { navigation: any; route: any }) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { meal, date } = route.params as { meal: MealType; date: string };
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<FoodItem[]>([]);
  const [searching, setSearching] = useState(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [recentFoods, setRecentFoods] = useState<FoodItem[]>([]);

  // Zero-query defaults: top 5 recently logged foods for this meal (mirrors
  // MacroFactor surfacing favorites/recent before typing).
  useEffect(() => {
    api.getRecentFoods(meal, 5).then(setRecentFoods).catch(() => setRecentFoods([]));
  }, [meal]);

  // One unified list across recent, common, and USDA/OFF (via searchUSDAFoods,
  // which already queries both) instead of a manual tab toggle between
  // "Common Foods" and "USDA Database" — recent matches always lead, common
  // matches show instantly, and USDA/OFF results stream in once you've typed
  // enough to search them.
  useEffect(() => {
    const q = searchQuery.toLowerCase().trim();
    if (q.length === 0) {
      setSearchResults(recentFoods.length > 0 ? recentFoods : COMMON_FOODS.slice(0, 20));
      return;
    }
    const recentMatches = recentFoods.filter((f) => f.name.toLowerCase().includes(q));
    const recentIds = new Set(recentMatches.map((f) => f.id));
    const commonMatches = COMMON_FOODS.filter((f: FoodItem) => !recentIds.has(f.id) && f.name.toLowerCase().includes(q));
    setSearchResults([...recentMatches, ...commonMatches]);
    if (q.length < 2) return;
    clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(async () => {
      setSearching(true);
      const usda = await api.searchUSDAFoods(q);
      setSearchResults((prev) => [...prev, ...usda.filter((f) => !recentIds.has(f.id))]);
      setSearching(false);
    }, 400);
  }, [searchQuery, recentFoods]);

  const handleAddFood = async (food: FoodItem, servings: number) => {
    const factor = (food.servingSizeG * servings) / 100;
    await foodLog.addFoodLogEntry({
      date,
      foodItemId: food.id,
      foodName: food.name,
      servings,
      servingSizeG: food.servingSizeG,
      meal,
      calories: food.caloriesPer100g * factor,
      protein: food.proteinPer100g * factor,
      carbs: food.carbsPer100g * factor,
      fat: food.fatPer100g * factor,
    });
    track('food_logged', { method: 'search', meal });
    navigation.goBack();
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <View style={[styles.header, { paddingTop: insets.top + 12, borderBottomColor: colors.border }]}>
        <TouchableOpacity
          onPress={() => navigation.goBack()}
          style={[styles.circleBtn, { backgroundColor: colors.surface }]}
          accessibilityRole="button"
          accessibilityLabel="Back"
        >
          <ChevronLeft size={19} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.title, { color: colors.foreground }]}>
          Add to {meal.charAt(0).toUpperCase() + meal.slice(1)}
        </Text>
      </View>

      {/* Search Input — one unified search across recent, common, and USDA/OFF */}
      <View style={[styles.searchRow, { borderBottomColor: colors.border }]}>
        <Search size={18} color={colors.mutedForeground} />
        <TextInput
          style={[styles.searchInput, { color: colors.foreground }]}
          value={searchQuery}
          onChangeText={setSearchQuery}
          placeholder="Search foods..."
          placeholderTextColor={colors.mutedForeground}
          autoFocus
        />
        {searching && <ActivityIndicator size="small" color={colors.primary} />}
      </View>

      {/* Escape hatch to the camera-first capture flow (photo + barcode)
          for whenever text search comes up short — always visible here
          rather than only appearing after a failed search, since a
          barcode scan is often just faster than typing anyway. Sized as
          its own tile (not a thin divider row) so it reads as a real
          second option, not fine print under the search box. Replaces this
          page, so back from capture returns to the Food tab. */}
      <TouchableOpacity
        style={[styles.captureFallback, { backgroundColor: 'rgba(245,145,72,0.12)', borderColor: 'rgba(245,145,72,0.3)' }]}
        activeOpacity={0.7}
        onPress={() => navigation.replace('LogFood', { screen: 'LogFoodMain', params: { meal, date } })}
      >
        <View style={[styles.captureFallbackIcon, { backgroundColor: colors.primary }]}>
          <Camera size={19} color={colors.primaryForeground} />
        </View>
        <View style={{ flex: 1 }}>
          <Text style={{ fontSize: 16, fontWeight: '700', color: colors.foreground }}>Can't find it?</Text>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 3 }}>
            <ScanBarcode size={13} color={colors.mutedForeground} />
            <Text style={{ fontSize: 13, fontWeight: '500', color: colors.mutedForeground }}>
              Scan a barcode or snap a photo
            </Text>
          </View>
        </View>
        <ChevronRight size={20} color={colors.primary} />
      </TouchableOpacity>

      {/* Results */}
      {searchQuery.length === 0 && recentFoods.length > 0 && (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 16, paddingTop: 10, paddingBottom: 2 }}>
          <Clock size={12} color={colors.mutedForeground} />
          <Text style={{ fontSize: 12, fontWeight: '600', color: colors.mutedForeground }}>Recently logged</Text>
        </View>
      )}
      <FlatList
        data={searchResults}
        keyExtractor={(item) => item.id}
        contentContainerStyle={{ paddingBottom: insets.bottom }}
        renderItem={({ item }) => (
          <TouchableOpacity
            style={[styles.foodResult, { borderBottomColor: colors.border }]}
            onPress={() => handleAddFood(item, 1)}
            activeOpacity={0.6}
          >
            <View style={{ flex: 1 }}>
              <Text style={{ fontSize: 14, fontWeight: '500', color: colors.foreground }}>{item.name}</Text>
              <Text style={{ fontSize: 12, color: colors.mutedForeground, marginTop: 2 }}>
                {item.servingSizeG}g · {Math.round(item.caloriesPer100g * item.servingSizeG / 100)} cal · {Math.round(item.proteinPer100g * item.servingSizeG / 100)}g protein
              </Text>
            </View>
            <Plus size={18} color={colors.primary} />
          </TouchableOpacity>
        )}
        ListEmptyComponent={
          <View style={{ padding: 32, alignItems: 'center' }}>
            <Text style={{ color: colors.mutedForeground, fontSize: 13 }}>
              {searchQuery.length === 1 ? 'Keep typing to search more sources' : 'No results found'}
            </Text>
          </View>
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingBottom: 12, borderBottomWidth: 1 },
  circleBtn: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  title: { fontSize: 17, fontWeight: '600' },
  searchRow: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 10, borderBottomWidth: 1, gap: 8 },
  captureFallback: {
    flexDirection: 'row', alignItems: 'center', gap: 14,
    marginHorizontal: 16, marginTop: 14, marginBottom: 4,
    paddingHorizontal: 16, paddingVertical: 16,
    borderRadius: 16, borderWidth: 1,
  },
  captureFallbackIcon: { width: 42, height: 42, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  searchInput: { flex: 1, fontSize: 14, paddingVertical: 4 },
  foodResult: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1 },
});
