import { randomBytes } from 'node:crypto';
import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib';
import { z } from 'zod';
import prisma from '../lib/prisma';
import { TicketSaleError, withEventInventory } from '../lib/eventTicketCategories';
import { normalizeTimeZone, todayInTimeZone, zonedDateTimeToUtc } from '../lib/timezone';
import { hasFeature } from '../lib/packageChecker';
import { queueEmail } from '../lib/emailQueue';
import { eventCertificateTemplate } from '../lib/emailTemplates';
import type { Prisma } from '@prisma/client';

export const eventCertificateFeature = 'event_certificates';
export const CERTIFICATE_LINK_VALID_DAYS = 30;
export const layoutField = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  size: z.number().int().min(8).max(96),
  width: z.number().min(0.04).max(1).optional(),
  align: z.enum(['left', 'center', 'right']),
});

export const certificateEventInclude = {
  church: { select: { ministryAdminId: true, timezone: true, ministryAdmin: { select: { timezone: true } } } },
  linkedChurches: { select: { churchId: true } },
} satisfies Prisma.EventInclude;
type CertificateEvent = Prisma.EventGetPayload<{ include: typeof certificateEventInclude }>;

function eventZone(event: CertificateEvent) {
  return normalizeTimeZone(event.church.timezone) ?? normalizeTimeZone(event.church.ministryAdmin?.timezone)
    ?? normalizeTimeZone(process.env.DEFAULT_TIMEZONE) ?? 'UTC';
}

export function scheduledEventEnd(event: CertificateEvent) {
  return event.recordType === 'scheduled_occurrence' ? event.endDate
    : zonedDateTimeToUtc(event.endDate, event.endTime || '23:59:59', eventZone(event));
}

export function certificateIssueTime(event: CertificateEvent) {
  return new Date(scheduledEventEnd(event).getTime() + 60 * 60 * 1000);
}

export function eventDayForInstant(event: CertificateEvent, instant = new Date()) {
  return todayInTimeZone(eventZone(event), instant).toISOString().slice(0, 10);
}

export function certificateEventDays(event: CertificateEvent) {
  const [start, end] = event.recordType === 'scheduled_occurrence'
    ? [eventDayForInstant(event, event.date), eventDayForInstant(event, new Date(event.endDate.getTime() - 1))]
    // Direct event dates are stored as UTC-midnight date-only values. Preserve
    // that calendar date instead of shifting it through the ministry timezone.
    : [event.date.toISOString().slice(0, 10), event.endDate.toISOString().slice(0, 10)];
  const days: string[] = [];
  for (const cursor = new Date(start); days.length < 366 && cursor.toISOString().slice(0, 10) <= end; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
    days.push(cursor.toISOString().slice(0, 10));
  }
  return days.at(-1) === end ? days : [];
}

export function attendeeKey(attendee: { id: string; userId?: string | null; eventTicketId?: string | null }) {
  return attendee.userId ? `user:${attendee.userId}` : attendee.eventTicketId ? `ticket:${attendee.eventTicketId}` : `participant:${attendee.id}`;
}

export async function saveAttendanceDay(db: Prisma.TransactionClient, eventId: string, key: string, day: string, present: boolean, checkedInAt = new Date()) {
  const row = { eventId, attendeeKey: key, day };
  const existing = await db.eventAttendanceDay.findUnique({ where: { eventId_attendeeKey_day: row } });
  if (existing?.present && present) return existing;
  return db.eventAttendanceDay.upsert({
    where: { eventId_attendeeKey_day: row },
    create: { ...row, present, checkedInAt: present ? checkedInAt : null },
    update: { present, checkedInAt: present ? checkedInAt : null },
  });
}

export async function withManualAttendance<T>(
  eventId: string | null | undefined,
  selectedDay: string | undefined,
  action: (db: Prisma.TransactionClient, markDay: (key: string, present?: boolean) => Promise<void>) => Promise<T>,
) {
  if (!eventId) return prisma.$transaction(db => action(db, async () => {}));
  return withEventInventory(eventId, async db => {
    const event = await db.event.findUnique({ where: { id: eventId }, include: certificateEventInclude });
    const config = await db.eventCertificateConfig.findUnique({ where: { eventId }, select: { finalizedAt: true } });
    if (config?.finalizedAt) throw new TicketSaleError(409, 'Attendance is locked because event certificates have been issued.');
    if (!event || event.status === 'cancelled' || event.recordType === 'scheduled_source') {
      throw new TicketSaleError(422, 'Select a valid event to record attendance.');
    }
    const today = eventDayForInstant(event);
    const days = certificateEventDays(event);
    const day = selectedDay ?? days.filter(value => value <= today).at(-1);
    if (!day || day > today || !days.includes(day)) {
      throw new TicketSaleError(422, 'Choose an event day that has already started.');
    }
    return action(db, async (key, present = true) => { await saveAttendanceDay(db, eventId, key, day, present); });
  });
}

export async function recordCurrentEventDay(eventId: string, key: string) {
  const event = await prisma.event.findUnique({ where: { id: eventId }, include: certificateEventInclude });
  if (!event || event.status === 'cancelled' || certificateIssueTime(event) <= new Date()) return;
  const day = eventDayForInstant(event);
  if (!certificateEventDays(event).includes(day)) return;
  return withEventInventory(eventId, async db => {
    const config = await db.eventCertificateConfig.findUnique({ where: { eventId }, select: { finalizedAt: true } });
    if (config?.finalizedAt) return;
    return saveQrAttendanceDay(db, eventId, key, day);
  });
}

async function saveQrAttendanceDay(db: Prisma.TransactionClient, eventId: string, attendeeKey: string, day: string) {
  const row = { eventId, attendeeKey, day };
  // A repeat scan must preserve an explicit staff correction for this day.
  const result = await db.eventAttendanceDay.createMany({ data: [{ ...row, checkedInAt: new Date() }], skipDuplicates: true });
  if (result.count) return { day, status: 'recorded' as const };
  const existing = await db.eventAttendanceDay.findUnique({ where: { eventId_attendeeKey_day: row } });
  return { day, status: existing?.present ? 'already_present' as const : 'marked_absent' as const };
}

export async function previewQrAttendanceDay(eventId: string | null | undefined, key: string, manual = false) {
  if (!eventId) return undefined;
  const event = await prisma.event.findUnique({ where: { id: eventId }, include: certificateEventInclude });
  const config = await prisma.eventCertificateConfig.findUnique({ where: { eventId }, select: { finalizedAt: true } });
  if (!event || event.status === 'cancelled' || config?.finalizedAt) {
    throw new TicketSaleError(409, 'This event is no longer accepting check-ins.');
  }
  const today = eventDayForInstant(event);
  const day = manual ? certificateEventDays(event).filter(value => value <= today).at(-1) : today;
  if (!day || !certificateEventDays(event).includes(day) || (!manual && new Date() >= scheduledEventEnd(event))) {
    throw new TicketSaleError(422, 'Use manual attendance to correct an event day outside QR check-in hours.');
  }
  const existing = await prisma.eventAttendanceDay.findUnique({ where: { eventId_attendeeKey_day: { eventId, attendeeKey: key, day } } });
  return { day, status: existing ? existing.present ? 'already_present' : 'marked_absent' : 'pending' };
}

export async function withQrAttendance<T>(
  eventId: string | null | undefined,
  action: (db: Prisma.TransactionClient, recordDay: (key: string) => Promise<Awaited<ReturnType<typeof saveQrAttendanceDay>> | undefined>) => Promise<T>,
  manual = false,
) {
  if (!eventId) return prisma.$transaction(db => action(db, async () => undefined));
  return withEventInventory(eventId, async db => {
    const event = await db.event.findUnique({ where: { id: eventId }, include: certificateEventInclude });
    const config = await db.eventCertificateConfig.findUnique({ where: { eventId }, select: { finalizedAt: true } });
    if (!event || event.status === 'cancelled' || config?.finalizedAt) {
      throw new TicketSaleError(409, 'This event is no longer accepting QR check-ins.');
    }
    const now = new Date();
    const today = eventDayForInstant(event, now);
    const day = manual ? certificateEventDays(event).filter(value => value <= today).at(-1) : today;
    if (!day || !certificateEventDays(event).includes(day) || (!manual && now >= scheduledEventEnd(event))) {
      throw new TicketSaleError(422, 'QR check-in is only available during the event. Use manual attendance to correct an earlier day.');
    }
    return action(db, key => saveQrAttendanceDay(db, eventId, key, day));
  });
}

export async function cleanCertificateTemplate(source: Buffer) {
  if (source.subarray(0, 5).toString('ascii') === '%PDF-') {
    return cleanCertificatePdf(source);
  }
  const output = await PDFDocument.create();
  let background: Awaited<ReturnType<typeof output.embedPng>> | Awaited<ReturnType<typeof output.embedJpg>>;
  if (source.length >= 24 && source.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    const width = source.readUInt32BE(16);
    const height = source.readUInt32BE(20);
    if (!width || !height || width > 12000 || height > 12000 || width * height > 40_000_000) {
      throw new Error('Image dimensions exceed the certificate template limit.');
    }
    background = await output.embedPng(source);
  } else if (source.length >= 3 && source[0] === 0xff && source[1] === 0xd8 && source[2] === 0xff) {
    background = await output.embedJpg(source);
  } else {
    throw new Error('Upload a PDF, PNG, or JPG template.');
  }
  const dimensions = background.scale(1);
  if (!dimensions.width || !dimensions.height || dimensions.width > 12000 || dimensions.height > 12000 || dimensions.width * dimensions.height > 40_000_000) {
    throw new Error('Image dimensions exceed the certificate template limit.');
  }
  // Keep a consistent print size while preserving the uploaded image's aspect ratio.
  const scale = 842 / Math.max(dimensions.width, dimensions.height);
  const width = dimensions.width * scale;
  const height = dimensions.height * scale;
  output.addPage([width, height]).drawImage(background, { x: 0, y: 0, width, height });
  const bytes = await output.save();
  if (bytes.length > 0xffffff) throw new Error('The converted template exceeds the storage limit.');
  return Buffer.from(bytes);
}

async function cleanCertificatePdf(source: Buffer) {
  const document = await PDFDocument.load(source);
  if (document.getPageCount() !== 1) throw new Error('A certificate template must have one page.');
  const page = document.getPage(0);
  const media = page.getMediaBox();
  const crop = page.getCropBox();
  const left = Math.max(media.x, crop.x);
  const bottom = Math.max(media.y, crop.y);
  const right = Math.min(media.x + media.width, crop.x + crop.width);
  const top = Math.min(media.y + media.height, crop.y + crop.height);
  const width = right - left;
  const height = top - bottom;
  if (!(width >= 1 && height >= 1 && width <= 2500 && height <= 2500)) {
    throw new Error('Use a PDF with a standard page size.');
  }
  const rotation = ((page.getRotation().angle % 360) + 360) % 360;
  if (rotation % 90 !== 0) throw new Error('Invalid PDF page rotation.');
  const sideways = rotation === 90 || rotation === 270;
  const output = await PDFDocument.create();
  const background = await output.embedPage(page, { left, bottom, right, top });
  output.addPage(sideways ? [height, width] : [width, height]).drawPage(background, {
    x: rotation === 180 ? width : rotation === 270 ? height : 0,
    y: rotation === 90 ? width : rotation === 180 ? height : 0,
    rotate: degrees(-rotation),
  });
  const bytes = await output.save();
  if (bytes.length > 0xffffff) throw new Error('The converted template exceeds the storage limit.');
  return Buffer.from(bytes);
}

export async function renderCertificate(
  template: Buffer,
  nameField: z.infer<typeof layoutField>,
  daysField: z.infer<typeof layoutField> | null,
  name: string,
  attended: number,
  total: number,
) {
  const pdf = await PDFDocument.load(template);
  const page = pdf.getPage(0);
  const font = await pdf.embedFont(StandardFonts.HelveticaBold);
  const draw = (text: string, field: z.infer<typeof layoutField>) => {
    const safeText = Array.from(text.replace(/\s+/g, ' ')).map(char => {
      try { font.encodeText(char); return char; } catch { return '?'; }
    }).join('');
    const x = page.getWidth() * field.x;
    const availableWidth = field.align === 'center' ? Math.min(x, page.getWidth() - x) * 2
      : field.align === 'right' ? x : page.getWidth() - x;
    const maxWidth = Math.min(availableWidth, field.width ? field.width * page.getWidth() : availableWidth);
    const size = Math.min(field.size, Math.max(1, maxWidth - 4) / Math.max(1, font.widthOfTextAtSize(safeText, 1)));
    const width = font.widthOfTextAtSize(safeText, size);
    const boxLeft = field.align === 'center' ? x - maxWidth / 2 : field.align === 'right' ? x - maxWidth : x;
    page.drawText(safeText, {
      x: boxLeft + (field.align === 'center' ? (maxWidth - width) / 2 : field.align === 'right' ? maxWidth - width : 0),
      y: page.getHeight() * (1 - field.y) - size * 0.35,
      size, font, color: rgb(0, 0, 0),
    });
  };
  draw(name, nameField);
  if (daysField) draw(`Days attended: ${attended} of ${total}`, daysField);
  return Buffer.from(await pdf.save());
}

export async function eligibleCertificateRecipients(db: Prisma.TransactionClient, event: CertificateEvent, config: { eligibility: string; minimumDays: number | null }, persistInferred = false) {
  const days = certificateEventDays(event);
  if (!days.length) return [];
  const requiredDays = config.eligibility === 'all' ? days.length
    : config.eligibility === 'minimum' ? config.minimumDays : 1;
  if (!requiredDays || requiredDays < 1 || requiredDays > days.length) return [];

  const [participants, tickets, checkIns] = await Promise.all([
    db.attendanceParticipant.findMany({
      where: { attendance: { eventId: event.id }, status: 'present' },
      include: { user: { select: { firstName: true, lastName: true, email: true } }, eventTicket: { select: { status: true } } },
    }),
    db.eventTicket.findMany({
      where: { eventId: event.id, attended: true, status: { in: ['confirmed', 'used'] } },
      include: {
        user: { select: { firstName: true, lastName: true, email: true } },
        attendanceParticipants: { select: { id: true }, take: 1 },
      },
    }),
    db.eventAttendanceDay.findMany({ where: { eventId: event.id, day: { in: days } } }),
  ]);
  const roster = new Map<string, { userId: string | null; name: string; email: string | null; checkedInAt: Date; recordedAt: Date | null }>();
  for (const person of [
    ...participants.filter(person => person.eventTicket?.status !== 'cancelled'),
    ...tickets.filter(ticket => !ticket.attendanceParticipants.length).map(ticket => ({ ...ticket, eventTicketId: ticket.id })),
  ]) {
    const name = person.user ? `${person.user.firstName} ${person.user.lastName}`.trim() : person.guestName?.trim();
    if (name) roster.set(attendeeKey(person), {
      name, email: person.user?.email || person.guestEmail, userId: person.userId,
      checkedInAt: 'checkedInAt' in person ? person.checkedInAt : person.attendedAt ?? event.date,
      recordedAt: 'checkedInAt' in person ? person.checkedInAt : person.attendedAt,
    });
  }
  const dayCounts = new Map<string, number>();
  const recordedAttendees = new Set<string>();
  for (const item of checkIns) {
    recordedAttendees.add(item.attendeeKey);
    if (item.present) dayCounts.set(item.attendeeKey, (dayCounts.get(item.attendeeKey) ?? 0) + 1);
  }
  const inferredAttendance = [...roster].flatMap(([key, person]) => {
    if (recordedAttendees.has(key)) return [];
    const day = days.length === 1 ? days[0] : eventDayForInstant(event, person.checkedInAt);
    return days.includes(day) ? [{ eventId: event.id, attendeeKey: key, day, checkedInAt: person.recordedAt }] : [];
  });
  if (inferredAttendance.length) {
    if (persistInferred) await db.eventAttendanceDay.createMany({ data: inferredAttendance, skipDuplicates: true });
    for (const item of inferredAttendance) dayCounts.set(item.attendeeKey, 1);
  }
  return [...roster].flatMap(([key, person]) => {
    const attended = dayCounts.get(key) ?? 0;
    if (attended < requiredDays) return [];
    return [{ eventId: event.id, attendeeKey: key, userId: person.userId, recipientName: person.name,
      email: person.email, daysAttended: attended, eventDays: days.length }];
  });
}

export async function issueEventCertificates(candidate: CertificateEvent) {
  if (certificateIssueTime(candidate) > new Date()) return;
  await withEventInventory(candidate.id, async db => {
    const event = await db.event.findUnique({ where: { id: candidate.id }, include: certificateEventInclude });
    if (!event || event.status === 'cancelled' || event.publicationStatus !== 'published'
      || event.recordType === 'scheduled_source' || certificateIssueTime(event) > new Date()) return;
    const days = certificateEventDays(event);
    if (!days.length) return;
    const config = await db.eventCertificateConfig.findUnique({
      where: { eventId: event.id },
      select: { enabled: true, finalizedAt: true, eligibility: true, minimumDays: true, nameField: true, daysField: true },
    });
    if (!config?.enabled || config.finalizedAt || !layoutField.safeParse(config.nameField).success
      || !layoutField.nullable().safeParse(config.daysField).success) return;
    const recipients = await eligibleCertificateRecipients(db, event, config, true);
    const certificates = recipients.map(recipient => ({ ...recipient, downloadToken: randomBytes(32).toString('hex') }));
    if (certificates.length) await db.eventCertificate.createMany({ data: certificates, skipDuplicates: true });
    await db.eventCertificateConfig.update({ where: { eventId: event.id }, data: { finalizedAt: new Date() } });
  });
}

export async function processEventCertificates() {
  // Direct event dates are stored at UTC midnight, even for events in zones ahead of UTC.
  const latestCandidateDate = new Date(Date.now() + 86_400_000);
  const configs = await prisma.eventCertificateConfig.findMany({
    where: { enabled: true, finalizedAt: null, event: { endDate: { lte: latestCandidateDate }, status: { not: 'cancelled' }, publicationStatus: 'published', recordType: { not: 'scheduled_source' } } },
    orderBy: { event: { endDate: 'desc' } },
    include: { event: { include: certificateEventInclude } },
  });
  for (const { event } of configs) {
    try {
      if (event.church.ministryAdminId && await hasFeature(event.church.ministryAdminId, eventCertificateFeature)) await issueEventCertificates(event);
    } catch (error) { console.error('[Event certificates] Issue failed for event', event.id, error); }
  }

  const frontend = process.env.FRONTEND_URL;
  if (!frontend) return;
  const pending = await prisma.eventCertificate.findMany({
    where: { email: { not: null }, emailedAt: null }, orderBy: { issuedAt: 'asc' }, take: 100,
    select: { id: true, email: true, downloadToken: true, recipientName: true, event: { select: { title: true, church: { select: { name: true } } } } },
  });
  for (const item of pending) {
    try {
      const link = new URL(`/certificate/${item.downloadToken}`, frontend).href;
      await queueEmail(item.email!, 'Your event participation certificate',
        eventCertificateTemplate({
          recipientName: item.recipientName,
          eventTitle: item.event.title,
          churchName: item.event.church.name,
          downloadUrl: link,
          validDays: CERTIFICATE_LINK_VALID_DAYS,
        }),
        undefined, 'event_certificate', `event-certificate-${item.id}`, item.id);
    } catch (error) { console.error('[Event certificates] Could not queue certificate email', item.id, error); }
  }
}
