import ExpoModulesCore
import HealthKit

struct FoodSampleRecord: Record {
  @Field var entryId: String = ""
  @Field var type: String = ""
  @Field var value: Double = 0
  // Milliseconds since 1970, like Date.getTime() in JS.
  @Field var date: Double = 0
  @Field var foodName: String = ""
}

// react-native-health can't do this: its saveFood drops custom metadata, and
// the only nutrient it can delete is carbohydrates.
public class FoodHealthModule: Module {
  private let store = HKHealthStore()

  private let types: [String: (type: HKQuantityType, unit: HKUnit)] = [
    "energy": (HKQuantityType(.dietaryEnergyConsumed), .kilocalorie()),
    "protein": (HKQuantityType(.dietaryProtein), .gram()),
    "carbs": (HKQuantityType(.dietaryCarbohydrates), .gram()),
    "fat": (HKQuantityType(.dietaryFatTotal), .gram())
  ]

  public func definition() -> ModuleDefinition {
    Name("FoodHealth")

    // iOS does report whether writing is allowed (only reading is hidden).
    Function("getWritableTypes") { () -> [String] in
      return self.writableTypes()
    }

    // Deletes every sample tagged with one of `entryIds`, then saves `samples`.
    // Without samples it's a plain delete. Types the user hasn't allowed are
    // skipped, because one of them would make HealthKit reject the whole save.
    // Returns the number of samples saved.
    AsyncFunction("replaceEntries") { (entryIds: [String], samples: [FoodSampleRecord]) async throws -> Int in
      let writable = self.writableTypes()
      if entryIds.isEmpty || writable.isEmpty {
        return 0
      }

      let tagged = HKQuery.predicateForObjects(
        withMetadataKey: HKMetadataKeyExternalUUID,
        allowedValues: entryIds
      )
      for key in writable {
        if let entry = self.types[key] {
          // A failure stops here, before saving, so it can't cause duplicates.
          try await self.delete(entry.type, matching: tagged)
        }
      }

      var objects: [HKObject] = []
      for sample in samples where writable.contains(sample.type) {
        guard let entry = self.types[sample.type] else {
          continue
        }
        let date = Date(timeIntervalSince1970: sample.date / 1000)
        objects.append(HKQuantitySample(
          type: entry.type,
          quantity: HKQuantity(unit: entry.unit, doubleValue: sample.value),
          start: date,
          end: date,
          metadata: [
            HKMetadataKeyExternalUUID: sample.entryId,
            HKMetadataKeyFoodType: sample.foodName
          ]
        ))
      }
      if !objects.isEmpty {
        try await self.save(objects)
      }
      return objects.count
    }
  }

  private func writableTypes() -> [String] {
    guard HKHealthStore.isHealthDataAvailable() else {
      return []
    }
    return types.filter { store.authorizationStatus(for: $0.value.type) == .sharingAuthorized }.map { $0.key }
  }

  // HealthKit only ever deletes samples this app saved.
  private func delete(_ type: HKQuantityType, matching predicate: NSPredicate) async throws {
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      store.deleteObjects(of: type, predicate: predicate) { success, _, error in
        if success || (error as? HKError)?.code == .errorNoData {
          continuation.resume()
        } else {
          continuation.resume(throwing: error ?? Exception(name: "FoodHealthError", description: "Apple Health gave no reason"))
        }
      }
    }
  }

  private func save(_ objects: [HKObject]) async throws {
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      store.save(objects) { success, error in
        if success {
          continuation.resume()
        } else {
          continuation.resume(throwing: error ?? Exception(name: "FoodHealthError", description: "Apple Health gave no reason"))
        }
      }
    }
  }
}
