import { NextRequest, NextResponse } from 'next/server';
import { put, del } from '@vercel/blob';
import { getAuthUserId } from '@/lib/api-auth';
import { prisma } from '@/lib/prisma';

// The app sends a 512px square JPEG (well under 200KB), so this is far tighter
// than the progress-photo cap.
const MAX_BASE64_LENGTH = 2_000_000; // ~1.5MB decoded

// The image route echoes the stored type back from our own origin, so only
// plain image types may be stored.
const EXTENSIONS = new Map([['image/jpeg', 'jpg'], ['image/png', 'png']]);

// `version` changes with every upload; clients put it in the image URL so a new
// picture is never hidden behind a cached old one. Null means no picture.
export async function GET() {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;

  const avatar = await prisma.avatar.findUnique({ where: { userId } });
  return NextResponse.json({ version: avatar?.version ?? null });
}

export async function POST(request: NextRequest) {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;

  const body = await request.json().catch(() => null);
  const { image, mediaType } = body ?? {};
  const ext = EXTENSIONS.get(mediaType);

  if (typeof image !== 'string' || !ext) {
    return NextResponse.json({ error: 'Missing/invalid fields: image, mediaType (image/jpeg or image/png).' }, { status: 400 });
  }
  if (image.length > MAX_BASE64_LENGTH) {
    return NextResponse.json({ error: 'Image is too large. Please use a smaller photo.' }, { status: 413 });
  }
  const buffer = Buffer.from(image, 'base64');
  if (buffer.length === 0) {
    return NextResponse.json({ error: 'Image is empty.' }, { status: 400 });
  }

  // A new pathname per upload, unlike progress photos: overwriting a blob in
  // place can keep serving the old one from cache.
  const version = crypto.randomUUID();
  let uploaded: string | null = null;
  try {
    const previous = await prisma.avatar.findUnique({ where: { userId } });
    const blob = await put(`avatars/${userId}/${version}.${ext}`, buffer, { access: 'private', contentType: mediaType });
    uploaded = blob.pathname;

    await prisma.avatar.upsert({
      where: { userId },
      update: { version, blobPathname: blob.pathname },
      create: { userId, version, blobPathname: blob.pathname },
    });
    // The new picture is live; failing to clean up the old one isn't an error
    // the user can do anything about.
    if (previous) await removeBlob(previous.blobPathname);

    return NextResponse.json({ version });
  } catch (err) {
    console.error('[avatar] save failed:', err);
    if (uploaded) await removeBlob(uploaded);
    return NextResponse.json({ error: 'Could not save your photo. Please try again.' }, { status: 500 });
  }
}

export async function DELETE() {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;

  const avatar = await prisma.avatar.findUnique({ where: { userId } });
  if (avatar) {
    // Blob first: if this throws, the row still points at it and the user can
    // retry, instead of the photo outliving its removal.
    await del(avatar.blobPathname);
    await prisma.avatar.deleteMany({ where: { userId } });
  }

  return NextResponse.json({ success: true });
}

async function removeBlob(pathname: string) {
  try {
    await del(pathname);
  } catch (err) {
    console.error('[avatar] could not delete blob:', pathname, err);
  }
}
