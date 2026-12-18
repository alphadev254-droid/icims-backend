import { Request, Response } from 'express';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import path from 'path';
import fs from 'fs';
import prisma from '../lib/prisma';
import { getAccessibleChurchIds } from '../lib/churchScope';
import { generateTicketPDF } from '../lib/ticketPDF';
import { getCurrency, getPaymentGatewayByChurch } from '../utils/gatewayRouter';
import { createEventTicketWithUniqueNumber } from '../lib/eventTickets';
import { categoryWrite, checkTicketStock, issueTickets, publicCategorySelection, resolveTicketCategory, TicketSaleError, ticketCategoriesInput, withCategoryAvailability, withEventInventory } from '../lib/eventTicketCategories';
import { attendeeKey, certificateEventInclude, eventDayForInstant, withManualAttendance } from '../services/eventCertificateService';
import { listTicketAffiliations, snapshotTicketAffiliation, ticketAffiliationSchema } from '../lib/eventTicketAffiliation';
import { groupByDateRanges } from '../lib/dateGrouping';
import { queueChurchPush } from '../lib/notificationQueue';
import { queueChurchMemberEmails } from '../lib/churchMemberEmail';
import { eventCreatedTemplate } from '../lib/emailTemplates';
import { hasFeature } from '../lib/packageChecker';
import { assertScheduleAccess, hasRecurringRule } from '../lib/scheduleAccess';
import { refreshReminderCache } from '../workers/reminderCacheWorker';
import { materializeUpcomingEventDrafts } from '../workers/scheduledEventWorker';
import { buildExactScheduleOccurrenceRanges, cancelScheduledEventForSource, deleteScheduledEventForSource, getRecurrenceRulesById, parseRecurrenceRuleForApi, saveRecurrenceRule, syncEventToSchedule, type ExactScheduleOccurrenceRangeInput } from '../services/schedulerService';
import { dateRangeInTimeZone, isValidTimeZone, resolveTimeZone, zonedDateTimeToUtc } from '../lib/timezone';
import { publicationForStart } from '../lib/publication';
import { assertNoLinkedBookingChange, cancelLinkedBookings, BookingError } from '../services/resourceBookingService';

const scheduleDateSchema = z.string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Schedule dates must use YYYY-MM-DD')
  .refine(value => {
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  }, 'Invalid schedule date');
const scheduleTimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Schedule times must use HH:mm');
const occurrenceRangeSchema = z.object({
  startDate: scheduleDateSchema,
  endDate: scheduleDateSchema,
  startTime: scheduleTimeSchema,
  endTime: scheduleTimeSchema,
}).refine(range => `${range.endDate}T${range.endTime}` > `${range.startDate}T${range.startTime}`, {
  message: 'Occurrence end must be after its start',
  path: ['endDate'],
});


const recurrenceRuleSchema = z.object({
  frequency: z.enum(['none', 'daily', 'weekly', 'monthly', 'yearly']).optional(),
  interval: z.number().int().positive().optional(),
  daysOfWeek: z.array(z.string()).optional(),
  dayOfMonth: z.number().int().min(1).max(31).nullable().optional(),
  monthOfYear: z.number().int().min(1).max(12).nullable().optional(),
  startsAt: z.string().optional(),
  endsAt: z.string().nullable().optional(),
  count: z.number().int().positive().nullable().optional(),
}).nullable().optional();

const baseEventSchema = z.object({
  title: z.string().trim().min(1, 'Title required').max(191),
  description: z.string().trim().max(20_000).optional().default(''),
  date: z.string().min(1, 'Date required'),
  endDate: z.string().min(1, 'End date required'),
  time: z.string().min(1, 'Time required'),
  endTime: z.string().optional(),
  location: z.string().trim().min(1, 'Location required').max(191),
  contactEmail: z.string().trim().max(191).email().optional().or(z.literal('')),
  contactPhone: z.string().optional(),
  type: z.enum(['service', 'meeting', 'conference', 'outreach', 'fellowship']),
  status: z.enum(['upcoming', 'ongoing', 'completed', 'cancelled']).optional().default('upcoming'),
  attendeeCount: z.number().optional().default(0),
  churchId: z.string().trim().max(191).optional(),
  requiresTicket: z.boolean().optional().default(false),
  isFree: z.boolean().optional().default(true),
  ticketPrice: z.number().finite().min(0).max(20_000_000).nullable().optional(),
  ticketCategories: ticketCategoriesInput.optional(),
  replaceOverallTicketCap: z.literal(true).optional(),
  currency: z.enum(['MWK', 'KES']).optional(),
  totalTickets: z.number().int().min(0).max(1_000_000).optional(),
  ticketSalesCutoff: z.string().optional(),
  allowPublicTicketing: z.boolean().optional().default(false),
  imageUrl: z.string().nullable().optional(),
  scopeType: z.enum(['one_church', 'selected_churches', 'all_churches']).optional().default('one_church'),
  churchIds: z.array(z.string().min(1)).optional(),
  deliveryMode: z.enum(['now', 'scheduled']).default('now').optional(),
  removeScheduleSource: z.boolean().optional(),
  schedulePattern: z.enum(['repeat', 'custom_dates']).default('repeat').optional(),
  occurrenceDates: z.array(scheduleDateSchema).max(366).optional(),
  occurrenceRanges: z.array(occurrenceRangeSchema).max(366).optional(),
  timezone: z.string().refine(isValidTimeZone, 'Invalid IANA timezone').optional(),
  recurrenceRule: recurrenceRuleSchema,
});

const eventSchema = baseEventSchema
  .refine(data => data.scopeType !== 'one_church' || Boolean(data.churchId), {
    message: 'Church ID required',
    path: ['churchId'],
  })
  .refine(data => new Date(data.endDate) >= new Date(data.date), {
    message: 'End date must be on or after start date',
    path: ['endDate'],
  });

const bookTicketSchema = z.object({
  eventId: z.string().min(1),
  categoryId: z.string().min(1).max(191).optional(),
  memberId: z.string().optional(),
  paymentMethod: z.enum(['cash', 'mobile_money', 'card', 'bank_transfer']).optional().default('cash'),
  reference: z.string().trim().max(191).optional(),
  amount: z.number().finite().min(0).max(20_000_000).optional(),
  currency: z.enum(['MWK', 'KES']).optional(),
  transactionStatus: z.enum(['pending', 'completed', 'failed']).optional().default('completed'),
  ticketStatus: z.enum(['confirmed', 'pending', 'cancelled', 'used']).optional().default('confirmed'),
  notes: z.string().trim().max(2000).optional(),
  useExistingTransaction: z.boolean().optional(),
  existingTransactionId: z.string().optional(),
});

function actorChurchIds(req: Request) {
  const actor = req.user!;
  return getAccessibleChurchIds(actor.role ?? 'member', actor.churchId, actor.districts, actor.traditionalAuthorities, actor.regions, actor.userId);
}

async function eventMarket(churchIds: string[]) {
  const gateways = await Promise.all(churchIds.map(getPaymentGatewayByChurch));
  if (!gateways.length) throw new TicketSaleError(400, 'Select a church to determine the ticket currency.');
  if (gateways.some(gateway => gateway !== gateways[0])) {
    throw new TicketSaleError(400, 'Paid tickets must use churches in the same payment market.');
  }
  return gateways[0];
}

export async function getEventTicketCurrency(req: Request, res: Response): Promise<void> {
  const { churchId } = req.query;
  const accessible = await actorChurchIds(req);
  const selected = typeof churchId === 'string' ? churchId : accessible[0];
  if (!selected || !accessible.includes(selected)) throw new TicketSaleError(403, 'Select a church you can manage.');
  res.json({ success: true, data: { currency: getCurrency(await getPaymentGatewayByChurch(selected)) } });
}

function recurrenceOverlapMessage(
  startDate: string,
  endDate: string,
  recurrenceRule: z.infer<typeof recurrenceRuleSchema>,
): string | null {
  const frequency = recurrenceRule?.frequency ?? 'none';
  if (frequency === 'none') return null;
  const start = new Date(`${startDate}T00:00:00.000Z`);
  const end = new Date(`${endDate}T00:00:00.000Z`);
  const inclusiveDurationDays = Math.floor((end.getTime() - start.getTime()) / 86_400_000) + 1;
  const interval = Math.max(1, recurrenceRule?.interval ?? 1);
  const cadenceDays = frequency === 'daily' ? interval
    : frequency === 'weekly' ? interval * 7
      : frequency === 'monthly' ? interval * 28
        : interval * 365;
  return inclusiveDurationDays > cadenceDays
    ? `This ${inclusiveDurationDays}-day event overlaps when repeated ${frequency} every ${interval}. Choose a longer interval.`
    : null;
}

function validateOccurrenceRanges(ranges: ExactScheduleOccurrenceRangeInput[], now = new Date()): string | null {
  for (let index = 0; index < ranges.length; index += 1) {
    const startAt = new Date(ranges[index].startAt);
    const endAt = new Date(ranges[index].endAt);
    if (endAt <= startAt) return `Selected occurrence ${index + 1} must end after it starts.`;
    if (startAt < now) return `Selected occurrence ${index + 1} cannot start in the past.`;
    if (index > 0 && startAt < new Date(ranges[index - 1].endAt)) {
      return `Selected occurrence ${index + 1} overlaps the previous occurrence.`;
    }
  }
  return null;
}

const manualTicketSchema = bookTicketSchema.extend({
  attendeeType: z.enum(['member', 'guest']).optional().default('member'),
  affiliation: ticketAffiliationSchema.optional(),
  churchId: z.string().optional(),
  guestName: z.string().trim().max(120).regex(/^[^\x00-\x1F\x7F]*$/).optional(),
  guestEmail: z.string().trim().max(191).email('Valid guest email required').optional(),
  guestPhone: z.string().trim().max(40).regex(/^[+\d ().-]*$/).optional(),
});

type EventWithChurchLinks = {
  id: string;
  churchId: string;
  scopeType?: string | null;
  linkedChurches?: Array<{ churchId: string; church?: { id?: string; name: string } | null }>;
  church?: { id?: string; name: string } | null;
};

function uniqueStrings(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}

function intersection(left: string[], right: string[]): string[] {
  const rightSet = new Set(right);
  return left.filter(value => rightSet.has(value));
}

function getEventChurchIds(event: Pick<EventWithChurchLinks, 'churchId' | 'linkedChurches'>): string[] {
  const linkedIds = event.linkedChurches?.map(link => link.churchId) ?? [];
  return uniqueStrings(linkedIds.length > 0 ? linkedIds : [event.churchId]);
}

function decorateEventAvailability<T extends EventWithChurchLinks>(event: T, scopedChurchIds?: string[]) {
  const linkedChurches = event.linkedChurches ?? [];
  const allAvailableChurchIds = getEventChurchIds(event);
  const availableChurchIds = scopedChurchIds?.length
    ? intersection(allAvailableChurchIds, scopedChurchIds)
    : allAvailableChurchIds;
  const availableChurches = (linkedChurches.length > 0
    ? linkedChurches.map(link => ({ id: link.churchId, name: link.church?.name ?? 'Church' }))
    : [{ id: event.churchId, name: event.church?.name ?? 'Church' }])
    .filter(church => availableChurchIds.includes(church.id));

  return { ...event, availableChurchIds, availableChurches };
}

async function attachEventRecurrenceRules<T extends Array<{ id: string; recurrenceRuleId?: string | null }>>(events: T) {
  const rulesById = await getRecurrenceRulesById(events.map(event => event.recurrenceRuleId).filter((id): id is string => Boolean(id)));
  const eventIds = events.map(event => event.id);
  const schedules = eventIds.length > 0 ? await prisma.$queryRaw<Array<{
    id: string; sourceId: string; status: string; timezone: string; recurrenceRuleId: string | null;
  }>>`
    SELECT id, sourceId, status, timezone, recurrenceRuleId
    FROM scheduled_events
    WHERE sourceModule = 'events' AND sourceId IN (${Prisma.join(eventIds)})
  ` : [];
  const scheduleIds = schedules.map(schedule => schedule.id);
  const occurrences = scheduleIds.length > 0 ? await prisma.$queryRaw<Array<{
    id: string; scheduledEventId: string; occurrenceStartAt: Date; occurrenceEndAt: Date; status: string;
    generatedSourceModule: string | null; generatedSourceId: string | null;
  }>>`
    SELECT id, scheduledEventId, occurrenceStartAt, occurrenceEndAt, status,
           generatedSourceModule, generatedSourceId
    FROM scheduled_event_occurrences
    WHERE scheduledEventId IN (${Prisma.join(scheduleIds)})
    ORDER BY occurrenceStartAt ASC
  ` : [];
  const occurrencesBySchedule = new Map<string, typeof occurrences>();
  occurrences.forEach(occurrence => {
    const items = occurrencesBySchedule.get(occurrence.scheduledEventId) ?? [];
    items.push(occurrence);
    occurrencesBySchedule.set(occurrence.scheduledEventId, items);
  });
  const schedulesByEvent = new Map(schedules.map(schedule => [schedule.sourceId, schedule]));
  return events.map(event => ({
    ...event,
    recurrenceRule: event.recurrenceRuleId ? parseRecurrenceRuleForApi(rulesById.get(event.recurrenceRuleId)) : null,
    scheduledEvent: schedulesByEvent.has(event.id) ? {
      ...schedulesByEvent.get(event.id)!,
      occurrences: occurrencesBySchedule.get(schedulesByEvent.get(event.id)!.id) ?? [],
    } : null,
  })) as Array<T[number] & { recurrenceRule: ReturnType<typeof parseRecurrenceRuleForApi>; scheduledEvent: unknown }>;
}

function eventAccessWhere(churchIds: string[]): Prisma.EventWhereInput {
  return {
    OR: [
      { churchId: { in: churchIds } },
      { linkedChurches: { some: { churchId: { in: churchIds } } } },
    ],
  };
}

function resolveRequestedEventChurchIds(params: {
  scopeType?: string;
  primaryChurchId?: string | null;
  requestedChurchIds?: string[];
  accessibleChurchIds: string[];
}): { churchIds?: string[]; error?: string } {
  const scopeType = params.scopeType || 'one_church';
  let churchIds: string[] = [];

  if (scopeType === 'all_churches') {
    churchIds = params.accessibleChurchIds;
  } else if (scopeType === 'selected_churches') {
    churchIds = uniqueStrings(params.requestedChurchIds ?? []);
    if (churchIds.length === 0 && params.primaryChurchId) churchIds = [params.primaryChurchId];
  } else {
    churchIds = params.primaryChurchId ? [params.primaryChurchId] : [];
  }

  if (churchIds.length === 0) return { error: 'Select at least one church for this event' };

  const inaccessible = churchIds.filter(id => !params.accessibleChurchIds.includes(id));
  if (inaccessible.length > 0) return { error: 'Access denied to one or more selected churches' };

  return { churchIds };
}

async function eventOwnerHasFeature(eventId: string, featureName: string): Promise<boolean> {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: {
      church: { select: { ministryAdminId: true } },
    },
  });
  const ministryAdminId = event?.church?.ministryAdminId;
  return ministryAdminId ? hasFeature(ministryAdminId, featureName) : false;
}

function featureUnavailableMessage(featureName: string) {
  return `This event feature is not available in the current package. Please enable ${featureName.replace(/_/g, ' ')}.`;
}

export async function getEventSelect(req: Request, res: Response): Promise<void> {
  const userId = req.user?.userId;
  const churchId = req.user?.churchId;
  const roleName = req.user?.role ?? 'member';
  const filterChurchId = req.query.churchId as string | undefined;
  const eventId = typeof req.query.eventId === 'string' ? req.query.eventId : undefined;
  const requestedStatus = (req.query.status as string | undefined)?.trim();
  const filterStatus = requestedStatus && ['upcoming', 'ongoing', 'completed', 'cancelled', 'draft', 'schedule', 'all'].includes(requestedStatus)
    ? requestedStatus
    : 'current';

  if (!userId) {
    res.status(401).json({ success: false, message: 'Not authenticated' });
    return;
  }

  const churchIds = await getAccessibleChurchIds(
    roleName,
    churchId,
    req.user?.districts,
    req.user?.traditionalAuthorities,
    req.user?.regions,
    userId,
  );

  let scopedChurchIds = churchIds;
  if (filterChurchId) {
    if (!churchIds.includes(filterChurchId)) {
      res.json({ success: true, data: [] });
      return;
    }
    scopedChurchIds = [filterChurchId];
  }

  if (scopedChurchIds.length === 0) {
    res.json({ success: true, data: [] });
    return;
  }

  const where: Prisma.EventWhereInput = { AND: [eventAccessWhere(scopedChurchIds)] };
  if (eventId) where.id = eventId;
  (where.AND as Prisma.EventWhereInput[]).push(filterStatus === 'schedule' && roleName !== 'member'
    ? { recordType: 'scheduled_source' }
    : {
        publicationStatus: filterStatus === 'draft' && roleName !== 'member' ? 'draft' : 'published',
        recordType: { not: 'scheduled_source' },
      });
  if (filterStatus === 'current') {
    (where.AND as Prisma.EventWhereInput[]).push({ status: { in: ['upcoming', 'ongoing'] } });
  } else if (filterStatus === 'draft' || filterStatus === 'schedule') {
    (where.AND as Prisma.EventWhereInput[]).push({ status: { not: 'cancelled' } });
  } else if (filterStatus !== 'all') {
    (where.AND as Prisma.EventWhereInput[]).push({ status: filterStatus });
  }

  const events = await prisma.event.findMany({
    where,
    select: {
      id: true,
      title: true,
      date: true,
      time: true,
      churchId: true,
      scopeType: true,
      recurrenceRuleId: true,
      requiresTicket: true,
      status: true,
      linkedChurches: { select: { churchId: true, church: { select: { id: true, name: true } } } },
      church: { select: { id: true, name: true } },
    },
    orderBy: { date: 'desc' },
    take: 500,
  });

  const eventsWithRecurrence = await attachEventRecurrenceRules(events);
  res.json({ success: true, data: eventsWithRecurrence.map(event => decorateEventAvailability(event, scopedChurchIds)) });
}

export async function getEvents(req: Request, res: Response): Promise<void> {
  const userId = req.user?.userId;
  const churchId = req.user?.churchId;
  const roleName = req.user?.role ?? 'member';
  const filterChurchId = req.query.churchId as string | undefined;
  const startDate = req.query.startDate as string | undefined;
  const endDate = req.query.endDate as string | undefined;
  const requestedStatus = (req.query.status as string | undefined)?.trim();
  const filterStatus = requestedStatus && ['upcoming', 'ongoing', 'completed', 'cancelled', 'draft', 'schedule', 'all'].includes(requestedStatus)
    ? requestedStatus
    : 'current';
  const isSimple = req.query.simple === 'true'; // lightweight dropdown mode

  // Pagination
  const page  = Math.max(1, parseInt(req.query.page  as string) || 1);
  const limit = Math.min(parseInt(req.query.limit as string) || 50, 200);
  const skip  = (page - 1) * limit;
  
  if (!userId) {
    res.status(401).json({ success: false, message: 'Not authenticated' });
    return;
  }

  // Resolve accessible church IDs using the shared helper for all roles
  const churchIds = await getAccessibleChurchIds(
    roleName,
    churchId,
    req.user?.districts,
    req.user?.traditionalAuthorities,
    req.user?.regions,
    userId,
  );

  if (churchIds.length === 0) {
    res.json({ success: true, data: isSimple ? [] : {} });
    return;
  }

  // Apply church filter if provided
  let scopedChurchIds = churchIds;
  if (filterChurchId) {
    if (!churchIds.includes(filterChurchId)) {
      res.json({ success: true, data: isSimple ? [] : {} });
      return;
    }
    scopedChurchIds = [filterChurchId];
  }

  const whereClause: Prisma.EventWhereInput = { AND: [eventAccessWhere(scopedChurchIds)] };
  (whereClause.AND as Prisma.EventWhereInput[]).push(filterStatus === 'schedule' && roleName !== 'member'
    ? { recordType: 'scheduled_source' }
    : {
        publicationStatus: filterStatus === 'draft' && roleName !== 'member' ? 'draft' : 'published',
        recordType: { not: 'scheduled_source' },
      });
  if (filterStatus === 'current') {
    (whereClause.AND as Prisma.EventWhereInput[]).push({ status: { in: ['upcoming', 'ongoing'] } });
  } else if (filterStatus === 'draft' || filterStatus === 'schedule') {
    (whereClause.AND as Prisma.EventWhereInput[]).push({ status: { not: 'cancelled' } });
  } else if (filterStatus !== 'all') {
    (whereClause.AND as Prisma.EventWhereInput[]).push({ status: filterStatus });
  }

  // Apply date filters
  if (startDate || endDate) {
    const timezone = await resolveTimeZone({ req, churchId: filterChurchId ?? churchId });
    (whereClause.AND as Prisma.EventWhereInput[]).push({ date: dateRangeInTimeZone(startDate, endDate, timezone) });
  }

  if (isSimple) {
    // Lightweight mode for dropdowns — only id, title, date, time, churchId
    // No pagination, no grouping, no ticket lookup
    const events = await prisma.event.findMany({
      where: whereClause,
      select: {
        id: true,
        title: true,
        date: true,
        time: true,
        churchId: true,
        scopeType: true,
        recurrenceRuleId: true,
        publicationStatus: true,
        publishAt: true,
        publishedAt: true,
        recordType: true,
        sourceEventId: true,
        scheduledOccurrenceId: true,
        requiresTicket: true,
        linkedChurches: { select: { churchId: true, church: { select: { id: true, name: true } } } },
        church: { select: { id: true, name: true } },
        program: { select: { id: true } },
      },
      orderBy: { date: 'desc' },
      take: 500,
    });
    const eventsWithRecurrence = await attachEventRecurrenceRules(events);
    res.json({ success: true, data: eventsWithRecurrence.map(event => decorateEventAvailability(event, scopedChurchIds)) });
    return;
  }
  const [events, total] = await Promise.all([
    prisma.event.findMany({
      where: whereClause,
      // Exclude heavy Text fields (description) from list view — fetch on demand via getEvent
      select: {
        id: true,
        title: true,
        date: true,
        endDate: true,
        time: true,
        endTime: true,
        location: true,
        type: true,
        status: true,
        attendeeCount: true,
        requiresTicket: true,
        isFree: true,
        ticketPrice: true,
        ticketCategories: publicCategorySelection,
        currency: true,
        totalTickets: true,
        ticketsSold: true,
        ticketSalesCutoff: true,
        allowPublicTicketing: true,
        imageUrl: true,
        churchId: true,
        scopeType: true,
        recurrenceRuleId: true,
        createdById: true,
        createdAt: true,
        updatedAt: true,
        contactEmail: true,
        contactPhone: true,
        publicationStatus: true,
        publishAt: true,
        publishedAt: true,
        recordType: true,
        sourceEventId: true,
        scheduledOccurrenceId: true,
        linkedChurches: { select: { churchId: true, church: { select: { id: true, name: true } } } },
        church: { select: { id: true, name: true } },
      },
      orderBy: { date: 'asc' },
      skip,
      take: limit,
    }),
    prisma.event.count({ where: whereClause }),
  ]);

  // Fetch all user tickets in one query
  const eventIds = events.map(e => e.id);
  const userTickets = await prisma.eventTicket.findMany({
    where: { eventId: { in: eventIds }, userId },
    select: { eventId: true, id: true, ticketNumber: true },
  });

  // Create a Map for O(1) lookup
  const ticketMap = new Map(userTickets.map(t => [t.eventId, { id: t.id, ticketNumber: t.ticketNumber }]));

  // Map events with ticket status
  const eventsWithRecurrence = await attachEventRecurrenceRules(await withCategoryAvailability(events));
  const eventsWithTicketStatus = eventsWithRecurrence.map(event => {
    const ticket = ticketMap.get(event.id);
    return {
      ...decorateEventAvailability(event, scopedChurchIds),
      userHasTicket: !!ticket,
      userTicketId: ticket?.id,
      userTicketNumber: ticket?.ticketNumber,
    };
  });

  // Group by date ranges
  const grouped = groupByDateRanges(eventsWithTicketStatus);

  res.json({ success: true, data: grouped, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } });
}

export async function getPublicEvent(req: Request, res: Response): Promise<void> {
  const eventId = String(req.params.id);
  const event = await prisma.event.findUnique({ 
    where: { id: eventId },
    include: {
      ticketCategories: publicCategorySelection,
      church: { select: { id: true, name: true, ministryAdminId: true } },
      linkedChurches: { select: { churchId: true, church: { select: { id: true, name: true } } } },
    }
  });
  
  if (!event) { 
    res.status(404).json({ success: false, message: 'Event not found' }); 
    return; 
  }
  if (event.publicationStatus !== 'published') {
    res.status(404).json({ success: false, message: 'Event not found' });
    return;
  }

  if (!(await eventOwnerHasFeature(event.id, 'event_public_links'))) {
    res.status(403).json({ success: false, message: featureUnavailableMessage('event_public_links') });
    return;
  }
  
  const [eventWithRecurrence] = await attachEventRecurrenceRules(await withCategoryAvailability([event]));
  res.json({ success: true, data: decorateEventAvailability(eventWithRecurrence) });
}

export async function getEvent(req: Request, res: Response): Promise<void> {
  const churchIds = await actorChurchIds(req);
  const event = await prisma.event.findFirst({
    where: { id: String(req.params.id), AND: [eventAccessWhere(churchIds)] },
    include: {
      ticketCategories: publicCategorySelection,
      church: { select: { id: true, name: true } },
      linkedChurches: { select: { churchId: true, church: { select: { id: true, name: true } } } },
    },
  });
  if (!event) { res.status(404).json({ success: false, message: 'Event not found' }); return; }
  if (req.user?.role === 'member' && event.publicationStatus !== 'published') {
    res.status(404).json({ success: false, message: 'Event not found' });
    return;
  }
  const [eventWithRecurrence] = await attachEventRecurrenceRules(await withCategoryAvailability([event]));
  res.json({ success: true, data: decorateEventAvailability(eventWithRecurrence) });
}

export async function createEvent(req: Request, res: Response): Promise<void> {
  const userId = req.user!.userId;
  
  // Check if user has events_management feature
  const { hasFeature, checkEventLimit } = await import('../lib/packageChecker');
  if (!(await hasFeature(userId, 'events_management'))) {
    res.status(403).json({ success: false, message: 'Your package does not include Events Management. Please upgrade to access this feature.' });
    return;
  }

  // Check max_events_per_month limit from Package table
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { ministryAdminId: true, role: { select: { name: true } } } });
  const ministryAdminId = user?.role?.name === 'ministry_admin' ? userId : user?.ministryAdminId;
  if (ministryAdminId) {
    const limitCheck = await checkEventLimit(ministryAdminId);
    if (!limitCheck.allowed) {
      res.status(403).json({ success: false, message: limitCheck.message || 'Event limit reached for this month' });
      return;
    }
  }
  
  const parsed = eventSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ success: false, message: parsed.error.errors[0].message }); return; }

  const {
    churchId: targetChurchId,
    scopeType,
    churchIds: requestedChurchIds,
    deliveryMode,
    removeScheduleSource,
    schedulePattern = 'repeat',
    occurrenceDates,
    occurrenceRanges,
    recurrenceRule,
    timezone: requestedTimezone,
    ticketCategories,
    replaceOverallTicketCap: _replaceOverallTicketCap,
    ...eventData
  } = parsed.data;
  if (ticketCategories?.length) {
    if (!eventData.requiresTicket || ticketCategories.some(category => category.id)) {
      throw new TicketSaleError(400, 'Enable tickets before adding new ticket categories.');
    }
    const active = ticketCategories.filter(category => !category.archived);
    if (!active.length) throw new TicketSaleError(400, 'Add at least one active ticket category.');
    eventData.isFree = active.every(category => category.priceMinor === 0);
    eventData.ticketPrice = Math.min(...active.map(category => category.priceMinor)) / 100;
    delete eventData.totalTickets;
  }
  const mode = deliveryMode ?? 'now';
  const usesExactDates = mode === 'scheduled' && schedulePattern === 'custom_dates';

  if (usesExactDates && (!occurrenceRanges?.length && !occurrenceDates?.length)) {
    res.status(400).json({ success: false, message: 'Add at least one event occurrence.' });
    return;
  }

  if ((mode !== 'scheduled' || usesExactDates) && hasRecurringRule(recurrenceRule)) {
    res.status(400).json({ success: false, message: 'Recurrence is only available when delivery mode is Schedule.' });
    return;
  }
  const overlapMessage = mode === 'scheduled' && !usesExactDates
    ? recurrenceOverlapMessage(eventData.date, eventData.endDate, recurrenceRule)
    : null;
  if (overlapMessage) {
    res.status(400).json({ success: false, message: overlapMessage });
    return;
  }

  if (mode === 'scheduled') {
    const scheduleAccess = await assertScheduleAccess(req, recurrenceRule ?? null, 'create', usesExactDates);
    if (!scheduleAccess.allowed) {
      res.status(403).json({ success: false, message: scheduleAccess.message });
      return;
    }
  }

  if (eventData.requiresTicket && !(await hasFeature(userId, 'event_ticketing'))) {
    res.status(403).json({ success: false, message: featureUnavailableMessage('event_ticketing') });
    return;
  }
  if (eventData.allowPublicTicketing) {
    if (!(await hasFeature(userId, 'event_public_links'))) {
      res.status(403).json({ success: false, message: featureUnavailableMessage('event_public_links') });
      return;
    }
    if (!(await hasFeature(userId, 'event_guest_booking'))) {
      res.status(403).json({ success: false, message: featureUnavailableMessage('event_guest_booking') });
      return;
    }
  }
  if (eventData.requiresTicket && !eventData.isFree && !(await hasFeature(userId, 'event_online_payments'))) {
    res.status(403).json({ success: false, message: featureUnavailableMessage('event_online_payments') });
    return;
  }

  const accessibleChurchIds = await getAccessibleChurchIds(
    req.user?.role ?? 'member',
    req.user?.churchId,
    req.user?.districts,
    req.user?.traditionalAuthorities,
    req.user?.regions,
    userId,
  );
  const resolvedScope = resolveRequestedEventChurchIds({
    scopeType,
    primaryChurchId: targetChurchId,
    requestedChurchIds,
    accessibleChurchIds,
  });
  if (resolvedScope.error || !resolvedScope.churchIds) {
    res.status(403).json({ success: false, message: resolvedScope.error || 'Invalid event church availability' });
    return;
  }
  const eventChurchIds = resolvedScope.churchIds;
  const primaryChurchId = eventChurchIds[0];
  const timezone = await resolveTimeZone({ req, explicit: requestedTimezone, churchId: primaryChurchId, ministryAdminId });
  const normalizedRanges = occurrenceRanges?.length ? occurrenceRanges : occurrenceDates?.map(date => ({
    startDate: date,
    endDate: date,
    startTime: eventData.time,
    endTime: eventData.endTime || eventData.time,
  }));
  const exactOccurrenceRanges = usesExactDates
    ? buildExactScheduleOccurrenceRanges(normalizedRanges, timezone)
    : undefined;
  const rangeError = usesExactDates ? validateOccurrenceRanges(exactOccurrenceRanges ?? []) : null;
  if (rangeError) {
    res.status(400).json({ success: false, message: rangeError });
    return;
  }
  if (usesExactDates && normalizedRanges?.slice().sort((a, b) => a.startDate.localeCompare(b.startDate))[0]?.startDate !== eventData.date) {
    res.status(400).json({ success: false, message: 'Event start date must match the first selected schedule date.' });
    return;
  }

  if (eventData.requiresTicket) {
    eventData.currency = getCurrency(eventData.isFree
      ? await getPaymentGatewayByChurch(primaryChurchId)
      : await eventMarket(eventChurchIds)) as 'MWK' | 'KES';
  }
  // Check if event requires payment and if Kenya account has subaccount
  if (!eventData.isFree && eventData.requiresTicket) {
    if (eventData.currency === 'KES') {
      const subaccountCount = await prisma.subaccount.count({
        where: { churchId: { in: eventChurchIds } }
      });
      
      if (subaccountCount !== eventChurchIds.length) {
        res.status(400).json({ 
          success: false, 
          message: 'To create paid ticket events, every selected church needs a Paystack subaccount first. Please go to Branches > Finance account management.' 
        });
        return;
      }
    }
  }

  const recurrenceRuleId = mode === 'scheduled' && !usesExactDates
    ? await saveRecurrenceRule(recurrenceRule ?? null, new Date(eventData.date))
    : null;
  const eventStartAt = exactOccurrenceRanges?.[0]?.startAt
    ? new Date(exactOccurrenceRanges[0].startAt)
    : zonedDateTimeToUtc(eventData.date, eventData.time, timezone);
  const publication = mode === 'scheduled'
    ? publicationForStart(eventStartAt)
    : { publicationStatus: 'published' as const, publishAt: new Date(), publishedAt: new Date() };

  const event = await prisma.event.create({
    data: {
      ...eventData,
      ...(ticketCategories?.length ? { ticketCategories: { create: ticketCategories.map(categoryWrite) } } : {}),
      churchId: primaryChurchId,
      scopeType,
      recurrenceRuleId,
      date: new Date(eventData.date),
      endDate: new Date(eventData.endDate),
      ticketSalesCutoff: eventData.ticketSalesCutoff && eventData.ticketSalesCutoff !== '' 
        ? new Date(eventData.ticketSalesCutoff) 
        : null,
      createdById: req.user!.userId,
      ...publication,
      recordType: mode === 'scheduled' ? 'scheduled_source' : 'direct',
      linkedChurches: {
        create: eventChurchIds.map(churchId => ({ churchId })),
      },
    },
    include: {
      church: { select: { id: true, name: true, ministryAdminId: true } },
      linkedChurches: { select: { churchId: true, church: { select: { id: true, name: true } } } },
    },
  });
  if (mode === 'scheduled') {
    await syncEventToSchedule({ ...event, timezone }, exactOccurrenceRanges);
    await materializeUpcomingEventDrafts();
  }

  res.status(201).json({ success: true, data: decorateEventAvailability(event) });

  // Immediate events notify now; scheduled drafts notify when the publication worker publishes them.
  if (publication.publicationStatus === 'published') {
  const church = await prisma.church.findUnique({ where: { id: primaryChurchId }, select: { name: true } });
  queueChurchPush(
    primaryChurchId,
    `${church?.name || 'Your Church'} · New Event`,
    `${event.title} on ${new Date(event.date).toLocaleDateString()}`,
    { type: 'event_created', eventId: event.id, churchId: primaryChurchId }
  ).catch(err => console.error('[Event] Failed to queue push:', err));

  queueChurchMemberEmails({
    churchId: primaryChurchId,
    subject: `${church?.name || 'Your Church'} - New Event: ${event.title}`,
    buildHtml: member => eventCreatedTemplate({
      firstName: member.firstName,
      eventTitle: event.title,
      eventDate: new Date(event.date).toLocaleDateString(),
      eventEndDate: new Date(event.endDate).toLocaleDateString(),
      eventTime: event.time,
      eventLocation: event.location,
      description: event.description || undefined,
      churchName: church?.name || 'Your Church',
    }),
    emailType: 'notification',
  }).catch(err => console.error('[Event] Failed to queue member emails:', err));

  // Refresh reminder cache immediately so new event appears without waiting for nightly cron
  refreshReminderCache().catch(err => console.error('[Event] Failed to refresh reminder cache:', err));
  }
}

export async function updateEvent(req: Request, res: Response): Promise<void> {
  const parsed = baseEventSchema.partial().safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ success: false, message: parsed.error.errors[0].message }); return; }

  const eventId = String(req.params.id);
  const oldEvent = await prisma.event.findUnique({ where: { id: eventId } });
  if (!oldEvent) { res.status(404).json({ success: false, message: 'Event not found' }); return; }
  if (!(await actorChurchIds(req)).includes(oldEvent.churchId)) {
    res.status(403).json({ success: false, message: 'You do not have access to edit this event.' });
    return;
  }
  const isGeneratedOccurrence = oldEvent.recordType === 'scheduled_occurrence'
    || Boolean(oldEvent.scheduledOccurrenceId && oldEvent.sourceEventId);
  if (isGeneratedOccurrence && ['deliveryMode', 'schedulePattern', 'occurrenceDates', 'occurrenceRanges', 'recurrenceRule']
    .some(field => Object.prototype.hasOwnProperty.call(req.body, field))) {
    res.status(400).json({ success: false, message: 'Edit this draft event individually. Use Edit Scheduler to change the remaining series.' });
    return;
  }
  const {
    churchIds: requestedChurchIds,
    scopeType,
    churchId: targetChurchId,
    deliveryMode,
    removeScheduleSource,
    schedulePattern,
    occurrenceDates,
    occurrenceRanges,
    recurrenceRule,
    timezone: requestedTimezone,
    ticketCategories,
    replaceOverallTicketCap,
    ...eventData
  } = parsed.data;
  if (ticketCategories?.length) {
    const active = ticketCategories.filter(category => !category.archived);
    if (active.length) {
      eventData.isFree = active.every(category => category.priceMinor === 0);
      eventData.ticketPrice = Math.min(...active.map(category => category.priceMinor)) / 100;
    }
  }
  const mode = deliveryMode ?? undefined;
  const usesExactDates = mode === 'scheduled' && schedulePattern === 'custom_dates';

  if (usesExactDates && (!occurrenceRanges?.length && !occurrenceDates?.length)) {
    res.status(400).json({ success: false, message: 'Add at least one event occurrence.' });
    return;
  }
  const userId = req.user!.userId;
  const nextRequiresTicket = eventData.requiresTicket ?? oldEvent.requiresTicket;
  const nextIsFree = eventData.isFree ?? oldEvent.isFree;
  const nextAllowPublicTicketing = eventData.allowPublicTicketing ?? oldEvent.allowPublicTicketing;

  if (nextRequiresTicket && !(await hasFeature(userId, 'event_ticketing'))) {
    res.status(403).json({ success: false, message: featureUnavailableMessage('event_ticketing') });
    return;
  }
  if (nextAllowPublicTicketing) {
    if (!(await hasFeature(userId, 'event_public_links'))) {
      res.status(403).json({ success: false, message: featureUnavailableMessage('event_public_links') });
      return;
    }
    if (!(await hasFeature(userId, 'event_guest_booking'))) {
      res.status(403).json({ success: false, message: featureUnavailableMessage('event_guest_booking') });
      return;
    }
  }
  if (nextRequiresTicket && !nextIsFree && !(await hasFeature(userId, 'event_online_payments'))) {
    res.status(403).json({ success: false, message: featureUnavailableMessage('event_online_payments') });
    return;
  }

  if ((mode !== 'scheduled' || usesExactDates) && hasRecurringRule(recurrenceRule)) {
    res.status(400).json({ success: false, message: 'Recurrence is only available when delivery mode is Schedule.' });
    return;
  }
  const nextStartDateForRecurrence = eventData.date ?? oldEvent.date.toISOString().slice(0, 10);
  const nextEndDateForRecurrence = eventData.endDate ?? oldEvent.endDate.toISOString().slice(0, 10);
  const overlapMessage = mode === 'scheduled' && !usesExactDates
    ? recurrenceOverlapMessage(nextStartDateForRecurrence, nextEndDateForRecurrence, recurrenceRule)
    : null;
  if (overlapMessage) {
    res.status(400).json({ success: false, message: overlapMessage });
    return;
  }

  const existingSchedule = await prisma.$queryRaw<Array<{ recurrenceRuleId: string | null; timezone: string }>>`
    SELECT recurrenceRuleId, timezone
    FROM scheduled_events
    WHERE sourceModule = 'events' AND sourceId = ${eventId}
    LIMIT 1
  `;
  const existingRecurrenceRuleId = existingSchedule[0]?.recurrenceRuleId ?? oldEvent.recurrenceRuleId;
  const hasDeliveryMode = Object.prototype.hasOwnProperty.call(req.body, 'deliveryMode');
  const shouldSchedule = mode === 'scheduled';
  const shouldClearSchedule = hasDeliveryMode && mode !== 'scheduled';

  if (shouldSchedule) {
    const scheduleAction = existingSchedule.length > 0 ? 'update' : 'create';
    const scheduleAccess = await assertScheduleAccess(req, recurrenceRule ?? null, scheduleAction, usesExactDates);
    if (!scheduleAccess.allowed) {
      res.status(403).json({ success: false, message: scheduleAccess.message });
      return;
    }
  } else if (shouldClearSchedule && (existingSchedule.length > 0 || oldEvent.recurrenceRuleId)) {
    const scheduleAccess = await assertScheduleAccess(req, null, 'delete');
    if (!scheduleAccess.allowed) {
      res.status(403).json({ success: false, message: scheduleAccess.message });
      return;
    }
  }

  if (removeScheduleSource && shouldClearSchedule && oldEvent.recordType === 'scheduled_source') {
    await deleteScheduledEventForSource('events', eventId);
    await prisma.event.delete({ where: { id: eventId } });
    res.json({ success: true, data: null, message: 'Event scheduler and unpublished drafts deleted' });
    return;
  }

  const hasBodyKey = (key: string) => Object.prototype.hasOwnProperty.call(req.body, key);
  const shouldUpdateScope = hasBodyKey('scopeType') || hasBodyKey('churchId') || hasBodyKey('churchIds');
  let nextEventChurchIds: string[] | undefined;
  let nextPrimaryChurchId: string | undefined;

  if (shouldUpdateScope) {
    const accessibleChurchIds = await getAccessibleChurchIds(
      req.user?.role ?? 'member',
      req.user?.churchId,
      req.user?.districts,
      req.user?.traditionalAuthorities,
      req.user?.regions,
      req.user!.userId,
    );
    const resolvedScope = resolveRequestedEventChurchIds({
      scopeType: scopeType ?? oldEvent.scopeType,
      primaryChurchId: targetChurchId ?? oldEvent.churchId,
      requestedChurchIds,
      accessibleChurchIds,
    });
    if (resolvedScope.error || !resolvedScope.churchIds) {
      res.status(403).json({ success: false, message: resolvedScope.error || 'Invalid event church availability' });
      return;
    }
    nextEventChurchIds = resolvedScope.churchIds;
    nextPrimaryChurchId = nextEventChurchIds[0];
  }

  const scheduleTimezone = shouldSchedule
    ? requestedTimezone
      ? await resolveTimeZone({ req, explicit: requestedTimezone, churchId: nextPrimaryChurchId ?? oldEvent.churchId })
      : existingSchedule[0]?.timezone ?? await resolveTimeZone({ req, churchId: nextPrimaryChurchId ?? oldEvent.churchId })
    : null;
  const nextEventDate = eventData.date ?? oldEvent.date.toISOString().slice(0, 10);
  const normalizedRanges = occurrenceRanges?.length ? occurrenceRanges : occurrenceDates?.map(date => ({
    startDate: date,
    endDate: date,
    startTime: eventData.time ?? oldEvent.time,
    endTime: eventData.endTime ?? oldEvent.endTime ?? eventData.time ?? oldEvent.time,
  }));
  const exactOccurrenceRanges = usesExactDates
    ? buildExactScheduleOccurrenceRanges(normalizedRanges, scheduleTimezone ?? 'UTC')
    : undefined;
  const rangeError = usesExactDates ? validateOccurrenceRanges(exactOccurrenceRanges ?? []) : null;
  if (rangeError) {
    res.status(400).json({ success: false, message: rangeError });
    return;
  }
  if (usesExactDates && normalizedRanges?.slice().sort((a, b) => a.startDate.localeCompare(b.startDate))[0]?.startDate !== nextEventDate) {
    res.status(400).json({ success: false, message: 'Event start date must match the first selected schedule date.' });
    return;
  }
  const bookingRelevantChange = (
    (eventData.date !== undefined && eventData.date !== oldEvent.date.toISOString().slice(0, 10)) ||
    (eventData.endDate !== undefined && eventData.endDate !== oldEvent.endDate.toISOString().slice(0, 10)) ||
    (eventData.time !== undefined && eventData.time !== oldEvent.time) ||
    (eventData.endTime !== undefined && eventData.endTime !== oldEvent.endTime) ||
    (nextPrimaryChurchId !== undefined && nextPrimaryChurchId !== oldEvent.churchId)
  );
  if (eventData.status !== 'cancelled') {
    try { await assertNoLinkedBookingChange('event', eventId, bookingRelevantChange); }
    catch (error) {
      if (error instanceof BookingError) { res.status(error.statusCode).json({ success: false, message: error.message }); return; }
      throw error;
    }
  }
  
  // Delete old image if exists and new imageUrl is different
  if (oldEvent.imageUrl && eventData.imageUrl !== undefined && eventData.imageUrl !== oldEvent.imageUrl) {
    const oldPath = path.join(process.cwd(), oldEvent.imageUrl);
    if (fs.existsSync(oldPath)) {
      fs.unlinkSync(oldPath);
    }
  }

  const recurrenceRuleId = shouldSchedule
    ? await saveRecurrenceRule(usesExactDates ? null : recurrenceRule ?? null, eventData.date ? new Date(eventData.date) : oldEvent.date, existingRecurrenceRuleId)
    : shouldClearSchedule
      ? null
      : oldEvent.recurrenceRuleId;
  const nextStartAt = exactOccurrenceRanges?.[0]?.startAt
    ? new Date(exactOccurrenceRanges[0].startAt)
    : zonedDateTimeToUtc(nextEventDate, eventData.time ?? oldEvent.time, scheduleTimezone ?? 'UTC');
  const publicationUpdate = oldEvent.publicationStatus === 'draft'
    ? isGeneratedOccurrence
      ? { publicationStatus: 'draft' as const, publishAt: nextStartAt, publishedAt: null }
      : shouldSchedule
      ? publicationForStart(nextStartAt)
      : { publicationStatus: 'published' as const, publishAt: new Date(), publishedAt: new Date() }
    : {};

  delete eventData.currency;
  if (nextRequiresTicket) {
    const marketChurches = nextEventChurchIds ?? getEventChurchIds({
      churchId: oldEvent.churchId,
      linkedChurches: await prisma.eventChurch.findMany({ where: { eventId }, select: { churchId: true } }),
    });
    eventData.currency = getCurrency(nextIsFree
      ? await getPaymentGatewayByChurch(nextPrimaryChurchId ?? oldEvent.churchId)
      : await eventMarket(marketChurches)) as 'MWK' | 'KES';
  }
  const event = await withEventInventory(eventId, async db => {
    const current = await db.event.findUniqueOrThrow({ where: { id: eventId }, select: { currency: true, totalTickets: true } });
    const stored = await db.eventTicketCategory.findMany({ where: { eventId }, select: { id: true } });
    const usesCategories = stored.length > 0 || Boolean(ticketCategories?.length);
    if (usesCategories && ticketCategories?.length && current.totalTickets && !replaceOverallTicketCap) {
      throw new TicketSaleError(409, 'Confirm that ticket categories should replace the existing overall ticket limit.');
    }
    const clearOverallCap = usesCategories && Boolean(ticketCategories?.length);
    if (usesCategories) delete eventData.totalTickets;
    const currentCurrency = current.currency === 'KSH' ? 'KES' : current.currency;
    if (eventData.currency && currentCurrency && eventData.currency !== currentCurrency &&
      (stored.length || await db.eventTicket.count({ where: { eventId } }) ||
        await db.pendingTransaction.count({ where: { eventId, type: 'event_ticket', status: 'pending', expiresAt: { gt: new Date() } } }))) {
      throw new TicketSaleError(409, 'Currency cannot be changed after ticket categories are configured.');
    }
    if (eventData.requiresTicket === false) await checkTicketStock(db, eventId, 0, null, null, 0);
    if (ticketCategories) {
      const ids = new Set(stored.map(category => category.id));
      if (ticketCategories.some(category => category.id && !ids.has(category.id))) {
        throw new TicketSaleError(400, 'A ticket category does not belong to this event.');
      }
      const submitted = new Set(ticketCategories.map(category => category.id));
      if (stored.some(category => !submitted.has(category.id))) {
        throw new TicketSaleError(409, 'Reload the event before editing categories. Archive categories instead of removing them.');
      }
      for (const category of ticketCategories) {
        if (category.id) {
          await checkTicketStock(db, eventId, null, category.id, category.capacity, 0);
          await db.eventTicketCategory.update({ where: { id: category.id }, data: categoryWrite(category) });
        } else {
          await db.eventTicketCategory.create({ data: { ...categoryWrite(category), eventId } });
        }
      }
    }
    if (eventData.totalTickets) await checkTicketStock(db, eventId, eventData.totalTickets, null, null, 0);
    return db.event.update({
    where: { id: eventId },
    data: {
      ...eventData,
      ...publicationUpdate,
      ...(shouldSchedule ? { recordType: 'scheduled_source', sourceEventId: null } : {}),
      ...(shouldClearSchedule ? { recordType: 'direct', sourceEventId: null, scheduledOccurrenceId: null } : {}),
      recurrenceRuleId,
      ...(nextPrimaryChurchId ? { churchId: nextPrimaryChurchId } : {}),
      ...(hasBodyKey('scopeType') ? { scopeType } : {}),
      date: eventData.date ? new Date(eventData.date) : undefined,
      endDate: eventData.endDate ? new Date(eventData.endDate) : undefined,
      ticketSalesCutoff: eventData.ticketSalesCutoff !== undefined
        ? (eventData.ticketSalesCutoff === '' ? null : new Date(eventData.ticketSalesCutoff))
        : undefined,
      totalTickets: clearOverallCap ? null : eventData.totalTickets !== undefined
        ? (eventData.totalTickets === 0 ? null : eventData.totalTickets)
        : undefined,
      ticketPrice: eventData.ticketPrice !== undefined
        ? (eventData.ticketPrice === null ? null : eventData.ticketPrice)
        : undefined,
      ...(nextEventChurchIds ? {
        linkedChurches: {
          deleteMany: {},
          create: nextEventChurchIds.map(churchId => ({ churchId })),
        },
      } : {}),
    },
    include: {
      church: { select: { id: true, name: true, ministryAdminId: true } },
      linkedChurches: { select: { churchId: true, church: { select: { id: true, name: true } } } },
    },
    });
  });
  if (shouldSchedule) {
    await syncEventToSchedule({ ...event, timezone: scheduleTimezone ?? 'UTC' }, exactOccurrenceRanges);
    await materializeUpcomingEventDrafts();
  } else if (shouldClearSchedule) {
    await deleteScheduledEventForSource('events', eventId);
    if (oldEvent.recurrenceRuleId && existingSchedule.length === 0) {
      saveRecurrenceRule(null, oldEvent.date, oldEvent.recurrenceRuleId)
        .catch(err => console.error('[Scheduler] Failed to delete orphaned event recurrence:', err));
    }
  }
  if (event.status === 'cancelled') await cancelLinkedBookings('event', event.id);
  res.json({ success: true, data: decorateEventAvailability(event) });

  // Refresh reminder cache if date changed so reminders stay accurate
  if (eventData.date) {
    refreshReminderCache().catch(err => console.error('[Event] Failed to refresh reminder cache on update:', err));
  }
}

export async function deleteEvent(req: Request, res: Response): Promise<void> {
  const userId = req.user?.userId;
  const roleName = req.user?.role ?? 'member';
  if (!userId) {
    res.status(401).json({ success: false, message: 'Not authenticated' });
    return;
  }

  const event = await prisma.event.findUnique({
    where: { id: String(req.params.id) },
    include: { linkedChurches: { select: { churchId: true } } },
  });
  if (!event) {
    res.status(404).json({ success: false, message: 'Event not found' });
    return;
  }

  const churchIds = await getAccessibleChurchIds(
    roleName,
    req.user?.churchId,
    req.user?.districts,
    req.user?.traditionalAuthorities,
    req.user?.regions,
    userId,
  );
  const eventChurchIds = getEventChurchIds(event);
  if (!eventChurchIds.some(churchId => churchIds.includes(churchId))) {
    res.status(403).json({ success: false, message: 'Access denied' });
    return;
  }

  if (event.status === 'cancelled') {
    await deleteScheduledEventForSource('events', event.id);
    await prisma.$transaction(async tx => {
      await tx.transaction.updateMany({ where: { eventId: event.id }, data: { eventId: null } });
      await tx.pendingTransaction.updateMany({ where: { eventId: event.id }, data: { eventId: null } });
      if (event.scheduledOccurrenceId) {
        await tx.$executeRaw`
          UPDATE scheduled_event_occurrences
          SET status = 'cancelled', generatedSourceModule = NULL, generatedSourceId = NULL, updatedAt = NOW(3)
          WHERE id = ${event.scheduledOccurrenceId}
        `;
      }
      await tx.event.delete({ where: { id: event.id } });
    });
    await cancelLinkedBookings('event', event.id);
    res.json({ success: true, message: 'Cancelled event permanently deleted' });
    return;
  }

  if (event.recordType === 'scheduled_source') {
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`
        DELETE draft
        FROM events draft
        JOIN scheduled_event_occurrences seo ON seo.id = draft.scheduledOccurrenceId
        JOIN scheduled_events se ON se.id = seo.scheduledEventId
        WHERE se.sourceModule = 'events' AND se.sourceId = ${event.id}
          AND draft.publicationStatus = 'draft'
      `;
      await tx.event.delete({ where: { id: event.id } });
    });
    await deleteScheduledEventForSource('events', event.id);
    await cancelLinkedBookings('event', event.id);
    res.json({ success: true, message: 'Event schedule and remaining drafts deleted' });
    return;
  }

  if (event.publicationStatus === 'draft' && event.recordType === 'scheduled_occurrence') {
    if (event.scheduledOccurrenceId) {
      await prisma.$executeRaw`
        UPDATE scheduled_event_occurrences
        SET status = 'cancelled', generatedSourceModule = NULL, generatedSourceId = NULL, updatedAt = NOW(3)
        WHERE id = ${event.scheduledOccurrenceId} AND status IN ('pending', 'failed')
      `;
    }
    await prisma.event.delete({ where: { id: event.id } });
    await cancelLinkedBookings('event', event.id);
    res.json({ success: true, message: 'Draft event deleted' });
    return;
  }

  await prisma.event.update({
    where: { id: event.id },
    data: { status: 'cancelled' },
  });
  await cancelLinkedBookings('event', event.id);
  cancelScheduledEventForSource('events', event.id).catch(err => console.error('[Scheduler] Failed to cancel event schedule:', err));
  res.json({ success: true, message: 'Event cancelled' });
}

export async function bookTicket(req: Request, res: Response): Promise<void> {
  const parsed = bookTicketSchema.safeParse(req.body);
  if (!parsed.success) { 
    console.log('Validation error:', parsed.error.errors);
    res.status(400).json({ success: false, message: parsed.error.errors[0].message, errors: parsed.error.errors }); 
    return; 
  }

  const { eventId, memberId, categoryId } = parsed.data;
  const userId = req.user!.userId;
  const roleName = req.user?.role ?? 'member';
  const churchId = req.user!.churchId;
  
  // If memberId not provided and user is a member, use their own ID
  const targetUserId = roleName === 'member' ? userId : memberId;
  
  if (!targetUserId) {
    res.status(400).json({ success: false, message: 'memberId required' });
    return;
  }

  const event = await (prisma.event as any).findUnique({
    where: { id: eventId },
    include: { linkedChurches: { select: { churchId: true } } },
  });
  if (!event) { res.status(404).json({ success: false, message: 'Event not found' }); return; }
  if (event.publicationStatus !== 'published') {
    res.status(400).json({ success: false, message: 'This event is not open for booking yet' });
    return;
  }
  if (!(await eventOwnerHasFeature(event.id, 'event_ticketing'))) {
    res.status(403).json({ success: false, message: featureUnavailableMessage('event_ticketing') });
    return;
  }
  if (!event.requiresTicket) { res.status(400).json({ success: false, message: 'Event does not require tickets' }); return; }
  if (event.status === 'completed' || event.status === 'cancelled') {
    res.status(400).json({ success: false, message: 'Cannot book tickets for completed or cancelled events' }); return;
  }
  if (event.ticketSalesCutoff && new Date(event.ticketSalesCutoff) < new Date()) {
    res.status(400).json({ success: false, message: 'Ticket sales have ended' }); return;
  }

  const targetMember = await prisma.user.findUnique({ where: { id: targetUserId }, select: { id: true, churchId: true, status: true } });
  if (!targetMember || targetMember.status !== 'active') {
    res.status(404).json({ success: false, message: 'Member not found or inactive' });
    return;
  }
  const allowedChurchIds = event.linkedChurches?.length ? event.linkedChurches.map((link: any) => link.churchId) : [event.churchId];
  if (!targetMember.churchId || !allowedChurchIds.includes(targetMember.churchId)) {
    res.status(403).json({ success: false, message: 'This event is not available for this member church' });
    return;
  }
  if (targetUserId !== userId && (!req.user?.permissions?.includes('tickets:create') || !(await actorChurchIds(req)).includes(targetMember.churchId))) {
    throw new TicketSaleError(403, 'You do not have access to book for this member.');
  }

  const ticket = await withEventInventory(eventId, async db => {
    const { event: current, snapshot, capacity } = await resolveTicketCategory(db, eventId, categoryId);
    if (snapshot.unitPriceMinor > 0) throw new TicketSaleError(400, 'Use online payment to purchase this ticket.');
    const existing = await db.eventTicket.findFirst({
      where: { eventId, userId: targetUserId, categoryId: snapshot.categoryId, status: { not: 'cancelled' } },
    });
    if (existing) return existing;
    await checkTicketStock(db, eventId, current.totalTickets, snapshot.categoryId, capacity, 1);
    const [issued] = await issueTickets(db, current, snapshot, 1, {
      churchId: targetMember.churchId, userId: targetUserId, status: 'confirmed',
    });
    return issued;
  });

  res.status(201).json({ success: true, data: ticket });
}

export async function getMyTickets(req: Request, res: Response): Promise<void> {
  const userId = req.user!.userId;
  const tickets = await prisma.eventTicket.findMany({
    where: { userId },
    select: {
      id: true,
      ticketNumber: true,
      categoryName: true,
      categoryId: true,
      unitPriceMinor: true,
      ticketCurrency: true,
      status: true,
      createdAt: true,
      transactionId: true,
      eventId: true,
      event: {
        select: {
          title: true,
          date: true,
          time: true,
          location: true,
        },
      },
    },
    orderBy: { createdAt: 'desc' },
  });
  res.json({ success: true, data: tickets });
}

export async function getEventTickets(req: Request, res: Response): Promise<void> {
  const eventId = String(req.params.id);
  const accessibleChurchIds = await actorChurchIds(req);
  const accessible = await prisma.event.findFirst({
    where: { id: eventId, OR: [{ churchId: { in: accessibleChurchIds } }, { linkedChurches: { some: { churchId: { in: accessibleChurchIds } } } }] },
    include: certificateEventInclude,
  });
  if (!accessible) { res.status(404).json({ success: false, message: 'Event not found.' }); return; }
  const churchId = typeof req.query.churchId === 'string' ? req.query.churchId : undefined;
  const type = typeof req.query.type === 'string' ? req.query.type : undefined;

  const where: any = { eventId, churchId: { in: accessibleChurchIds } };
  if (churchId && churchId !== 'all') {
    if (!accessibleChurchIds.includes(churchId)) { res.status(403).json({ success: false, message: 'Access denied to this church.' }); return; }
    where.churchId = churchId;
  }
  if (type === 'guest') {
    where.isGuest = true;
  } else if (type === 'member') {
    where.isGuest = false;
  }

  const tickets = await prisma.eventTicket.findMany({
    where,
    select: {
      id: true,
      ticketNumber: true,
      categoryName: true,
      categoryId: true,
      unitPriceMinor: true,
      ticketCurrency: true,
      status: true,
      attended: true,
      attendedAt: true,
      createdAt: true,
      isGuest: true,
      guestName: true,
      guestEmail: true,
      guestPhone: true,
      guestGender: true,
      attendeeAffiliation: true,
      attendeeChurchId: true,
      attendeeChurchName: true,
      _count: { select: { attendanceParticipants: true } },
      attendanceParticipants: { select: { userId: true }, take: 1 },
      church: { select: { id: true, name: true } },
      user: { select: { id: true, firstName: true, lastName: true, email: true, phone: true, gender: true } },
      transaction: { select: { amount: true, baseAmount: true, currency: true, paymentMethod: true, status: true } },
    },
    orderBy: { createdAt: 'desc' },
  });
  const day = eventDayForInstant(accessible);
  const dailyAttendance = await prisma.eventAttendanceDay.findMany({ where: { eventId, day }, select: { attendeeKey: true, present: true } });
  const dailyStatus = new Map(dailyAttendance.map(row => [row.attendeeKey, row.present]));
  res.json({ success: true, data: tickets.map(({ attendanceParticipants, ...ticket }) => {
    const certificateUserId = ticket.user?.id ?? attendanceParticipants[0]?.userId ?? null;
    const key = attendeeKey({ id: ticket.id, userId: certificateUserId, eventTicketId: ticket.id });
    const present = dailyStatus.get(key);
    return { ...ticket, certificateUserId, checkedInToday: present === true, markedAbsentToday: present === false };
  }) });
}

export async function markAttendance(req: Request, res: Response): Promise<void> {
  const ticketId = String(req.params.ticketId);
  const { attended, day } = req.body;

  if (typeof attended !== 'boolean') {
    res.status(400).json({ success: false, message: 'attended must be a boolean' });
    return;
  }
  if (day !== undefined && (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day))) {
    res.status(400).json({ success: false, message: 'Choose a valid event day.' });
    return;
  }

  const churchIds = await actorChurchIds(req);
  const scope: Prisma.EventTicketWhereInput = { id: ticketId, churchId: { in: churchIds }, event: eventAccessWhere(churchIds) };
  const ticket = await prisma.eventTicket.findFirst({
    where: scope,
    select: { id: true, eventId: true, status: true, guestGender: true, _count: { select: { attendanceParticipants: true } } },
  });
  if (!ticket) {
    res.status(404).json({ success: false, message: 'Ticket not found' });
    return;
  }
  if (!['confirmed', 'used'].includes(ticket.status) || ticket._count.attendanceParticipants) {
    res.status(409).json({
      success: false,
      message: 'Only confirmed tickets that have not been scanned can be updated manually.',
    });
    return;
  }
  const updated = await withManualAttendance(ticket.eventId, day, async (tx, markDay) => {
    const change = await tx.eventTicket.updateMany({
      where: { ...scope, status: { in: ['confirmed', 'used'] }, attendanceParticipants: { none: {} }, attended: !attended },
      data: { attended, attendedAt: attended ? new Date() : null },
    });
    if (change.count) {
      const record = await tx.attendance.findFirst({ where: { eventId: ticket.eventId }, orderBy: { createdAt: 'asc' }, select: { id: true } });
      if (record) {
        await tx.attendance.updateMany({
          where: { id: record.id, ...(attended ? {} : { totalAttendees: { gt: 0 } }) },
          data: { totalAttendees: { increment: attended ? 1 : -1 } },
        });
        const genderField = ticket.guestGender === 'male' ? 'maleCount' : ticket.guestGender === 'female' ? 'femaleCount' : undefined;
        if (genderField) {
          await tx.attendance.updateMany({
            where: { id: record.id, ...(attended ? {} : { [genderField]: { gt: 0 } }) },
            data: { [genderField]: { increment: attended ? 1 : -1 } },
          });
        }
      }
    }
    const updatedTicket = await tx.eventTicket.findFirst({
      where: { ...scope, status: { in: ['confirmed', 'used'] }, attendanceParticipants: { none: {} } },
    });
    if (updatedTicket?.attended === attended) {
      await markDay(attendeeKey({ ...updatedTicket, eventTicketId: ticketId }), attended);
    }
    return updatedTicket;
  });
  if (!updated || updated.attended !== attended) {
    res.status(409).json({ success: false, message: 'The ticket changed during check-in. Reload the roster and try again.' });
    return;
  }
  res.json({ success: true, data: updated });
}

export async function cancelTicket(req: Request, res: Response): Promise<void> {
  const ticketId = String(req.params.ticketId);
  const userId = req.user?.userId;
  const roleName = req.user?.role ?? 'member';
  if (!userId) {
    res.status(401).json({ success: false, message: 'Not authenticated' });
    return;
  }

  const ticket = await prisma.eventTicket.findUnique({
    where: { id: ticketId },
    select: {
      id: true,
      eventId: true,
      ticketNumber: true,
      status: true,
      attended: true,
      event: {
        select: {
          id: true,
          churchId: true,
          linkedChurches: { select: { churchId: true } },
        },
      },
      attendanceParticipants: { select: { id: true }, take: 1 },
    },
  });

  if (!ticket) {
    res.status(404).json({ success: false, message: 'Ticket not found' });
    return;
  }

  const accessibleChurchIds = await getAccessibleChurchIds(
    roleName,
    req.user?.churchId,
    req.user?.districts,
    req.user?.traditionalAuthorities,
    req.user?.regions,
    userId,
  );
  const eventChurchIds = getEventChurchIds(ticket.event);
  if (!eventChurchIds.some(churchId => accessibleChurchIds.includes(churchId))) {
    res.status(403).json({ success: false, message: 'Access denied' });
    return;
  }

  if (ticket.status === 'cancelled') {
    res.json({ success: true, message: 'Ticket is already cancelled', data: ticket });
    return;
  }

  if (ticket.attended || ticket.status === 'used' || ticket.attendanceParticipants.length > 0) {
    res.status(400).json({
      success: false,
      message: 'This ticket has already been checked in. Remove the attendance record before cancelling it.',
    });
    return;
  }

  const [updatedTicket] = await prisma.$transaction([
    prisma.eventTicket.update({
      where: { id: ticketId },
      data: {
        status: 'cancelled',
        attended: false,
        attendedAt: null,
      },
      include: {
        church: { select: { id: true, name: true } },
        user: { select: { id: true, firstName: true, lastName: true, email: true } },
        transaction: { select: { amount: true, baseAmount: true, currency: true, paymentMethod: true } },
      },
    }),
    prisma.event.updateMany({
      where: { id: ticket.eventId, ticketsSold: { gt: 0 } },
      data: { ticketsSold: { decrement: 1 } },
    }),
  ]);

  res.json({ success: true, message: 'Ticket cancelled', data: updatedTicket });
}

export async function getManualTicketAffiliations(req: Request, res: Response): Promise<void> {
  const event = await prisma.event.findUnique({
    where: { id: String(req.params.id) },
    select: { id: true, churchId: true, requiresTicket: true, church: { select: { ministryAdminId: true } }, linkedChurches: { select: { churchId: true } } },
  });
  if (!event?.requiresTicket) throw new TicketSaleError(404, 'Ticketed event not found.');
  const listedIds = getEventChurchIds(event);
  const accessible = await actorChurchIds(req);
  if (!listedIds.some(id => accessible.includes(id))) throw new TicketSaleError(403, 'Access denied to this event.');
  if (!(await eventOwnerHasFeature(event.id, 'event_manual_payments'))) {
    throw new TicketSaleError(403, featureUnavailableMessage('event_manual_payments'));
  }
  const data = await listTicketAffiliations(event.church.ministryAdminId, listedIds);
  res.json({ success: true, data });
}

export async function createManualTicket(req: Request, res: Response): Promise<void> {
  const eventId = String(req.params.id);
  const parsed = manualTicketSchema.safeParse({ ...req.body, eventId });
  if (!parsed.success) { res.status(400).json({ success: false, message: parsed.error.errors[0].message }); return; }

  const { attendeeType, affiliation, memberId, categoryId, churchId, guestName, guestEmail, guestPhone, paymentMethod, reference, amount, transactionStatus, ticketStatus, notes, useExistingTransaction, existingTransactionId } = parsed.data;
  
  if (attendeeType === 'member' && !memberId) {
    res.status(400).json({ success: false, message: 'memberId is required for manual ticket creation' });
    return;
  }
  if (attendeeType === 'guest' && (!guestName || !guestEmail)) {
    res.status(400).json({ success: false, message: 'Guest name and email are required for manual guest tickets' });
    return;
  }
  if (attendeeType === 'guest' && !affiliation) {
    throw new TicketSaleError(400, 'Choose the attendee’s church affiliation.');
  }

  const event = await prisma.event.findUnique({
    where: { id: eventId },
    include: { linkedChurches: { select: { churchId: true } }, church: { select: { ministryAdminId: true } } },
  });
  if (!event) { res.status(404).json({ success: false, message: 'Event not found' }); return; }
  if (!(await eventOwnerHasFeature(event.id, 'event_ticketing'))) {
    res.status(403).json({ success: false, message: featureUnavailableMessage('event_ticketing') });
    return;
  }
  if (!event.requiresTicket) { res.status(400).json({ success: false, message: 'Event does not require tickets' }); return; }
  if (event.status === 'completed' || event.status === 'cancelled') {
    res.status(400).json({ success: false, message: 'Cannot book tickets for completed or cancelled events' }); return;
  }
  if (event.ticketSalesCutoff && new Date(event.ticketSalesCutoff) < new Date()) {
    res.status(400).json({ success: false, message: 'Ticket sales have ended' }); return;
  }
  if (event.totalTickets && event.ticketsSold >= event.totalTickets) {
    res.status(400).json({ success: false, message: 'Event is sold out' }); return;
  }

  const allowedChurchIds = getEventChurchIds(event);
  let resolvedChurchId: string | null = null;
  let member: Awaited<ReturnType<typeof prisma.user.findUnique>> & { role?: { name: string } | null } | null = null;

  if (attendeeType === 'member') {
    member = await prisma.user.findUnique({
      where: { id: memberId },
      include: { role: true }
    }) as any;
    if (!member) { res.status(404).json({ success: false, message: 'Member not found' }); return; }
    if (member.role?.name !== 'member') { res.status(400).json({ success: false, message: 'Selected user is not a member' }); return; }
    resolvedChurchId = (member as any).churchId;
    if (!resolvedChurchId || !allowedChurchIds.includes(resolvedChurchId)) {
      res.status(403).json({ success: false, message: 'This event is not available for this member church' });
      return;
    }
  } else {
    resolvedChurchId = churchId || (allowedChurchIds.length === 1 ? allowedChurchIds[0] : null);
    if (!resolvedChurchId) {
      res.status(400).json({ success: false, message: 'Church is required for guest tickets on multi-church events' });
      return;
    }
    if (!allowedChurchIds.includes(resolvedChurchId)) {
      res.status(403).json({ success: false, message: 'This event is not available for the selected church' });
      return;
    }
  }

  const accessibleChurches = await actorChurchIds(req);
  if (!accessibleChurches.includes(resolvedChurchId)) throw new TicketSaleError(403, 'Access denied to this church.');
  if (!(await eventOwnerHasFeature(event.id, 'event_manual_payments'))) {
    throw new TicketSaleError(403, featureUnavailableMessage('event_manual_payments'));
  }
  const attendeeAffiliation = attendeeType === 'guest' && affiliation
    ? await snapshotTicketAffiliation(affiliation, event.church.ministryAdminId, allowedChurchIds)
    : undefined;
  const marketCurrency = getCurrency(await getPaymentGatewayByChurch(resolvedChurchId));
  const ticket = await withEventInventory(eventId, async db => {
  const { event: current, snapshot, capacity } = await resolveTicketCategory(db, eventId, categoryId, { staff: true });
  await checkTicketStock(db, eventId, current.totalTickets, snapshot.categoryId, capacity, 1);
  const ticketAmount = snapshot.categoryId ? snapshot.unitPriceMinor / 100 : (amount ?? snapshot.unitPriceMinor / 100);
  const ticketCurrency = current.currency ? snapshot.ticketCurrency : marketCurrency;
  let transactionId = null;

  if (useExistingTransaction && existingTransactionId) {
    const existingTransaction = await db.transaction.findFirst({
      where: {
        id: existingTransactionId, churchId: resolvedChurchId, type: 'event_ticket', status: 'completed', tickets: { none: {} },
        ...(snapshot.categoryId ? { eventId } : { OR: [{ eventId }, { eventId: null }] }),
      },
    });
    if (!existingTransaction || (snapshot.categoryId && (existingTransaction.currency !== ticketCurrency || Math.round((existingTransaction.baseAmount ?? existingTransaction.amount) * 100) !== snapshot.unitPriceMinor))) {
      throw new TicketSaleError(409, 'This transaction cannot be allocated to the selected ticket.');
    }
    transactionId = existingTransactionId;
  } else {
    if (ticketAmount > 0) {
      const transaction = await db.transaction.create({
        data: {
          amount: ticketAmount,
          currency: ticketCurrency,
          status: transactionStatus || 'completed',
          paymentMethod,
          reference: reference || `MANUAL-${Date.now()}`,
          userId: attendeeType === 'member' ? memberId : null,
          churchId: resolvedChurchId,
          eventId,
          type: 'event_ticket',
          notes,
          isManual: true,
          isGuest: attendeeType === 'guest',
          guestName: attendeeType === 'guest' ? guestName : null,
          guestEmail: attendeeType === 'guest' ? guestEmail : null,
          guestPhone: attendeeType === 'guest' ? guestPhone || null : null,
        },
      });
      transactionId = transaction.id;
    }
  }

  const issued = await createEventTicketWithUniqueNumber(current, {
      ...snapshot,
      ...attendeeAffiliation,
      ticketCurrency,
      unitPriceMinor: Math.round(ticketAmount * 100),
      churchId: resolvedChurchId,
      userId: attendeeType === 'member' ? memberId : null,
      transactionId, 
      status: ticketStatus || 'confirmed',
      isManual: true,
      isGuest: attendeeType === 'guest',
      guestName: attendeeType === 'guest' ? guestName : null,
      guestEmail: attendeeType === 'guest' ? guestEmail : null,
      guestPhone: attendeeType === 'guest' ? guestPhone || null : null,
    }, { user: { select: { firstName: true, lastName: true, email: true } }, church: { select: { id: true, name: true } }, transaction: true }, db);

  if (issued.status !== 'cancelled') await db.event.update({
    where: { id: eventId },
    data: { ticketsSold: { increment: 1 } },
  });
  return issued;
  });

  res.status(201).json({ success: true, data: ticket });
}

export async function getTicketTransaction(req: Request, res: Response): Promise<void> {
  const ticketId = String(req.params.ticketId);
  const userId = req.user!.userId;
  const roleName = req.user?.role ?? 'member';
  
  const whereClause = roleName === 'member' 
    ? { id: ticketId, userId } 
    : { id: ticketId };
  
  if (roleName === 'member') {
    const ticket = await prisma.eventTicket.findUnique({
      where: whereClause,
      select: {
        transaction: {
          select: {
            amount: true,
            currency: true,
            paymentMethod: true,
            status: true,
            reference: true,
            paidAt: true,
            channel: true,
            baseAmount: true,
            gateway: true,
          },
        },
      },
    });
    
    if (!ticket) { 
      res.status(404).json({ success: false, message: 'Forbidden' }); 
      return; 
    }
    
    res.json({ success: true, data: ticket.transaction });
  } else {
    const ticket = await prisma.eventTicket.findUnique({
      where: whereClause,
      select: {
        transaction: {
          select: {
            amount: true,
            currency: true,
            paymentMethod: true,
            status: true,
            reference: true,
            paidAt: true,
            channel: true,
            customerEmail: true,
            customerPhone: true,
            type: true,
            isManual: true,
            notes: true,
            createdAt: true,
            subaccountName: true,
            baseAmount: true,
            gateway: true,
          },
        },
      },
    });
    
    if (!ticket) { 
      res.status(404).json({ success: false, message: 'Ticket not found' }); 
      return; 
    }
    
    res.json({ success: true, data: ticket.transaction });
  }
}

export async function getUnallocatedTransactions(req: Request, res: Response): Promise<void> {
  const eventId = String(req.params.id);
  const accessibleChurchIds = await actorChurchIds(req);
  
  const event = await (prisma.event as any).findUnique({
    where: { id: eventId },
    include: { linkedChurches: { select: { churchId: true } } },
  });
  if (!event) { res.status(404).json({ success: false, message: 'Event not found' }); return; }
  const eventChurchIds: string[] = event.linkedChurches?.length ? event.linkedChurches.map((link: { churchId: string }) => link.churchId) : [event.churchId];

  const allocatedTransactionIds = await prisma.eventTicket.findMany({
    where: { eventId, transactionId: { not: null } },
    select: { transactionId: true },
  });

  const transactions = await prisma.transaction.findMany({
    where: {
      type: 'event_ticket',
      status: 'completed',
      churchId: { in: eventChurchIds.filter(churchId => accessibleChurchIds.includes(churchId)) },
      OR: [{ eventId }, { eventId: null }],
      id: { notIn: allocatedTransactionIds.map(t => t.transactionId!).filter(Boolean) },
    },
    include: { user: { select: { firstName: true, lastName: true } } },
    orderBy: { createdAt: 'desc' },
  });

  res.json({ success: true, data: transactions });
}

export async function downloadTicket(req: Request, res: Response): Promise<void> {
  const ticketId = String(req.params.ticketId);
  const userId = req.user!.userId;
  const roleName = req.user?.role ?? 'member';

  const whereClause = roleName === 'member' ? { id: ticketId, userId } : { id: ticketId };

  const ticket = await prisma.eventTicket.findUnique({
    where: whereClause,
    include: {
      event: { include: { church: true } },
      church: { select: { id: true, name: true } },
      user: { select: { firstName: true, lastName: true } },
      transaction: { select: { amount: true, currency: true } },
    },
  });

  if (!ticket) {
    res.status(404).json({ success: false, message: 'Ticket not found' });
    return;
  }
  if (roleName !== 'member' && !(await actorChurchIds(req)).includes(ticket.churchId ?? ticket.event.churchId)) {
    res.status(403).json({ success: false, message: 'Access denied to this ticket.' });
    return;
  }

  const attendeeName = ticket.isGuest
    ? (ticket.guestName || 'Guest')
    : `${ticket.user!.firstName} ${ticket.user!.lastName}`;

  const pdfBuffer = await generateTicketPDF({
    ticketNumber: ticket.ticketNumber,
    categoryName: ticket.categoryName,
    eventTitle: ticket.event.title,
    eventDate: new Date(ticket.event.date).toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }),
    eventEndDate: new Date(ticket.event.endDate).toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }),
    eventLocation: ticket.event.location,
    attendeeName,
    churchName: ticket.event.church.name,
    amount: ticket.unitPriceMinor == null ? ticket.transaction?.amount || 0 : ticket.unitPriceMinor / 100,
    currency: ticket.ticketCurrency || ticket.transaction?.currency || ticket.event.currency || 'MWK',
  });

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename=ticket-${ticket.ticketNumber}.pdf`);
  res.send(pdfBuffer);
}
