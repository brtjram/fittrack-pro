import { requireOptionalNativeModule } from 'expo';
import type { HealthFoodSample, HealthFoodType } from '@fittrack/core';

interface FoodHealthNativeModule {
  getWritableTypes(): HealthFoodType[];
  replaceEntries(entryIds: string[], samples: HealthFoodSample[]): Promise<number>;
}

// Null on Android, and in an iOS build made before this module existed.
export const FoodHealth = requireOptionalNativeModule<FoodHealthNativeModule>('FoodHealth');
