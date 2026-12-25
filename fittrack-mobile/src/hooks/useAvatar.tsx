import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import * as api from '../services/api';
import { useAuth } from './useAuth';

type AvatarSource = { uri: string; headers: Record<string, string> };

interface AvatarContextValue {
  source: AvatarSource | null; // null: show initials
  refresh: () => Promise<void>;
  upload: (base64Jpeg: string) => Promise<void>;
  remove: () => Promise<void>;
}

const AvatarContext = createContext<AvatarContextValue>({
  source: null,
  refresh: async () => {},
  upload: async () => {},
  remove: async () => {},
});

// Shared so that changing the picture updates every place it's shown at once.
export function AvatarProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const [source, setSource] = useState<AvatarSource | null>(null);
  const currentUserId = useRef(userId);
  // Bumped whenever the answer changes (upload, removal, different user), so a
  // refresh that started before that can't put the old picture back.
  const generation = useRef(0);

  const show = useCallback(async (version: string | null, startedAt: number) => {
    const next = version ? await api.getAvatarImageSource(version) : null;
    if (generation.current === startedAt) setSource(next);
  }, []);

  const refresh = useCallback(async () => {
    const startedAt = generation.current;
    try {
      await show(await api.getAvatarVersion(), startedAt);
    } catch {
      // Offline or server trouble: keep whatever is showing.
    }
  }, [show]);

  useEffect(() => {
    currentUserId.current = userId;
    generation.current++;
    setSource(null);
    if (userId) refresh();
  }, [userId, refresh]);

  const change = useCallback(async (request: () => Promise<string | null>) => {
    const startedBy = currentUserId.current;
    const version = await request();
    if (currentUserId.current === startedBy) await show(version, ++generation.current);
  }, [show]);

  const upload = useCallback((base64Jpeg: string) => change(() => api.uploadAvatar(base64Jpeg)), [change]);
  const remove = useCallback(() => change(async () => { await api.deleteAvatar(); return null; }), [change]);

  const value = useMemo(() => ({ source, refresh, upload, remove }), [source, refresh, upload, remove]);
  return <AvatarContext.Provider value={value}>{children}</AvatarContext.Provider>;
}

export function useAvatar() {
  return useContext(AvatarContext);
}
