import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import prisma from './prisma';
import { createEventTicketWithUniqueNumber } from './eventTickets';
import { normalizeTimeZone, zonedDateTimeToUtc } from './timezone';

const eventTimeZone = { select: { timezone: true, ministryAdmin: { select: { timezone: true } } } } as const;

export function hasEventEnded(event: {
  status: string;
  endDate: Date;
  endTime: string | null;
  recordType: string;
  church: { timezone: string | null; ministryAdmin: { timezone: string | null } | null };
}, now = new Date()) {
  if (event.status === 'completed') return true;
  if (event.recordType === 'scheduled_occurrence') return event.endDate <= now;
  const zone = normalizeTimeZone(event.church.timezone) ?? normalizeTimeZone(event.church.ministryAdmin?.timezone)
    ?? normalizeTimeZone(process.env.DEFAULT_TIMEZONE) ?? 'UTC';
  return zonedDateTimeToUtc(event.endDate, event.endTime || '23:59:59', zone) <= now;
}

export const ticketCategoryInput = z.object({
  id: z.string().min(1).max(191).optional(),
  name: z.string().trim().min(1).max(80).regex(/^[^\x00-\x1F\x7F]*$/, 'Enter a category name on one line.'),
  description: z.string().trim().max(300).nullable().optional(),
  priceMinor: z.number().int().min(0).max(2_000_000_000),
  capacity: z.number().int().min(1).max(1_000_000).nullable(),
  archived: z.boolean().optional(),
});
const nameKey = (name: string) => name.toLowerCase().replace(/\s+/g, ' ');
export const ticketCategoriesInput = z.array(ticketCategoryInput).max(30).superRefine((categories, ctx) => {
  const names = new Set<string>();
  const ids = new Set<string>();
  categories.forEach((category, index) => {
    const key = nameKey(category.name);
    if (names.has(key) || (category.id && ids.has(category.id))) {
      ctx.addIssue({ code: 'custom', path: [index, 'name'], message: 'Each ticket category must have a unique name.' });
    }
    names.add(key);
    if (category.id) ids.add(category.id);
  });
});

export const categorySelect = { id: true, name: true, description: true, priceMinor: true, capacity: true, archivedAt: true } satisfies Prisma.EventTicketCategorySelect;
export const publicCategorySelection = { select: categorySelect, orderBy: { name: 'asc' as const } };
type Category = Prisma.EventTicketCategoryGetPayload<{ select: typeof categorySelect }>;

export async function withCategoryAvailability<T extends { ticketCategories?: Category[] }>(events: T[]) {
  const ids = [...new Set(events.flatMap(event => event.ticketCategories?.map(category => category.id) ?? []))];
  if (!ids.length) return events;
  const [sales, holds] = await Promise.all([
    prisma.eventTicket.groupBy({
      by: ['categoryId'], where: { categoryId: { in: ids }, status: { not: 'cancelled' } }, _count: { _all: true },
    }),
    prisma.pendingTransaction.groupBy({
      by: ['ticketCategoryId'], where: { ticketCategoryId: { in: ids }, status: 'pending', expiresAt: { gt: new Date() } }, _sum: { ticketQuantity: true },
    }),
  ]);
  const soldById = new Map(sales.map(item => [item.categoryId, item._count._all]));
  const heldById = new Map(holds.map(item => [item.ticketCategoryId, item._sum.ticketQuantity ?? 0]));
  return events.map(event => ({
    ...event,
    ticketCategories: event.ticketCategories?.map(category => ({
      ...category,
      sold: soldById.get(category.id) ?? 0,
      remaining: category.archivedAt ? 0 : category.capacity == null ? null
        : Math.max(0, category.capacity - (soldById.get(category.id) ?? 0) - (heldById.get(category.id) ?? 0)),
    })),
  }));
}

export class TicketSaleError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export class TicketPaymentReviewError extends TicketSaleError {
  constructor() { super(409, 'Payment received. The booking needs staff review before tickets can be issued.'); }
}

export type TicketCategoryInput = z.infer<typeof ticketCategoryInput>;
export function categoryWrite({ name, description, priceMinor, capacity, archived }: TicketCategoryInput) {
  return { name, nameKey: nameKey(name), description: description || null, priceMinor, capacity, archivedAt: archived ? new Date() : null };
}

type Db = Prisma.TransactionClient;
export async function withEventInventory<T>(eventId: string, action: (db: Db) => Promise<T>): Promise<T> {
  return prisma.$transaction(async db => {
    const rows = await db.$queryRaw<Array<{ id: string }>>`SELECT id FROM events WHERE id = ${eventId} FOR UPDATE`;
    if (!rows.length) throw new TicketSaleError(404, 'Event not found.');
    return action(db);
  }, { maxWait: 10_000, timeout: 15_000 });
}

export interface TicketSnapshot {
  categoryId: string | null;
  categoryName: string;
  unitPriceMinor: number;
  ticketCurrency: string;
}

export async function resolveTicketCategory(
  db: Db, eventId: string, categoryId: string | undefined,
  options: { staff?: boolean } = {},
) {
  const event = await db.event.findUnique({
    where: { id: eventId },
    include: { ticketCategories: { select: categorySelect }, church: eventTimeZone },
  });
  if (!event) throw new TicketSaleError(404, 'Event not found.');
  if (!event.requiresTicket) throw new TicketSaleError(400, 'This event does not require tickets.');
  const now = new Date();
  if (event.status === 'cancelled' || hasEventEnded(event, now) || (!options.staff && (event.publicationStatus !== 'published' || (event.ticketSalesCutoff && event.ticketSalesCutoff <= now)))) {
    throw new TicketSaleError(409, 'Tickets are no longer on sale for this event.');
  }
  const category = event.ticketCategories.find(item => item.id === categoryId && !item.archivedAt);
  if ((categoryId || event.ticketCategories.length) && !category) {
    throw new TicketSaleError(400, 'Select an available ticket category for this event.');
  }
  const snapshot: TicketSnapshot = {
    categoryId: category?.id ?? null,
    categoryName: category?.name ?? 'Standard',
    unitPriceMinor: category?.priceMinor ?? Math.round((event.isFree ? 0 : event.ticketPrice ?? 0) * 100),
    ticketCurrency: event.currency === 'KSH' ? 'KES' : event.currency || 'MWK',
  };
  if (!category && !event.isFree && snapshot.unitPriceMinor <= 0) {
    throw new TicketSaleError(409, 'This event does not have a valid ticket price.');
  }
  return { event, snapshot, capacity: category?.capacity ?? null };
}

export async function checkTicketStock(
  db: Db, eventId: string, eventCapacity: number | null, categoryId: string | null,
  capacity: number | null, quantity: number, excludePendingId?: string,
) {
  const holds = {
    eventId, type: 'event_ticket', status: 'pending', expiresAt: { gt: new Date() },
    ...(excludePendingId ? { id: { not: excludePendingId } } : {}),
  };
  for (const [limit, id] of [[eventCapacity, undefined], [capacity, categoryId]] as const) {
    if (limit == null) continue;
    const sold = await db.eventTicket.count({
      where: { eventId, status: { not: 'cancelled' }, ...(id ? { categoryId: id } : {}) },
    });
    const held = await db.pendingTransaction.aggregate({
      where: { ...holds, ...(id ? { ticketCategoryId: id } : {}) },
      _sum: { ticketQuantity: true },
    });
    if (sold + (held._sum.ticketQuantity ?? 0) + quantity > limit) {
      throw new TicketSaleError(409, 'There are not enough tickets available for this selection.');
    }
  }
}

export async function reserveTicketPayment(
  eventId: string, categoryId: string | undefined, quantity: number,
  data: (snapshot: TicketSnapshot) => Prisma.PendingTransactionUncheckedCreateInput,
) {
  return withEventInventory(eventId, async db => {
    const { event, snapshot, capacity } = await resolveTicketCategory(db, eventId, categoryId);
    await checkTicketStock(db, eventId, event.totalTickets, snapshot.categoryId, capacity, quantity);
    const checkout = data(snapshot);
    const metadata = JSON.parse(checkout.metadata ?? '{}');
    if (metadata.isGuest && !event.allowPublicTicketing) {
      throw new TicketSaleError(403, 'Public ticket purchasing is not enabled for this event.');
    }
    const linkedChurches = await db.eventChurch.findMany({ where: { eventId }, select: { churchId: true } });
    if (!(linkedChurches.length ? linkedChurches.some(link => link.churchId === checkout.churchId) : checkout.churchId === event.churchId)) {
      throw new TicketSaleError(403, 'This event is not available for the selected church.');
    }
    if (snapshot.unitPriceMinor <= 0 || (snapshot.categoryId && checkout.currency !== snapshot.ticketCurrency)) {
      throw new TicketSaleError(400, 'This ticket cannot be purchased with the selected payment method or currency.');
    }
    return db.pendingTransaction.create({
      data: { ...checkout, reference: `TKT-${randomUUID()}`, ticketCategoryId: snapshot.categoryId, ticketQuantity: quantity },
    });
  });
}

type TicketDetails = Parameters<typeof createEventTicketWithUniqueNumber>[1];
export async function issueTickets(
  db: Db, event: { id: string; title: string; date: Date },
  snapshot: TicketSnapshot | undefined, quantity: number, details: TicketDetails,
) {
  const tickets = [];
  for (let index = 0; index < quantity; index++) {
    tickets.push(await createEventTicketWithUniqueNumber(event, { ...details, ...snapshot }, undefined, db));
  }
  await db.event.update({ where: { id: event.id }, data: { ticketsSold: { increment: quantity } } });
  return tickets;
}

export async function finalizeTicketPayment(
  pending: { id: string; eventId: string | null; ticketCategoryId?: string | null; ticketQuantity?: number | null },
  snapshot: TicketSnapshot | undefined, quantity: number, details: TicketDetails,
  payment: Prisma.TransactionUncheckedCreateInput & { reference: string },
) {
  const eventId = pending.eventId || payment.eventId;
  if (!eventId) throw new TicketSaleError(400, 'Missing event for this payment.');
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) {
    throw new TicketSaleError(400, 'The payment has an invalid ticket quantity.');
  }
  const outcome = await withEventInventory(eventId, async db => {
    const existing = await db.transaction.findUnique({ where: { reference: payment.reference } });
    if (existing) return { transaction: existing, tickets: [] };
    const event = await db.event.findUniqueOrThrow({ where: { id: eventId }, include: { church: eventTimeZone } });
    // Completed gateway payments can arrive after the stock hold expires.
    let review = !event.requiresTicket || event.status === 'cancelled' || hasEventEnded(event);
    if (!review) {
      const category = snapshot?.categoryId
        ? await db.eventTicketCategory.findFirst({ where: { id: snapshot.categoryId, eventId } })
        : null;
      review = Boolean(snapshot?.categoryId && (!category || pending.ticketCategoryId !== category.id));
      if (!review) {
        try {
          await checkTicketStock(db, eventId, event.totalTickets, snapshot?.categoryId ?? null, category?.capacity ?? null, quantity, pending.id);
        } catch (error) {
          if (!(error instanceof TicketSaleError)) throw error;
          review = true;
        }
      }
    }
    const transaction = await db.transaction.create({
      data: {
        ...payment,
        ...(review ? { status: 'pending_review', notes: 'Payment received. Ticket inventory requires staff review before tickets can be issued.' } : {}),
      },
    });
    const tickets = review ? [] : await issueTickets(db, event, snapshot ? { ...snapshot, ticketCurrency: payment.currency ?? snapshot.ticketCurrency } : undefined, quantity, {
      ...details, transactionId: transaction.id,
    });
    await db.pendingTransaction.deleteMany({ where: { id: pending.id } });
    return { transaction, tickets };
  });
  if (outcome.transaction.status === 'pending_review') {
    throw new TicketPaymentReviewError();
  }
  return outcome;
}

export function verifyPaychanguTicketAmount(data: { amount?: unknown; currency?: unknown }, pending: { amount: number; currency: string }) {
  const amount = typeof data?.amount === 'number' || typeof data?.amount === 'string' ? Number(data.amount) : NaN;
  if (!Number.isFinite(amount) || Math.round(amount * 100) !== Math.round(pending.amount * 100) || String(data?.currency).toUpperCase() !== pending.currency.toUpperCase()) {
    throw new TicketSaleError(400, 'The verified payment amount or currency does not match the ticket order.');
  }
}
