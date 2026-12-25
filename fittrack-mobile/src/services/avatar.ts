// Avatar rules with no React or native imports, so the evals can run them.

export const AVATAR_SIZE = 512;

export function initials(name?: string | null): string {
  const parts = (name ?? '').trim().split(/\s+/).filter(Boolean);
  // Array.from, not [0]: indexing splits an emoji or other surrogate pair.
  return parts.slice(0, 2).map((p) => Array.from(p)[0]).join('').toUpperCase() || '·';
}

// The largest centred square. The system crop UI normally returns a square
// already, but it doesn't guarantee one.
export function centerSquare(width: number, height: number) {
  const size = Math.min(width, height);
  return {
    originX: Math.floor((width - size) / 2),
    originY: Math.floor((height - size) / 2),
    width: size,
    height: size,
  };
}

export function avatarUploadBody(base64Jpeg: string) {
  return { image: base64Jpeg, mediaType: 'image/jpeg' };
}

export function avatarImagePath(version: string): string {
  return `/api/fitness/avatar/image?v=${encodeURIComponent(version)}`;
}
