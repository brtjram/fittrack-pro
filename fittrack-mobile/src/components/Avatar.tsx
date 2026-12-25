import React, { useEffect, useState } from 'react';
import { Image, Text, View } from 'react-native';
import { useAuth } from '../hooks/useAuth';
import { useAvatar } from '../hooks/useAvatar';
import { initials } from '../services/avatar';
import { Fonts } from '../theme/fonts';

// The signed-in user's picture. Initials sit underneath, so they show while the
// picture loads, when it fails to load, and when there isn't one.
export function Avatar({ colors, size, borderWidth = 0 }: { colors: any; size: number; borderWidth?: number }) {
  const { user } = useAuth();
  const { source } = useAvatar();
  const [failed, setFailed] = useState(false);
  useEffect(() => { setFailed(false); }, [source]);

  return (
    <View
      style={{
        width: size, height: size, borderRadius: size / 2, borderWidth, borderColor: colors.hairline,
        backgroundColor: colors.surfaceInset, alignItems: 'center', justifyContent: 'center', overflow: 'hidden',
      }}
    >
      <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: Math.max(18, Math.round(size * 0.3)), color: colors.mutedStrong }}>
        {initials(user?.name)}
      </Text>
      {source && !failed && (
        <Image
          source={source}
          onError={() => setFailed(true)}
          style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}
        />
      )}
    </View>
  );
}
