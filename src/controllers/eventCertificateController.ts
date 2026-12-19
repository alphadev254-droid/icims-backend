import type { Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import prisma from '../lib/prisma';
import { getAccessibleChurchIds } from '../lib/churchScope';
import { hasFeature } from '../lib/packageChecker';
import { TicketSaleError, withEventInventory } from '../lib/eventTicketCategories';
import {
  attendeeKey, certificateEventDays, certificateEventInclude, certificateIssueTime, cleanCertificateTemplate, eventCertificateFeature,
  CERTIFICATE_LINK_VALID_DAYS, eligibleCertificateRecipients, eventDayForInstant, layoutField, renderCertificate, saveAttendanceDay, scheduledEventEnd,
} from '../services/eventCertificateService';

async function scopedEvent(req: Request) {
  const actor = req.user!;
  const churchIds = await getAccessibleChurchIds(actor.role ?? 'member', actor.churchId, actor.districts, actor.traditionalAuthorities, actor.regions, actor.userId);
  const event = await prisma.event.findFirst({
    where: { id: String(req.params.id), OR: [{ churchId: { in: churchIds } }, { linkedChurches: { some: { churchId: { in: churchIds } } } }] },
    include: certificateEventInclude,
  });
  if (!event) throw new TicketSaleError(404, 'Event not found.');
  return event;
}

async function requireEventCertificates(event: Awaited<ReturnType<typeof scopedEvent>>) {
  if (!event.church.ministryAdminId || !await hasFeature(event.church.ministryAdminId, eventCertificateFeature)) {
    throw new TicketSaleError(403, 'Event Certificates is unavailable for this event.');
  }
}

export async function getCertificateConfig(req: Request, res: Response) {
  const event = await scopedEvent(req);
  await requireEventCertificates(event);
  const config = await prisma.eventCertificateConfig.findUnique({ where: { eventId: event.id } });
  res.set('Cache-Control', 'private, no-store').json({ success: true, data: {
    enabled: config?.enabled ?? false,
    eligibility: config?.eligibility ?? 'any',
    minimumDays: config?.minimumDays ?? null,
    template: config?.template ? Buffer.from(config.template).toString('base64') : null,
    nameField: config?.nameField ?? null,
    daysField: config?.daysField ?? null,
    finalizedAt: config?.finalizedAt ?? null,
    eventDays: certificateEventDays(event),
  } });
}

export async function saveCertificateConfig(req: Request, res: Response) {
  const event = await scopedEvent(req);
  await requireEventCertificates(event);
  if (event.recordType === 'scheduled_source' || event.status === 'cancelled') throw new TicketSaleError(422, 'Select a specific event that has not been cancelled.');
  const parsed = z.object({
    enabled: z.boolean(), eligibility: z.enum(['any', 'all', 'minimum']),
    minimumDays: z.number().int().min(1).max(366).nullable().optional(),
    nameField: layoutField.nullable(), daysField: layoutField.nullable(),
    removeTemplate: z.boolean().optional(),
  }).safeParse(typeof req.body.settings === 'string' ? parseSettings(req.body.settings) : req.body);
  if (!parsed.success) throw new TicketSaleError(400, 'Invalid certificate settings.');
  const settings = parsed.data;
  if (settings.removeTemplate && (req.file || settings.enabled)) {
    throw new TicketSaleError(422, 'Disable certificates before removing the template. To replace it, upload a new file instead.');
  }
  const days = certificateEventDays(event);
  if (!days.length) throw new TicketSaleError(422, 'This event has no valid attendance days.');
  if (settings.eligibility === 'minimum' && (!settings.minimumDays || settings.minimumDays > days.length)) {
    throw new TicketSaleError(422, `Enter a minimum between 1 and ${days.length} event days.`);
  }
  if (settings.enabled && !settings.nameField) {
    throw new TicketSaleError(422, 'Position the participant name on the certificate.');
  }
  let template: Buffer | null | undefined = settings.removeTemplate ? null : undefined;
  if (req.file) {
    try { template = await cleanCertificateTemplate(req.file.buffer); }
    catch { throw new TicketSaleError(422, 'Choose a valid PNG, JPG, or unlocked single-page PDF. The upload limit is 4 MB.'); }
  }
  await withEventInventory(event.id, async db => {
    const current = await db.eventCertificateConfig.findUnique({ where: { eventId: event.id } });
    if (current?.finalizedAt) throw new TicketSaleError(409, 'Certificate issuance is already finalized for this event.');
    if (settings.enabled && !template && !current?.template) throw new TicketSaleError(422, 'Upload a certificate template to enable issuance.');
    const data = {
      enabled: settings.enabled, eligibility: settings.eligibility, template,
      minimumDays: settings.eligibility === 'minimum' ? settings.minimumDays : null,
      nameField: settings.removeTemplate ? Prisma.DbNull : settings.nameField ?? undefined,
      daysField: settings.removeTemplate ? Prisma.DbNull : settings.daysField ?? Prisma.DbNull,
    };
    await db.eventCertificateConfig.upsert({ where: { eventId: event.id }, update: data, create: { eventId: event.id, ...data } });
  });
  res.json({ success: true });
}

function parseSettings(json: string): unknown {
  try { return JSON.parse(json); } catch { return null; }
}

export async function listEventAttendanceDays(req: Request, res: Response) {
  const event = await scopedEvent(req);
  const [recordedDays, config, participants] = await Promise.all([
    prisma.eventAttendanceDay.findMany({ where: { eventId: event.id }, select: { attendeeKey: true, day: true, present: true, checkedInAt: true } }),
    prisma.eventCertificateConfig.findUnique({ where: { eventId: event.id }, select: { enabled: true, finalizedAt: true, eligibility: true, minimumDays: true } }),
    prisma.attendanceParticipant.findMany({ where: { attendance: { eventId: event.id }, status: 'present' }, select: { id: true, userId: true, eventTicketId: true, checkedInAt: true } }),
  ]);
  const days = certificateEventDays(event);
  const recordedKeys = new Set(recordedDays.map(row => row.attendeeKey));
  const historicalTimes = new Map<string, Date>();
  for (const participant of participants) {
    const key = `${attendeeKey(participant)}:${eventDayForInstant(event, participant.checkedInAt)}`;
    const previous = historicalTimes.get(key);
    if (!previous || participant.checkedInAt < previous) historicalTimes.set(key, participant.checkedInAt);
  }
  const checkIns = recordedDays.filter(row => row.present).map(({ attendeeKey, day, checkedInAt }) => ({ attendeeKey, day, checkedInAt: checkedInAt || historicalTimes.get(`${attendeeKey}:${day}`) || null }));
  const inferred = new Set<string>();
  for (const participant of participants) {
    const key = attendeeKey(participant);
    if (recordedKeys.has(key)) continue;
    const day = days.length === 1 ? days[0] : eventDayForInstant(event, participant.checkedInAt);
    if (!days.includes(day) || inferred.has(`${key}:${day}`)) continue;
    inferred.add(`${key}:${day}`);
    checkIns.push({ attendeeKey: key, day, checkedInAt: historicalTimes.get(`${key}:${day}`) || null });
  }
  res.json({ success: true, data: {
    days, today: eventDayForInstant(event), checkIns, finalizedAt: config?.finalizedAt,
    certificateEligibility: config?.enabled ? { requiredDays: config.eligibility === 'all' ? days.length : config.eligibility === 'minimum' ? config.minimumDays : 1 } : null,
    certificateIssueAt: config?.enabled && !config.finalizedAt && event.publicationStatus === 'published'
      && event.status !== 'cancelled' && event.recordType !== 'scheduled_source' ? certificateIssueTime(event) : null,
  } });
}

export async function saveEventAttendanceDay(req: Request, res: Response) {
  const event = await scopedEvent(req);
  const parsed = z.object({ participantId: z.string().max(191).optional(), ticketId: z.string().max(191).optional(),
    day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), present: z.boolean() }).safeParse(req.body);
  if (!parsed.success || Boolean(parsed.data.participantId) === Boolean(parsed.data.ticketId)) throw new TicketSaleError(400, 'Select an attendee and event day.');
  const { participantId, ticketId, day, present } = parsed.data;
  if (event.status === 'cancelled' || !certificateEventDays(event).includes(day) || day > eventDayForInstant(event)) {
    throw new TicketSaleError(422, 'Choose an event day that has already started.');
  }
  await withEventInventory(event.id, async db => {
    const config = await db.eventCertificateConfig.findUnique({ where: { eventId: event.id }, select: { finalizedAt: true } });
    if (config?.finalizedAt) throw new TicketSaleError(409, 'Certificates for this event are finalized.');
    const participant = participantId ? await db.attendanceParticipant.findFirst({
      where: { id: participantId, attendance: { eventId: event.id }, status: 'present' },
      select: { id: true, userId: true, eventTicketId: true, checkedInAt: true },
    }) : null;
    const ticket = ticketId ? await db.eventTicket.findFirst({
      where: { id: ticketId, eventId: event.id, attended: true, status: { in: ['confirmed', 'used'] } },
      select: { id: true, userId: true, attendanceParticipants: { select: { userId: true }, take: 1 } },
    }) : null;
    if (!participant && !ticket) throw new TicketSaleError(404, 'Checked-in attendee not found.');
    const key = attendeeKey(participant ?? { id: ticket!.id, eventTicketId: ticket!.id, userId: ticket!.userId || ticket!.attendanceParticipants[0]?.userId });
    if (participant && !await db.eventAttendanceDay.findFirst({ where: { eventId: event.id, attendeeKey: key }, select: { attendeeKey: true } })) {
      const eventDays = certificateEventDays(event);
      const originalDay = eventDays.length === 1 ? eventDays[0] : eventDayForInstant(event, participant.checkedInAt);
      if (originalDay && originalDay !== day && eventDays.includes(originalDay)) {
        await saveAttendanceDay(db, event.id, key, originalDay, true, participant.checkedInAt);
      }
    }
    await saveAttendanceDay(db, event.id, key, day, present);
  });
  res.json({ success: true });
}

export async function listIssuedCertificates(req: Request, res: Response) {
  const event = await scopedEvent(req);
  await requireEventCertificates(event);
  const data = await withEventInventory(event.id, async db => {
    const current = await db.event.findUnique({ where: { id: event.id }, include: certificateEventInclude });
    if (!current || !staffDownloadAvailable(current)) return [];
    const config = await db.eventCertificateConfig.findUnique({ where: { eventId: event.id }, select: { enabled: true, finalizedAt: true, eligibility: true, minimumDays: true, nameField: true, daysField: true } });
    if (!config?.enabled || !layoutField.safeParse(config.nameField).success || !layoutField.nullable().safeParse(config.daysField).success) return [];
    if (config.finalizedAt) return db.eventCertificate.findMany({ where: { eventId: event.id }, select: { id: true, attendeeKey: true } });
    const eligible = await eligibleCertificateRecipients(db, current, config);
    return eligible.map(person => ({ id: `review-${Buffer.from(person.attendeeKey).toString('base64url')}`, attendeeKey: person.attendeeKey }));
  });
  res.json({ success: true, data });
}

function staffDownloadAvailable(event: Parameters<typeof scheduledEventEnd>[0]) {
  return event.status !== 'cancelled' && event.recordType !== 'scheduled_source'
    && event.publicationStatus === 'published' && scheduledEventEnd(event) <= new Date();
}

export async function getOwnCertificate(req: Request, res: Response) {
  const certificate = await prisma.eventCertificate.findFirst({
    where: { eventId: String(req.params.id), userId: req.user!.userId }, select: { id: true },
  });
  res.json({ success: true, data: certificate });
}

async function sendCertificate(res: Response, where: PrismaCertificateWhere, isEmailLink = false) {
  const certificate = await prisma.eventCertificate.findFirst({
    where, include: { event: { select: { certificateConfig: true } } },
  });
  const config = certificate?.event.certificateConfig;
  if (!certificate || !config?.template) throw new TicketSaleError(404, 'Certificate not found.');
  if (isEmailLink) {
    const validUntil = (certificate.emailedAt ?? certificate.issuedAt).getTime() + CERTIFICATE_LINK_VALID_DAYS * 86_400_000;
    if (Date.now() >= validUntil) throw new TicketSaleError(410, 'This certificate link has expired.');
  }
  const output = await renderCertificate(config.template, layoutField.parse(config.nameField),
    config.daysField ? layoutField.parse(config.daysField) : null,
    certificate.recipientName, certificate.daysAttended, certificate.eventDays);
  res.set('Cache-Control', 'private, no-store').type('application/pdf').attachment('participation-certificate.pdf').send(output);
}

type PrismaCertificateWhere = import('@prisma/client').Prisma.EventCertificateWhereInput;

export async function downloadOwnCertificate(req: Request, res: Response) {
  await sendCertificate(res, { id: String(req.params.certificateId), eventId: String(req.params.id), userId: req.user!.userId });
}

export async function downloadStaffCertificate(req: Request, res: Response) {
  const event = await scopedEvent(req);
  await requireEventCertificates(event);
  const id = String(req.params.certificateId);
  if (!staffDownloadAvailable(event)) throw new TicketSaleError(409, 'Certificates are available after the event ends.');
  if (!id.startsWith('review-')) {
    await sendCertificate(res, { id, eventId: event.id });
    return;
  }
  const key = Buffer.from(id.slice(7), 'base64url').toString('utf8');
  const snapshot = await withEventInventory(event.id, async db => {
    const current = await db.event.findUnique({ where: { id: event.id }, include: certificateEventInclude });
    const config = await db.eventCertificateConfig.findUnique({ where: { eventId: event.id } });
    if (!current || !staffDownloadAvailable(current) || !config?.enabled || !config.template) throw new TicketSaleError(404, 'Certificate unavailable.');
    const recipient = config.finalizedAt
      ? await db.eventCertificate.findUnique({ where: { eventId_attendeeKey: { eventId: event.id, attendeeKey: key } } })
      : (await eligibleCertificateRecipients(db, current, config)).find(person => person.attendeeKey === key);
    if (!recipient) throw new TicketSaleError(404, 'This attendee does not meet the certificate eligibility requirements.');
    return { template: config.template, nameField: layoutField.parse(config.nameField), daysField: layoutField.nullable().parse(config.daysField), recipient };
  });
  const output = await renderCertificate(snapshot.template, snapshot.nameField, snapshot.daysField, snapshot.recipient.recipientName, snapshot.recipient.daysAttended, snapshot.recipient.eventDays);
  res.set('Cache-Control', 'private, no-store').type('application/pdf').attachment('participation-certificate.pdf').send(output);
}

export async function downloadLinkedCertificate(req: Request, res: Response) {
  const token = String(req.params.token);
  if (!/^[0-9a-f]{64}$/.test(token)) throw new TicketSaleError(404, 'Certificate not found.');
  res.set({ 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'private, no-store' });
  await sendCertificate(res, { downloadToken: token }, true);
}
