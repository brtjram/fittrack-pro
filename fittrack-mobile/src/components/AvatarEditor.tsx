import React, { useState } from 'react';
import { ActivityIndicator, Alert, Linking, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { Avatar } from './Avatar';
import { useAvatar } from '../hooks/useAvatar';
import { AVATAR_SIZE, centerSquare } from '../services/avatar';
import { track } from '../services/analytics';
import { Fonts } from '../theme/fonts';

const PICKER_OPTIONS: ImagePicker.ImagePickerOptions = {
  mediaTypes: 'images', allowsEditing: true, aspect: [1, 1], quality: 0.9,
};

async function toSquareJpeg(uri: string): Promise<string> {
  // Rendered first because the crop needs the size after EXIF rotation.
  const original = await ImageManipulator.manipulate(uri).renderAsync();
  const square = await ImageManipulator.manipulate(original)
    .crop(centerSquare(original.width, original.height))
    .resize({ width: AVATAR_SIZE, height: AVATAR_SIZE })
    .renderAsync();
  const saved = await square.saveAsync({ base64: true, compress: 0.85, format: SaveFormat.JPEG });
  if (!saved.base64) throw new Error('Could not process that photo.');
  return saved.base64;
}

export function AvatarEditor({ colors }: { colors: any }) {
  const { source, upload, remove } = useAvatar();
  const [busy, setBusy] = useState(false);

  const run = async (failureTitle: string, action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } catch (e) {
      Alert.alert(failureTitle, e instanceof Error ? e.message : 'Please try again.');
    } finally {
      setBusy(false);
    }
  };

  const save = async (result: ImagePicker.ImagePickerResult) => {
    if (result.canceled || !result.assets[0]) return;
    await upload(await toSquareJpeg(result.assets[0].uri));
    track('avatar_updated', { action: 'set' });
  };

  const takePhoto = () => run('Could not update photo', async () => {
    const perm = await ImagePicker.requestCameraPermissionsAsync();
    if (!perm.granted) {
      Alert.alert(
        'Camera access needed',
        'Enable camera access in Settings → FitTrack Pro to take a profile photo, or choose one from your library.',
        [{ text: 'Not now', style: 'cancel' }, { text: 'Open Settings', onPress: () => { Linking.openSettings(); } }],
      );
      return;
    }
    await save(await ImagePicker.launchCameraAsync({ ...PICKER_OPTIONS, cameraType: ImagePicker.CameraType.front }));
  });

  // No permission request: the system picker runs outside the app and only hands
  // over the chosen photo, so this works even if library access was denied.
  const chooseFromLibrary = () => run('Could not update photo', async () => {
    await save(await ImagePicker.launchImageLibraryAsync(PICKER_OPTIONS));
  });

  const removePhoto = () => run('Could not remove photo', async () => {
    await remove();
    track('avatar_updated', { action: 'removed' });
  });

  const confirmRemove = () => {
    Alert.alert('Remove photo?', 'Your initials will be shown instead.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Remove', style: 'destructive', onPress: () => { removePhoto(); } },
    ]);
  };

  return (
    <View style={[styles.card, { backgroundColor: colors.surface }]}>
      <View>
        <Avatar colors={colors} size={112} />
        {busy && (
          <View style={styles.busy}>
            <ActivityIndicator color="#fff" />
          </View>
        )}
      </View>
      <View style={styles.row}>
        <PhotoButton colors={colors} label="Take photo" onPress={takePhoto} disabled={busy} />
        <PhotoButton colors={colors} label="Choose photo" onPress={chooseFromLibrary} disabled={busy} />
      </View>
      {source && (
        <TouchableOpacity onPress={confirmRemove} disabled={busy} hitSlop={10} accessibilityRole="button">
          <Text style={{ fontFamily: Fonts.sansMedium, fontSize: 12.5, color: colors.danger, opacity: busy ? 0.6 : 1 }}>Remove photo</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

function PhotoButton({ colors, label, onPress, disabled }: { colors: any; label: string; onPress: () => void; disabled: boolean }) {
  return (
    <TouchableOpacity
      onPress={onPress}
      disabled={disabled}
      activeOpacity={0.8}
      accessibilityRole="button"
      style={[styles.button, { backgroundColor: colors.surfaceInset, opacity: disabled ? 0.6 : 1 }]}
    >
      <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 12.5, color: colors.ink }}>{label}</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: 16, padding: 16, gap: 16, alignItems: 'center' },
  busy: {
    position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, borderRadius: 56,
    alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(0,0,0,0.45)',
  },
  row: { flexDirection: 'row', gap: 10, alignSelf: 'stretch' },
  button: { flex: 1, alignItems: 'center', borderRadius: 12, paddingVertical: 11 },
});
