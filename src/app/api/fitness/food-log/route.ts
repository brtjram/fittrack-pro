import { NextRequest, NextResponse } from 'next/server';
import { getAuthUserId } from '@/lib/api-auth';
import { prisma } from '@/lib/prisma';
import { isMealSlot } from '@fittrack/core';

export async function GET(request: NextRequest) {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;

  const url = new URL(request.url);
  const date = url.searchParams.get('date');
  const startDate = url.searchParams.get('startDate');
  const endDate = url.searchParams.get('endDate');

  const where: Record<string, unknown> = { userId };
  if (date) {
    where.date = date;
  } else if (startDate && endDate) {
    where.date = { gte: startDate, lte: endDate };
  }

  const entries = await prisma.foodLogEntry.findMany({ where });
  return NextResponse.json(entries);
}

export async function POST(request: NextRequest) {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;

  const body = await request.json();
  const { date, foodItemId, foodName, servings, servingSizeG, meal, calories, protein, carbs, fat, fiber } = body;

  const entry = await prisma.foodLogEntry.create({
    data: { userId, date, foodItemId, foodName, servings, servingSizeG, meal, calories, protein, carbs, fat, fiber },
  });

  return NextResponse.json(entry);
}

export async function PUT(request: NextRequest) {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;

  const body = await request.json();
  const { id, ...data } = body;

  const entry = await prisma.foodLogEntry.updateMany({
    where: { id, userId },
    data,
  });

  return NextResponse.json(entry);
}

export async function DELETE(request: NextRequest) {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;

  const url = new URL(request.url);
  const id = url.searchParams.get('id');
  if (!id) {
    return NextResponse.json({ error: 'id required' }, { status: 400 });
  }

  await prisma.foodLogEntry.deleteMany({ where: { id, userId } });
  return NextResponse.json({ success: true });
}

// Move logged food to another meal slot on the same day (item 26). Body is
// either { entryId, toMeal } for one item or { fromMeal, date, toMeal } for a
// whole meal. Only the slot changes; date/quantity/nutrition are preserved.
// Whole-meal moves are transactional. Same-slot and empty-meal moves are
// successful no-ops ({ moved: 0 }) so the app needn't special-case them.
export async function PATCH(request: NextRequest) {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;

  const body = await request.json().catch(() => null);
  const { entryId, fromMeal, date, toMeal } = body ?? {};
  if (!isMealSlot(toMeal)) {
    return NextResponse.json({ error: 'toMeal must be breakfast, lunch, dinner or snack' }, { status: 400 });
  }

  if (entryId != null) {
    if (typeof entryId !== 'string' || fromMeal != null) {
      return NextResponse.json({ error: 'Send entryId or fromMeal+date, not both' }, { status: 400 });
    }
    const entry = await prisma.foodLogEntry.findFirst({ where: { id: entryId, userId } });
    if (!entry) return NextResponse.json({ error: 'Entry not found' }, { status: 404 });
    const entryFromMeal = entry.meal;
    if (entryFromMeal === toMeal) return NextResponse.json({ moved: 0, fromMeal: entryFromMeal, toMeal });
    await prisma.foodLogEntry.updateMany({ where: { id: entryId, userId }, data: { meal: toMeal } });
    return NextResponse.json({ moved: 1, fromMeal: entryFromMeal, toMeal });
  }

  if (!isMealSlot(fromMeal) || typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return NextResponse.json({ error: 'fromMeal and date (YYYY-MM-DD) required' }, { status: 400 });
  }
  if (fromMeal === toMeal) return NextResponse.json({ moved: 0, fromMeal, toMeal });

  const moved = await prisma.$transaction(async (tx) => {
    const entries = await tx.foodLogEntry.findMany({ where: { userId, date, meal: fromMeal } });
    if (entries.length === 0) return 0;
    const { count } = await tx.foodLogEntry.updateMany({
      where: { userId, date, meal: fromMeal, id: { in: entries.map((e) => e.id) } },
      data: { meal: toMeal },
    });
    return count;
  });
  return NextResponse.json({ moved, fromMeal, toMeal });
}
