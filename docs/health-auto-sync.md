# Automatic Apple Health sync

With **Sync with Health** on, the app syncs by itself. It shows no alerts; "Last
synced" on the Apple Health screen is the only sign. "Sync now" and "Re-sync last
60 days" still work as before.

Code: `fittrack-mobile/src/services/health-auto-sync.ts`, with the decisions in
`health-auto-sync-logic.ts`.

## Triggers

| Trigger | When |
| --- | --- |
| Foreground | Sign-in, launch, and each return to the app |
| Background fetch | When iOS chooses, at most about once an hour |
| HealthKit observer | HealthKit reports new steps, active calories or heart rate |

Weight, body fat and sleep are read by every sync but can't trigger one:
`react-native-health` can't send body mass events, and asked to observe sleep it
observes workouts instead.

## Rules

- **Skipped** if Health is unavailable, sync is off, nobody is signed in, or the
  last fully successful sync was under 15 minutes ago.
- **Days covered:** days since the last fully successful sync plus one, from 2 to
  7. 7 if there hasn't been one for this user on this phone. After a longer gap,
  "Re-sync last 60 days" fills in the rest.
- **One at a time.** Triggers during a sync share it. "Sync now" waits for it, up
  to 10 seconds.
- **Failures** don't change "Last synced" or start the 15 minutes, so the next
  trigger tries again. If steps or calories can't be read, nothing is saved.
- **Manual activity entries** are replaced where Health has data for the same day,
  as with "Sync now".
- **Weigh-ins** are sent once each, so a weight corrected in the app isn't undone
  by the next sync. "Sync now" always sends the latest one.
- **Workouts** other apps recorded (e.g. a Garmin swim) are imported as activity
  logs on every sync, so off-plan exercise counts toward the week. The server
  dedupes against hand-logged activities and earlier imports; a denied Workout
  permission just imports nothing. Existing users get the new permission prompt
  on their next "Sync now".
- It never asks for Health permission. A newly added data type needs one "Sync now".

## iOS limits

- **A locked phone can't sync.** iOS encrypts Health data, and our sign-in token,
  while it is locked. Overnight data usually arrives after unlocking.
- **Background fetch has no schedule.** iOS decides from how often the app is used,
  battery and network. It can be hours, or never.
- **Observer wake-ups are best effort.** iOS may suspend the app before the upload
  finishes, because `react-native-health` tells it the event was handled right
  away. Apple limits steps to about one wake-up an hour.
- **Observers last as long as the process.** The app must have run once since
  install. Each launch, including background ones, registers them again.
- **Force-quitting** stops background fetch until the app is opened again. Assume
  the same for observers.
- **Background App Refresh off** (or Low Power Mode) stops background fetch.
- **After turning sync off**, iOS may still wake the app for a while, because
  `react-native-health` can't switch delivery off. Nothing is read or sent.

## Device test checklist

Needs a real iPhone and a development or TestFlight build, not Expo Go.

- [ ] Turn sync on: it syncs, and "Last synced" updates.
- [ ] Wait 15 minutes, walk a little, reopen the app: "Last synced" updates.
- [ ] Reopen within 15 minutes: it doesn't change.
- [ ] Background fetch: run from Xcode, then Debug → Simulate Background Fetch.
- [ ] Observer: with the app in the background and the phone unlocked, add steps in
      the Health app. The Xcode console shows `New sample received`.
- [ ] Leave the phone locked overnight with the app in the background. In the
      morning you are still signed in, and last night's sleep appears.
- [ ] Airplane mode, reopen after 15 minutes: no alert, and "Last synced" is
      unchanged. Back online, reopen: it syncs.
- [ ] Correct today's weight in the app, then let it sync: the correction stays.
- [ ] Turn sync off: "Last synced" stops changing.
- [ ] Sign out: no more syncs, and no errors.
- [ ] Turn Background App Refresh off: foreground sync still works.
