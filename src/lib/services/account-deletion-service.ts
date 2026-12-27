import { del } from '@vercel/blob';
import { prisma } from '@/lib/prisma';
import { captureServerEvent } from '@/lib/services/analytics-server';

// Account deletion (audit finding #3; App Store requires in-app deletion).
//
// Every user-owned table is deleted explicitly, in one transaction, rather
// than relying on Prisma onDelete: Cascade alone: the relations declare
// Cascade, but explicit deletes also work if the database connection does not
// enforce foreign keys, and they make the full list auditable here. Keep this
// list in sync with prisma/schema.prisma — the evals check that every model
// with a userId appears below.
//
// Private blobs (avatar, progress photos, feedback screenshots) are deleted
// first, best-effort: a blob failure is logged but must not strand the user
// with an undeletable account. Once the rows are gone the pathnames are
// unrecoverable and the blobs are private, so an orphan is inaccessible.

export async function deleteAccount(
  userId: string,
  opts: { analyticsOptedOut?: boolean } = {},
): Promise<'deleted' | 'not_found'> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true },
  });
  if (!user) return 'not_found';

  const [avatar, progressPhotos, feedback] = await Promise.all([
    prisma.avatar.findUnique({ where: { userId }, select: { blobPathname: true } }),
    prisma.progressPhoto.findMany({ where: { userId }, select: { blobPathname: true } }),
    prisma.feedback.findMany({
      where: { userId, screenshotPath: { not: null } },
      select: { screenshotPath: true },
    }),
  ]);
  const blobPathnames = [
    ...(avatar ? [avatar.blobPathname] : []),
    ...progressPhotos.map((p) => p.blobPathname),
    ...feedback.map((f) => f.screenshotPath).filter((p): p is string => !!p),
  ];
  for (const pathname of blobPathnames) {
    try {
      await del(pathname);
    } catch (err) {
      console.error('[account-deletion] could not delete blob:', pathname, err);
    }
  }

  // Before the rows go, and with no properties: the event must not keep
  // anything about the person. Awaited (it never rejects) so it is not lost
  // when the response returns.
  if (!opts.analyticsOptedOut) {
    await captureServerEvent(userId, 'account_deleted', {});
  }

  const where = { userId };
  await prisma.$transaction([
    prisma.passwordResetToken.deleteMany({ where }),
    prisma.activityLog.deleteMany({ where }),
    prisma.account.deleteMany({ where }),
    prisma.session.deleteMany({ where }),
    // VerificationToken has no userId; its identifier is the email address.
    prisma.verificationToken.deleteMany({ where: { identifier: user.email } }),
    prisma.fitnessProfile.deleteMany({ where }),
    prisma.workoutSession.deleteMany({ where }),
    prisma.personalRecord.deleteMany({ where }),
    prisma.foodLogEntry.deleteMany({ where }),
    prisma.nutritionAdjustment.deleteMany({ where }),
    prisma.weightEntry.deleteMany({ where }),
    prisma.progressPhoto.deleteMany({ where }),
    prisma.avatar.deleteMany({ where }),
    prisma.dailyActivity.deleteMany({ where }),
    prisma.pushToken.deleteMany({ where }),
    prisma.transformationChallenge.deleteMany({ where }),
    prisma.coachMemory.deleteMany({ where }),
    prisma.coachChatMessage.deleteMany({ where }),
    prisma.aiQuotaCounter.deleteMany({ where }),
    prisma.aiUsageLog.deleteMany({ where }),
    prisma.apiToken.deleteMany({ where }),
    prisma.mcpReadToken.deleteMany({ where }),
    prisma.notificationPreferences.deleteMany({ where }),
    prisma.feedback.deleteMany({ where }),
    prisma.user.delete({ where: { id: userId } }),
  ]);
  return 'deleted';
}
