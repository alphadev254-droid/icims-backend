import { Request, Response } from 'express';
import crypto from 'crypto';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import prisma from '../lib/prisma';
import { getAccessibleChurchIds } from '../lib/churchScope';
import { searchActiveMembers } from '../lib/memberSearch';
import { dateRangeInTimeZone, resolveTimeZone } from '../lib/timezone';
import { withEventInventory } from '../lib/eventTicketCategories';
import { attendeeKey, certificateEventInclude, eventDayForInstant, previewQrAttendanceDay, recordCurrentEventDay, withManualAttendance, withQrAttendance } from '../services/eventCertificateService';

const visitorSchema = z.object({
  name: z.string().min(1, 'Visitor name required'),
  phone: z.string().optional(),
  email: z.string().optional(),
  residentialArea: z.string().optional(),
  gender: z.string().optional(),
  ageBracket: z.string().optional(),
  howHeard: z.string().optional(),
  notes: z.string().optional(),
  isNewConvert: z.boolean().optional().default(false),
  invitedByUserId: z.string().optional(),
});

const schema = z.object({
  date: z.string().min(1, 'Date required'),
  totalAttendees: z.number().int().min(0),
  maleCount: z.number().int().min(0).default(0),
  femaleCount: z.number().int().min(0).default(0),
  children: z.number().int().min(0).default(0),
  youth: z.number().int().min(0).default(0),
  youngAdults: z.number().int().min(0).default(0),
  adults: z.number().int().min(0).default(0),
  seniors: z.number().int().min(0).default(0),
  newVisitors: z.number().int().min(0).default(0),
  serviceType: z.string().default('Sunday Service'),
  notes: z.string().optional(),
  eventId: z.string().optional(),
  serviceId: z.string().optional(),
  churchId: z.string().optional(),
  visitors: z.array(visitorSchema).optional(),
});
const createAttendanceSchema = schema.extend({
  ticketRosterOnly: z.literal(true).optional(),
  startOnly: z.literal(true).optional(),
});

const qrSettingsSchema = z.object({
  digitalCheckInEnabled: z.boolean().optional(),
  qrStatus: z.enum(['draft', 'active', 'closed']).optional(),
  qrActiveFrom: z.string().optional().nullable(),
  qrActiveUntil: z.string().optional().nullable(),
});

const startQrAttendanceSchema = z.object({
  churchId: z.string().optional(),
  date: z.string().min(1, 'Date required'),
  serviceType: z.string().default('Sunday Service'),
  eventId: z.string().optional(),
  serviceId: z.string().optional(),
  notes: z.string().optional(),
  qrActiveFrom: z.string().optional().nullable(),
  qrActiveUntil: z.string().optional().nullable(),
});

const guestCheckInSchema = z.object({
  guestName: z.string().trim().min(1, 'Name is required'),
  guestEmail: z.string().trim().min(1, 'Email is required').email('Enter a valid email address'),
  guestPhone: z.string().trim().min(1, 'Phone is required'),
  guestGender: z.string().trim().min(1, 'Gender is required'),
  guestAgeBracket: z.string().trim().min(1, 'Age is required'),
  guestResidentialArea: z.string().optional(),
  guestHowHeard: z.string().optional(),
  guestNotes: z.string().optional(),
  guestFirstTime: z.boolean().optional(),
  invitedBy: z.string().optional(),
  invitedByUserId: z.string().optional(),
  isNewConvert: z.boolean().optional().default(false),
});

const attendanceDaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional();

const manualMembersSchema = z.object({
  userIds: z.array(z.string().min(1)).min(1, 'Select at least one member'),
  day: attendanceDaySchema,
});
const manualVisitorSchema = guestCheckInSchema.extend({ day: attendanceDaySchema });

const ticketScanSchema = z.object({
  ticket: z.string().trim().min(1, 'Ticket number or QR value is required'),
  preview: z.boolean().optional(),
  manual: z.boolean().optional(),
});

const attendanceListSelect = {
  id: true,
  churchId: true,
  date: true,
  totalAttendees: true,
  maleCount: true,
  femaleCount: true,
  children: true,
  youth: true,
  youngAdults: true,
  adults: true,
  seniors: true,
  newVisitors: true,
  newConverts: true,
  serviceType: true,
  notes: true,
  eventId: true,
  serviceId: true,
  service: { select: { id: true, title: true, type: true, startsAt: true } },
  createdAt: true,
  digitalCheckInEnabled: true,
  qrToken: true,
  qrStatus: true,
  qrActiveFrom: true,
  qrActiveUntil: true,
  qrRegeneratedAt: true,
  sharedAccessLink: { select: { id: true, token: true, type: true, validFrom: true, expiresAt: true, usageLimit: true, isActive: true } },
  scannerAccessLink: { select: { id: true, token: true, type: true, validFrom: true, expiresAt: true, usageLimit: true, isActive: true } },
  church: { select: { id: true, name: true, ministryAdminId: true } },
  _count: { select: { participants: true } },
} satisfies Prisma.AttendanceSelect;

const attendanceTicketSelect = {
  id: true,
  ticketNumber: true,
  categoryName: true,
  attendeeAffiliation: true,
  attendeeChurchName: true,
  status: true,
  attended: true,
  attendedAt: true,
  church: { select: { id: true, name: true } },
} satisfies Prisma.EventTicketSelect;

function generateQrToken() {
  return crypto.randomBytes(24).toString('base64url');
}

function getAge(dateOfBirth?: Date | string | null) {
  if (!dateOfBirth) return null;
  const dob = new Date(dateOfBirth);
  if (Number.isNaN(dob.getTime())) return null;
  const today = new Date();
  let age = today.getFullYear() - dob.getFullYear();
  const monthDelta = today.getMonth() - dob.getMonth();
  if (monthDelta < 0 || (monthDelta === 0 && today.getDate() < dob.getDate())) age -= 1;
  if (age < 0 || age > 130) return null;
  return age;
}

function ageBucketFromAge(age: number | null) {
  if (age === null) return null;
  if (age <= 12) return 'children';
  if (age <= 17) return 'youth';
  if (age <= 35) return 'youngAdults';
  if (age <= 59) return 'adults';
  return 'seniors';
}

function ageBucketForMember(member: { memberType?: string | null; dateOfBirth?: Date | string | null }) {
  const memberType = String(member.memberType || '').toLowerCase();
  const age = getAge(member.dateOfBirth);
  if (age === null) {
    if (memberType === 'child') return 'children';
    if (memberType === 'adult') return 'adults';
    return null;
  }
  if (memberType === 'adult' && age < 18) return 'adults';
  if (memberType === 'child' && age >= 18) return 'children';
  return ageBucketFromAge(age);
}

function ageBucketFromBracket(ageBracket?: string | null) {
  if (!ageBracket) return null;
  if (ageBracket === '0-12') return 'children';
  if (ageBracket === '13-17') return 'youth';
  if (ageBracket === '18-35') return 'youngAdults';
  if (ageBracket === '36-59') return 'adults';
  if (ageBracket === '60+') return 'seniors';
  const numericAge = Number.parseInt(ageBracket, 10);
  return Number.isFinite(numericAge) ? ageBucketFromAge(numericAge) : null;
}

function attendanceIncrementData(gender?: string | null, ageBucket?: string | null, isGuest = false, countAttendee = true) {
  const data: Prisma.AttendanceUpdateInput = countAttendee ? { totalAttendees: { increment: 1 } } : {};
  const normalizedGender = String(gender || '').toLowerCase();
  if (normalizedGender === 'male') data.maleCount = { increment: 1 };
  if (normalizedGender === 'female') data.femaleCount = { increment: 1 };
  if (ageBucket && ['children', 'youth', 'youngAdults', 'adults', 'seniors'].includes(ageBucket)) {
    Object.assign(data, { [ageBucket]: { increment: 1 } });
  }
  if (isGuest) data.newVisitors = { increment: 1 };
  return data;
}

async function getCheckedInTicketGuestCounts(db: Prisma.TransactionClient, eventId: string) {
  const groups = await db.eventTicket.groupBy({
    by: ['guestGender'],
    where: { eventId, attended: true, status: { in: ['confirmed', 'used'] }, guestGender: { in: ['male', 'female'] } },
    _count: { _all: true },
  });
  return {
    maleCount: groups.find(group => group.guestGender === 'male')?._count._all ?? 0,
    femaleCount: groups.find(group => group.guestGender === 'female')?._count._all ?? 0,
  };
}

const visitorParticipantMethods = ['visitor_detail', 'legacy_visitor'];

function visitorToParticipantData(visitor: z.infer<typeof visitorSchema>, attendanceId: string, method = 'visitor_detail') {
  return {
    attendanceId,
    guestName: visitor.name.trim(),
    guestEmail: visitor.email?.trim() || null,
    guestPhone: visitor.phone?.trim() || null,
    guestGender: visitor.gender?.trim() || null,
    guestAgeBracket: visitor.ageBracket?.trim() || null,
    guestResidentialArea: visitor.residentialArea?.trim() || null,
    guestHowHeard: visitor.howHeard?.trim() || null,
    guestNotes: visitor.notes?.trim() || null,
    invitedByUserId: visitor.invitedByUserId?.trim() || null,
    isNewConvert: visitor.isNewConvert ?? false,
    guestFirstTime: false,
    checkInMethod: method,
    status: 'present',
  };
}

function participantToVisitor(participant: any) {
  return {
    id: participant.id,
    attendanceId: participant.attendanceId,
    name: participant.guestName,
    phone: participant.guestPhone,
    email: participant.guestEmail,
    residentialArea: participant.guestResidentialArea,
    gender: participant.guestGender,
    ageBracket: participant.guestAgeBracket,
    howHeard: participant.guestHowHeard,
    notes: participant.guestNotes,
    invitedBy: participant.invitedBy,
    invitedByUserId: participant.invitedByUserId,
    invitedByUser: participant.invitedByUser,
    isFirstTime: participant.guestFirstTime,
    isNewConvert: participant.isNewConvert,
    createdAt: participant.createdAt,
    attendance: participant.attendance,
  };
}

function normalizeVisitorPhone(value?: string | null): string | null {
  const digits = value?.replace(/\D/g, '') ?? '';
  if (!digits) return null;
  return digits.startsWith('265') && digits.length > 9 ? digits.slice(3) : digits;
}

function normalizeVisitorEmail(value?: string | null): string | null {
  const email = value?.trim().toLowerCase();
  return email || null;
}

function normalizeVisitorName(value?: string | null): string | null {
  const name = value?.trim().replace(/\s+/g, ' ').toLowerCase();
  return name || null;
}

function serviceVisitorIdentityKey(participant: any): string | null {
  const churchKey = participant.attendance?.churchId || participant.attendance?.church?.name || 'unknown';
  const email = normalizeVisitorEmail(participant.guestEmail);
  if (email) return `church:${churchKey}:email:${email}`;
  const phone = normalizeVisitorPhone(participant.guestPhone);
  if (phone) return `church:${churchKey}:phone:${phone}`;
  const name = normalizeVisitorName(participant.guestName);
  if (!name) return null;
  return `church:${churchKey}:name:${name}`;
}

function serviceVisitorDate(participant: any): Date | null {
  const value = participant.attendance?.date || participant.createdAt;
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date : null;
}

function uniqueText(values: Array<string | null | undefined>): string {
  return Array.from(new Set(values.map(value => value?.trim()).filter(Boolean) as string[])).join('; ');
}

function serviceVisitorInviter(participant: any): string {
  if (participant.invitedByUser) {
    const fullName = `${participant.invitedByUser.firstName ?? ''} ${participant.invitedByUser.lastName ?? ''}`.trim();
    if (fullName) return fullName;
    if (participant.invitedByUser.email) return participant.invitedByUser.email;
    if (participant.invitedByUser.phone) return participant.invitedByUser.phone;
  }
  return participant.invitedBy || '';
}

function groupedServiceVisitorSummary(filteredParticipants: any[], historyParticipants: any[]) {
  const filteredKeys = new Set(filteredParticipants.map(serviceVisitorIdentityKey).filter(Boolean) as string[]);
  const groups = new Map<string, any[]>();

  for (const participant of historyParticipants) {
    const key = serviceVisitorIdentityKey(participant);
    if (!key || !filteredKeys.has(key)) continue;
    const group = groups.get(key) || [];
    group.push(participant);
    groups.set(key, group);
  }

  return Array.from(groups.values())
    .map(group => {
      const sorted = [...group].sort((a, b) => (serviceVisitorDate(a)?.getTime() ?? 0) - (serviceVisitorDate(b)?.getTime() ?? 0));
      const first = sorted[0];
      const latest = sorted[sorted.length - 1] || first;
      const firstDate = serviceVisitorDate(first);
      const lastDate = serviceVisitorDate(latest);
      const hasFirstVisit = group.some(row => row.guestFirstTime) || group.length === 1;
      const hasReturnVisit = group.length > 1 || group.some(row => row.guestFirstTime === false && !hasFirstVisit);

      return {
        id: serviceVisitorIdentityKey(first),
        name: latest.guestName || first.guestName,
        phone: latest.guestPhone || first.guestPhone,
        email: latest.guestEmail || first.guestEmail,
        residentialArea: latest.guestResidentialArea || first.guestResidentialArea,
        gender: latest.guestGender || first.guestGender,
        ageBracket: latest.guestAgeBracket || first.guestAgeBracket,
        howHeard: latest.guestHowHeard || first.guestHowHeard,
        notes: uniqueText(group.map(row => row.guestNotes)),
        invitedBy: uniqueText(group.map(serviceVisitorInviter)),
        isFirstVisit: hasFirstVisit,
        isReturnVisit: hasReturnVisit,
        totalVisits: group.length,
        firstVisitDate: firstDate?.toISOString() || null,
        lastVisitDate: lastDate?.toISOString() || null,
        isNewConvert: group.some(row => row.isNewConvert),
        churchesVisited: uniqueText(group.map(row => row.attendance?.church?.name)),
        serviceTypes: uniqueText(group.map(row => row.attendance?.serviceType)),
      };
    })
    .sort((a, b) => new Date(b.lastVisitDate || 0).getTime() - new Date(a.lastVisitDate || 0).getTime());
}

function mergeAttendanceIncrement(target: any, increment: any) {
  for (const [key, value] of Object.entries(increment)) {
    const amount = (value as any)?.increment ?? 0;
    if (!amount) continue;
    target[key] = { increment: (target[key]?.increment ?? 0) + amount };
  }
  return target;
}

function extractQrToken(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return '';
  const match = trimmed.match(/\/member-qr\/([^/?#]+)/i) || trimmed.match(/[?&]token=([^&#]+)/i);
  return decodeURIComponent(match?.[1] || trimmed);
}

function extractTicketNumber(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return '';
  const patterns = [
    /\/ticket\/([^/?#]+)/i,
    /[?&]ticket=([^&#]+)/i,
    /[?&]ticketNumber=([^&#]+)/i,
    /^event-ticket:(.+)$/i,
  ];
  for (const pattern of patterns) {
    const match = trimmed.match(pattern);
    if (match?.[1]) return decodeURIComponent(match[1]).trim();
  }
  return trimmed;
}

function parseRequiredDate(value: string, label: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return { ok: false as const, message: `Invalid ${label}` };
  }
  return { ok: true as const, date };
}

function validateOptionalDate(value: string | null | undefined, label: string) {
  if (!value) return { ok: true as const, date: null };
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return { ok: false as const, message: `Invalid ${label}` };
  }
  return { ok: true as const, date };
}

function isQrOpen(attendance: any) {
  const now = new Date();
  if (!attendance.digitalCheckInEnabled || attendance.qrStatus !== 'active') return false;
  if (attendance.qrActiveFrom && new Date(attendance.qrActiveFrom) > now) return false;
  if (attendance.qrActiveUntil && new Date(attendance.qrActiveUntil) < now) return false;
  return true;
}

function eventChurchIds(event: any): string[] {
  const ids = new Set<string>();
  if (event?.churchId) ids.add(event.churchId);
  for (const link of event?.linkedChurches || []) {
    if (link.churchId) ids.add(link.churchId);
  }
  return Array.from(ids);
}

async function resolveAttendanceTargetChurch(
  eventId: string | undefined,
  requestedChurchId: string | undefined,
  accessibleChurchIds: string[],
) {
  if (!eventId) {
    if (!requestedChurchId) return { ok: false as const, status: 400, message: 'Church ID required' };
    if (!accessibleChurchIds.includes(requestedChurchId)) return { ok: false as const, status: 403, message: 'Access denied to this church' };
    return { ok: true as const, churchId: requestedChurchId, event: null };
  }

  const event = await (prisma.event as any).findUnique({
    where: { id: eventId },
    include: { linkedChurches: { select: { churchId: true } } },
  });
  if (!event) return { ok: false as const, status: 404, message: 'Event not found' };

  const allowedEventChurchIds = eventChurchIds(event);
  const canAccessEvent = allowedEventChurchIds.some(id => accessibleChurchIds.includes(id));
  if (!canAccessEvent) return { ok: false as const, status: 403, message: 'Access denied to this event' };
  if (event.status === 'cancelled') return { ok: false as const, status: 400, message: 'Cannot start attendance for a cancelled event' };

  return { ok: true as const, churchId: event.churchId, event };
}

async function canAccessAttendanceRecord(record: any, accessibleChurchIds: string[]) {
  if (accessibleChurchIds.includes(record.churchId)) return true;
  if (!record.eventId) return false;
  const event = await (prisma.event as any).findUnique({
    where: { id: record.eventId },
    include: { linkedChurches: { select: { churchId: true } } },
  });
  if (!event) return false;
  return eventChurchIds(event).some(id => accessibleChurchIds.includes(id));
}

async function attendanceAcceptsChurch(attendance: any, churchId?: string | null) {
  if (!churchId) return false;
  if (!attendance.eventId) return churchId === attendance.churchId;
  const event = await (prisma.event as any).findUnique({
    where: { id: attendance.eventId },
    include: { linkedChurches: { select: { churchId: true } } },
  });
  if (!event) return false;
  return eventChurchIds(event).includes(churchId);
}

async function getAttendanceLinkedChurchIds(attendance: any) {
  if (!attendance.eventId) return [attendance.churchId].filter(Boolean);
  const event = await (prisma.event as any).findUnique({
    where: { id: attendance.eventId },
    include: { linkedChurches: { select: { churchId: true } } },
  });
  return event ? eventChurchIds(event) : [attendance.churchId].filter(Boolean);
}

async function findLinkedMemberByContact(attendance: any, email?: string | null, phone?: string | null) {
  const linkedChurchIds = await getAttendanceLinkedChurchIds(attendance);
  if (!linkedChurchIds.length) return null;

  const normalizedEmail = normalizeContactValue(email);
  const phoneKeys = phoneLookupKeys(phone);
  const contactWhere = [
    ...(normalizedEmail ? [{ email: normalizedEmail }] : []),
    ...(phoneKeys.length ? [{ phone: { in: phoneKeys } }] : []),
  ];
  if (!contactWhere.length) return null;

  return prisma.user.findFirst({
    where: {
      churchId: { in: linkedChurchIds },
      status: 'active',
      loginEnabled: true,
      memberType: { not: 'child' },
      OR: contactWhere,
    },
    select: {
      id: true,
      churchId: true,
      firstName: true,
      lastName: true,
      email: true,
      phone: true,
      memberType: true,
      gender: true,
      dateOfBirth: true,
      church: { select: { id: true, name: true } },
    },
  });
}

async function createMatchedMemberParticipant(tx: any, attendanceId: string, member: any, checkInMethod: string) {
  const created = await tx.attendanceParticipant.create({
    data: {
      attendanceId,
      sourceChurchId: member.churchId,
      userId: member.id,
      checkInMethod,
    },
    include: {
      user: {
        select: {
          firstName: true,
          lastName: true,
          email: true,
          phone: true,
          memberType: true,
          gender: true,
          dateOfBirth: true,
          church: { select: { id: true, name: true } },
        },
      },
      sourceChurch: { select: { id: true, name: true } },
    },
  });
  await tx.attendance.update({
    where: { id: attendanceId },
    data: attendanceIncrementData(member.gender, ageBucketForMember(member)),
  });
  return created;
}

async function assertAttendanceAccess(req: Request, attendanceId: string) {
  const record = await (prisma.attendance as any).findUnique({
    where: { id: attendanceId },
    include: { church: { select: { id: true, name: true, ministryAdminId: true } } },
  });
  if (!record) return { ok: false as const, status: 404, message: 'Record not found' };

  const accessibleChurchIds = await getAccessibleChurchIds(
    req.user?.role!,
    req.user?.churchId,
    req.user?.districts,
    req.user?.traditionalAuthorities,
    req.user?.regions,
    req.user?.userId
  );

  if (!(await canAccessAttendanceRecord(record, accessibleChurchIds))) {
    return { ok: false as const, status: 403, message: 'Access denied' };
  }

  return { ok: true as const, record };
}

function normalizeContactValue(value?: string | null) {
  return String(value || '').trim().toLowerCase();
}

function normalizePhoneValue(value?: string | null) {
  return String(value || '').replace(/\D/g, '');
}

function phoneLookupKeys(value?: string | null) {
  const raw = String(value || '').trim();
  const digits = normalizePhoneValue(value);
  const keys = new Set<string>();
  if (raw) keys.add(raw.toLowerCase());
  if (digits) keys.add(digits);

  if (digits.startsWith('265') && digits.length === 12) {
    const localNine = digits.slice(3);
    keys.add(localNine);
    keys.add(`0${localNine}`);
    keys.add(`265${localNine}`);
    keys.add(`+265${localNine}`);
  } else if (digits.startsWith('0') && digits.length === 10) {
    const localNine = digits.slice(1);
    keys.add(localNine);
    keys.add(`0${localNine}`);
    keys.add(`265${localNine}`);
    keys.add(`+265${localNine}`);
  } else if (digits.length === 9) {
    keys.add(digits);
    keys.add(`0${digits}`);
    keys.add(`265${digits}`);
    keys.add(`+265${digits}`);
  }

  return Array.from(keys).filter(Boolean);
}

async function enrichAttendanceRecordsWithParticipantCounts(records: any[]) {
  if (!records.length) return records;

  const attendanceIds = records.map(record => record.id).filter(Boolean);
  const recordById = new Map(records.map(record => [record.id, record]));
  const participantDelegate = (prisma as any).attendanceParticipant;
  const participants = await participantDelegate.findMany({
    where: { attendanceId: { in: attendanceIds } },
      select: {
        attendanceId: true,
        sourceChurchId: true,
        userId: true,
        guestEmail: true,
        guestPhone: true,
        guestFirstTime: true,
        status: true,
        eventTicket: { select: { attendeeAffiliation: true } },
        user: { select: { churchId: true } },
    },
  });

  const guestEmails: string[] = Array.from(new Set(
    participants
      .filter((participant: any) => !participant.userId)
      .map((participant: any) => normalizeContactValue(participant.guestEmail))
      .filter((value: string): value is string => Boolean(value))
  ));
  const guestPhones: string[] = Array.from(new Set(
    participants
      .filter((participant: any) => !participant.userId)
      .flatMap((participant: any) => phoneLookupKeys(participant.guestPhone))
  ));

  const matchedMembers = (guestEmails.length || guestPhones.length)
    ? await prisma.user.findMany({
        where: {
          status: 'active',
          loginEnabled: true,
          memberType: { not: 'child' },
          OR: [
            ...(guestEmails.length ? [{ email: { in: guestEmails } }] : []),
            ...(guestPhones.length ? [{ phone: { in: guestPhones } }] : []),
          ],
        },
        select: {
          id: true,
          email: true,
          phone: true,
          ministryAdminId: true,
          church: { select: { id: true, ministryAdminId: true } },
        },
      })
    : [];

  const membersByEmail = new Map<string, any[]>();
  const membersByPhone = new Map<string, any[]>();
  for (const member of matchedMembers) {
    const email = normalizeContactValue(member.email);
    const phoneKeys = phoneLookupKeys(member.phone);
    if (email) membersByEmail.set(email, [...(membersByEmail.get(email) || []), member]);
    for (const phone of phoneKeys) {
      membersByPhone.set(phone, [...(membersByPhone.get(phone) || []), member]);
    }
  }

  const counts = new Map<string, { trueVisitors: number; ministryMemberGuests: number; checkedInParticipants: number; firstTimeVisitors: number }>();
  for (const id of attendanceIds) {
    counts.set(id, { trueVisitors: 0, ministryMemberGuests: 0, checkedInParticipants: 0, firstTimeVisitors: 0 });
  }

  for (const participant of participants) {
    const record = recordById.get(participant.attendanceId);
    const rowCounts = counts.get(participant.attendanceId);
    if (!record || !rowCounts) continue;
    if (record.eventId && participant.status !== 'present') continue;
    rowCounts.checkedInParticipants += 1;

    if (participant.userId) {
      const sourceChurchId = participant.sourceChurchId || participant.user?.churchId;
      if (sourceChurchId && sourceChurchId !== record.churchId) {
        rowCounts.ministryMemberGuests += 1;
      }
      continue;
    }

    const ministryAdminId = record.church?.ministryAdminId || null;
    const emailMatches = membersByEmail.get(normalizeContactValue(participant.guestEmail)) || [];
    const phoneMatches = phoneLookupKeys(participant.guestPhone).flatMap(phone => membersByPhone.get(phone) || []);
    const matchedMinistryMember = [...emailMatches, ...phoneMatches].some(member => {
      const memberMinistryId = member.ministryAdminId || member.church?.ministryAdminId || null;
      return ministryAdminId && memberMinistryId === ministryAdminId;
    });

    const ticketMinistryMember = record.eventId && ['listed_member', 'ministry_member'].includes(participant.eventTicket?.attendeeAffiliation || '');
    if (matchedMinistryMember || ticketMinistryMember) rowCounts.ministryMemberGuests += 1;
    else {
      rowCounts.trueVisitors += 1;
      if (participant.guestFirstTime) rowCounts.firstTimeVisitors += 1;
    }
  }

  return records.map(record => ({
    ...record,
    checkedInParticipants: counts.get(record.id)?.checkedInParticipants ?? 0,
    trueVisitors: counts.get(record.id)?.trueVisitors ?? 0,
    ministryMemberGuests: counts.get(record.id)?.ministryMemberGuests ?? 0,
    firstTimeVisitors: counts.get(record.id)?.firstTimeVisitors ?? 0,
  }));
}

async function getTicketAttendanceHistory(
  eventScope: Prisma.EventWhereInput,
  churchIds: string[],
  savedAttendanceScope: Prisma.AttendanceWhereInput,
) {
  const counts = await prisma.eventTicket.groupBy({
    by: ['eventId'],
    where: {
      churchId: { in: churchIds },
      attended: true,
      status: { in: ['confirmed', 'used'] },
      event: eventScope,
    },
    _count: { _all: true },
  });
  if (!counts.length) return [];

  const ids = counts.map(row => row.eventId);
  const [events, saved] = await Promise.all([
    prisma.event.findMany({
      where: { id: { in: ids } },
      select: { id: true, title: true, requiresTicket: true, date: true, churchId: true, church: { select: { id: true, name: true } } },
    }),
    prisma.attendance.findMany({
      where: { AND: [savedAttendanceScope, { eventId: { in: ids } }] },
      distinct: ['eventId'],
      select: { eventId: true },
    }),
  ]);
  const savedEventIds = new Set(saved.map(record => record.eventId));
  const countsByEvent = new Map(counts.map(row => [row.eventId, row._count._all]));
  return events.filter(event => !savedEventIds.has(event.id)).map(event => ({
    id: `ticket-history:${event.id}`,
    source: 'ticket_roster' as const,
    eventId: event.id,
    event: { id: event.id, title: event.title, requiresTicket: event.requiresTicket },
    date: event.date,
    churchId: event.churchId,
    church: event.church,
    totalAttendees: countsByEvent.get(event.id) ?? 0,
    serviceType: 'Event',
  }));
}

export async function getAttendance(req: Request, res: Response): Promise<void> {
  const userId = req.user?.userId;
  const churchId = req.user?.churchId;
  const roleName = req.user?.role ?? 'member';
  const { churchId: filterChurchId, serviceType, startDate, endDate, kind, eventId } = req.query;
  
  if (!userId) {
    res.status(401).json({ success: false, message: 'Not authenticated' });
    return;
  }

  // Use getAccessibleChurchIds for all roles
  const accessibleChurchIds = await getAccessibleChurchIds(
    roleName,
    churchId,
    req.user?.districts,
    req.user?.traditionalAuthorities,
    req.user?.regions,
    userId
  );

  if (accessibleChurchIds.length === 0) {
    res.json({ success: true, data: [] });
    return;
  }

  let scopedChurchIds = accessibleChurchIds;
  
  // Apply filters
  if (filterChurchId && typeof filterChurchId === 'string') {
    // Ensure the filtered church is in accessible churches
    if (accessibleChurchIds.includes(filterChurchId)) {
      scopedChurchIds = [filterChurchId];
    } else {
      // User doesn't have access to this church
      res.json({ success: true, data: [] });
      return;
    }
  }
  const selectedEventId = typeof eventId === 'string' && eventId ? eventId : undefined;
  const scopedChurch = { churchId: { in: scopedChurchIds } };
  const eventScope: Prisma.EventWhereInput = {
    id: selectedEventId,
    OR: [scopedChurch, { linkedChurches: { some: scopedChurch } }],
  };
  const accessibleEvents = kind === 'service' ? [] : await prisma.event.findMany({ where: eventScope, select: { id: true } });
  const accessibleEventIds = accessibleEvents.map(event => event.id);
  const serviceScope = { ...scopedChurch, eventId: null };
  const eventAttendanceScope: Prisma.AttendanceWhereInput = {
    OR: [
      { ...scopedChurch, eventId: selectedEventId ?? { not: null } },
      { eventId: { in: accessibleEventIds } },
    ],
  };
  const whereClause: Prisma.AttendanceWhereInput = kind === 'service' ? serviceScope : kind === 'event'
    ? { AND: [eventAttendanceScope] } : { OR: [serviceScope, eventAttendanceScope] };
  if (serviceType && typeof serviceType === 'string') {
    whereClause.serviceType = serviceType;
  }
  let period: ReturnType<typeof dateRangeInTimeZone> | undefined;
  if ((startDate && typeof startDate === 'string') || (endDate && typeof endDate === 'string')) {
    const timezone = await resolveTimeZone({ req, churchId: typeof filterChurchId === 'string' ? filterChurchId : churchId });
    period = dateRangeInTimeZone(
      typeof startDate === 'string' ? startDate : undefined,
      typeof endDate === 'string' ? endDate : undefined,
      timezone,
    );
    whereClause.date = period;
  }

  const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
  const isExport = req.query.export === 'true';
  const maxLimit = isExport ? 5000 : 500;
  const limit = Math.max(1, Math.min(parseInt(req.query.limit as string, 10) || (isExport ? maxLimit : 100), maxLimit));

  const [records, total, ticketHistory] = await Promise.all([
    prisma.attendance.findMany({
      where: whereClause,
      select: { ...attendanceListSelect, sharedAccessLink: req.user?.permissions?.includes('attendance:update') ? attendanceListSelect.sharedAccessLink : false, scannerAccessLink: req.user?.permissions?.includes('attendance:update') ? attendanceListSelect.scannerAccessLink : false },
      orderBy: [{ date: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.attendance.count({ where: whereClause }),
    kind === 'event' && req.query.includeTicketHistory === 'true' && page === 1
      ? getTicketAttendanceHistory({ ...eventScope, date: period }, scopedChurchIds, eventAttendanceScope)
      : undefined,
  ]);
  
  const enrichedRecords = await enrichAttendanceRecordsWithParticipantCounts(records);
  const visibleEventIds = new Set(accessibleEventIds);
  const ids = kind === 'event' ? [...new Set(records.flatMap(record => record.eventId && visibleEventIds.has(record.eventId) ? [record.eventId] : []))] : [];
  const events = ids.length ? await prisma.event.findMany({
    where: { id: { in: ids } }, select: { id: true, title: true, requiresTicket: true },
  }) : [];
  const eventsById = new Map(events.map(event => [event.id, event]));
  const data = kind === 'event' ? enrichedRecords.map(record => ({ ...record, event: eventsById.get(record.eventId) ?? null })) : enrichedRecords;
  res.json({ success: true, data, ticketHistory, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } });
}

export async function createAttendance(req: Request, res: Response): Promise<void> {
  const userId = req.user?.userId;
  const churchId = req.user?.churchId;
  const roleName = req.user?.role;
  
  // Check if user has attendance_tracking feature
  const { hasFeature } = await import('../lib/packageChecker');
  if (!(await hasFeature(userId!, 'attendance_tracking'))) {
    res.status(403).json({ success: false, message: 'Your package does not include Attendance Tracking. Please upgrade to access this feature.' });
    return;
  }
  
  const parsed = createAttendanceSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: parsed.error.errors[0].message });
    return;
  }

  const { churchId: requestedChurchId, eventId, serviceId, visitors, ticketRosterOnly, startOnly, ...data } = parsed.data;
  if (ticketRosterOnly && (!eventId || serviceId)) {
    res.status(400).json({ success: false, message: 'Select an event to save ticket attendance.' });
    return;
  }
  if (startOnly && (!eventId || ticketRosterOnly || visitors?.length)) {
    res.status(400).json({ success: false, message: 'Choose an event to start an attendance record.' });
    return;
  }
  if (serviceId && eventId) {
    res.status(400).json({ success: false, message: 'Choose a service or an event' });
    return;
  }
  if (!serviceId && !eventId) {
    res.status(400).json({ success: false, message: 'Select a service or event for attendance' });
    return;
  }
  if (eventId && !(await hasFeature(userId!, 'event_attendance'))) {
    res.status(403).json({ success: false, message: 'Your package does not include Event Attendance. Please upgrade to access this feature.' });
    return;
  }

  // Verify user has access to this church
  const accessibleChurchIds = await getAccessibleChurchIds(
    roleName!,
    churchId,
    req.user?.districts,
    req.user?.traditionalAuthorities,
    req.user?.regions,
    userId
  );

  const service = serviceId ? await prisma.service.findUnique({
    where: { id: serviceId },
    include: { linkedChurches: { select: { churchId: true } } },
  }) : null;
  if (serviceId && !service) {
    res.status(404).json({ success: false, message: 'Service not found' });
    return;
  }
  const serviceChurchIds = service
    ? [...new Set([service.churchId, ...service.linkedChurches.map(link => link.churchId)])]
    : [];
  if (service && !serviceChurchIds.some(id => accessibleChurchIds.includes(id))) {
    res.status(403).json({ success: false, message: 'Access denied to this service' });
    return;
  }
  if (service?.status === 'cancelled') {
    res.status(400).json({ success: false, message: 'Cannot start attendance for a cancelled service' });
    return;
  }
  if (service && (await prisma.attendance.findUnique({ where: { serviceId: service.id } }))) {
    res.status(409).json({ success: false, message: 'Attendance already exists for this service' });
    return;
  }

  const target = await resolveAttendanceTargetChurch(eventId, service?.churchId || requestedChurchId, accessibleChurchIds);
  if (!target.ok) {
    res.status(target.status).json({ success: false, message: target.message });
    return;
  }
  const targetChurchId = target.churchId;

  const parsedAttendanceDate = parseRequiredDate(data.date, 'attendance date');
  if (!parsedAttendanceDate.ok) {
    res.status(400).json({ success: false, message: parsedAttendanceDate.message });
    return;
  }
  const attendanceDate = service?.startsAt || parsedAttendanceDate.date;
  const dateOnly = new Date(attendanceDate.getFullYear(), attendanceDate.getMonth(), attendanceDate.getDate());

  // Auto-set newVisitors count from visitors array if provided
  const newVisitorsCount = visitors && visitors.length > 0 ? visitors.length : data.newVisitors;
  const newConvertsCount = visitors?.filter(v => v.isNewConvert).length ?? 0;

  if (eventId && (startOnly || ticketRosterOnly)) {
    const outcome = await withEventInventory(eventId, async db => {
      const existing = await db.attendance.findFirst({ where: { eventId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
      if (startOnly && existing) return { record: existing, created: false };

      const ticketCount = await db.eventTicket.count({ where: { eventId, attended: true, status: { not: 'cancelled' } } });
      if (existing) {
        const otherAttendees = await db.attendanceParticipant.count({ where: { attendanceId: existing.id, eventTicketId: null } });
        const record = await db.attendance.update({ where: { id: existing.id }, data: { totalAttendees: ticketCount + otherAttendees } });
        return { record, created: false };
      }

      const record = await db.attendance.create({
        data: { ...data, ...await getCheckedInTicketGuestCounts(db, eventId), churchId: targetChurchId, eventId, date: attendanceDate, totalAttendees: ticketCount, serviceType: data.serviceType || 'Event' },
      });
      return { record, created: true };
    });
    res.status(outcome.created ? 201 : 200).json({ success: true, data: outcome.record, updated: !outcome.created });
    return;
  }

  if (eventId) {
    const existing = await prisma.attendance.findFirst({
      where: { eventId },
    });

    if (existing) {
      const updated = await prisma.attendance.update({
        where: { id: existing.id },
        data: {
          totalAttendees: data.totalAttendees,
          maleCount: data.maleCount,
          femaleCount: data.femaleCount,
          children: data.children,
          youth: data.youth,
          youngAdults: data.youngAdults,
          adults: data.adults,
          seniors: data.seniors,
          newVisitors: newVisitorsCount,
          newConverts: newConvertsCount,
          serviceType: data.serviceType || existing.serviceType,
          notes: data.notes,
        },
      });
      if (visitors?.length) {
        await (prisma as any).attendanceParticipant.createMany({
          data: visitors.map(v => visitorToParticipantData(v, existing.id)),
        });
      }
      res.json({ success: true, data: updated, updated: true });
      return;
    }
  }

  // Create new record with visitors in a transaction
  const record = await prisma.$transaction(async (tx) => {
    const attendance = await tx.attendance.create({
      data: { ...data, serviceType: service?.type || service?.title || data.serviceType, serviceId, newVisitors: newVisitorsCount, newConverts: newConvertsCount, churchId: targetChurchId, eventId, date: attendanceDate },
    });
    if (visitors?.length) {
      await (tx as any).attendanceParticipant.createMany({
        data: visitors.map(v => visitorToParticipantData(v, attendance.id)),
      });
    }
    return attendance;
  });

  res.status(201).json({ success: true, data: record });
}

export async function startQrAttendance(req: Request, res: Response): Promise<void> {
  const userId = req.user?.userId;
  const churchId = req.user?.churchId;
  const roleName = req.user?.role;

  const { hasFeature } = await import('../lib/packageChecker');
  if (!(await hasFeature(userId!, 'attendance_tracking'))) {
    res.status(403).json({ success: false, message: 'Your package does not include Attendance Tracking. Please upgrade to access this feature.' });
    return;
  }

  const parsed = startQrAttendanceSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: parsed.error.errors[0].message });
    return;
  }
  if (parsed.data.eventId && !(await hasFeature(userId!, 'event_attendance'))) {
    res.status(403).json({ success: false, message: 'Your package does not include Event Attendance. Please upgrade to access this feature.' });
    return;
  }
  if (parsed.data.serviceId && parsed.data.eventId) {
    res.status(400).json({ success: false, message: 'Choose a service or an event' });
    return;
  }
  if (!parsed.data.serviceId && !parsed.data.eventId) {
    res.status(400).json({ success: false, message: 'Select a service or event for attendance' });
    return;
  }

  const accessibleChurchIds = await getAccessibleChurchIds(
    roleName!,
    churchId,
    req.user?.districts,
    req.user?.traditionalAuthorities,
    req.user?.regions,
    userId
  );

  const service = parsed.data.serviceId ? await prisma.service.findUnique({
    where: { id: parsed.data.serviceId },
    include: { linkedChurches: { select: { churchId: true } } },
  }) : null;
  if (parsed.data.serviceId && !service) {
    res.status(404).json({ success: false, message: 'Service not found' });
    return;
  }
  const serviceChurchIds = service
    ? [...new Set([service.churchId, ...service.linkedChurches.map(link => link.churchId)])]
    : [];
  if (service && !serviceChurchIds.some(id => accessibleChurchIds.includes(id))) {
    res.status(403).json({ success: false, message: 'Access denied to this service' });
    return;
  }
  if (service?.status === 'cancelled') {
    res.status(400).json({ success: false, message: 'Cannot start attendance for a cancelled service' });
    return;
  }
  const target = await resolveAttendanceTargetChurch(parsed.data.eventId, service?.churchId || parsed.data.churchId, accessibleChurchIds);
  if (!target.ok) {
    res.status(target.status).json({ success: false, message: target.message });
    return;
  }
  const targetChurchId = target.churchId;

  const parsedAttendanceDate = parseRequiredDate(parsed.data.date, 'attendance date');
  if (!parsedAttendanceDate.ok) {
    res.status(400).json({ success: false, message: parsedAttendanceDate.message });
    return;
  }
  const attendanceDate = service?.startsAt || parsedAttendanceDate.date;
  const qrActiveFrom = validateOptionalDate(parsed.data.qrActiveFrom, 'QR active from');
  const qrActiveUntil = validateOptionalDate(parsed.data.qrActiveUntil, 'QR active until');
  if (!qrActiveFrom.ok) {
    res.status(400).json({ success: false, message: qrActiveFrom.message });
    return;
  }
  if (!qrActiveUntil.ok) {
    res.status(400).json({ success: false, message: qrActiveUntil.message });
    return;
  }
  const effectiveQrActiveFrom = qrActiveFrom.date || attendanceDate;
  if (qrActiveUntil.date && qrActiveUntil.date <= effectiveQrActiveFrom) {
    res.status(400).json({ success: false, message: 'QR active until must be after QR active from' });
    return;
  }
  const eventId = parsed.data.eventId;
  const targetWhere = service ? { serviceId: service.id } : { eventId };
  const include = { church: { select: { id: true, name: true } }, _count: { select: { participants: true } } } satisfies Prisma.AttendanceInclude;
  const startQr = async (db: Prisma.TransactionClient) => {
    const existing = await db.attendance.findFirst({ where: targetWhere, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    if (existing) {
      const record = await db.attendance.update({
        where: { id: existing.id },
        data: {
          digitalCheckInEnabled: true,
          qrStatus: 'active',
          qrToken: existing.qrToken || generateQrToken(),
          qrActiveFrom: qrActiveFrom.date || existing.qrActiveFrom || attendanceDate,
          qrActiveUntil: qrActiveUntil.date,
        },
        include,
      });
      return { record, created: false };
    }

    const record = await db.attendance.create({
      data: {
        churchId: targetChurchId,
        eventId,
        serviceId: service?.id,
        date: attendanceDate,
        totalAttendees: eventId ? await db.eventTicket.count({
          where: { eventId, attended: true, status: { not: 'cancelled' } },
        }) : 0,
        ...(eventId ? await getCheckedInTicketGuestCounts(db, eventId) : {}),
        serviceType: service?.type || service?.title || parsed.data.serviceType,
        notes: parsed.data.notes,
        digitalCheckInEnabled: true,
        qrStatus: 'active',
        qrToken: generateQrToken(),
        qrActiveFrom: effectiveQrActiveFrom,
        qrActiveUntil: qrActiveUntil.date,
      },
      include,
    });
    return { record, created: true };
  };

  const outcome = eventId ? await withEventInventory(eventId, startQr) : await startQr(prisma);
  res.status(outcome.created ? 201 : 200).json({ success: true, data: outcome.record, updated: !outcome.created });
}

export async function getAttendanceById(req: Request, res: Response): Promise<void> {
  const id = String(req.params.id);
  const access = await assertAttendanceAccess(req, id);
  if (!access.ok) {
    res.status(access.status).json({ success: false, message: access.message });
    return;
  }

  const record = await (prisma.attendance as any).findUnique({
    where: { id },
    select: { ...attendanceListSelect, sharedAccessLink: req.user?.permissions?.includes('attendance:update') ? attendanceListSelect.sharedAccessLink : false, scannerAccessLink: req.user?.permissions?.includes('attendance:update') ? attendanceListSelect.scannerAccessLink : false },
  });
  const event = record?.eventId ? await prisma.event.findUnique({
    where: { id: record.eventId }, select: { id: true, title: true, requiresTicket: true },
  }) : null;
  res.json({ success: true, data: record ? { ...record, event } : record });
}

export async function updateAttendance(req: Request, res: Response): Promise<void> {
  const userId = req.user?.userId;
  const churchId = req.user?.churchId;
  const roleName = req.user?.role;
  const id = req.params.id as string;

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: parsed.error.errors[0].message });
    return;
  }

  const { churchId: targetChurchId, eventId, serviceId, visitors, ...data } = parsed.data;

  const record = await prisma.attendance.findUnique({
    where: { id },
    include: { church: true },
  });
  if (!record) {
    res.status(404).json({ success: false, message: 'Record not found' });
    return;
  }
  if (serviceId && serviceId !== record.serviceId) {
    res.status(400).json({ success: false, message: 'Service link cannot be changed here' });
    return;
  }
  if (record.serviceId && targetChurchId && targetChurchId !== record.churchId) {
    res.status(400).json({ success: false, message: 'Edit the service to change its church' });
    return;
  }

  // Verify user has access
  const accessibleChurchIds = await getAccessibleChurchIds(
    roleName!,
    churchId,
    req.user?.districts,
    req.user?.traditionalAuthorities,
    req.user?.regions,
    userId
  );

  if (!accessibleChurchIds.includes(record.churchId)) {
    res.status(403).json({ success: false, message: 'Access denied' });
    return;
  }
  if (targetChurchId && !accessibleChurchIds.includes(targetChurchId)) {
    res.status(403).json({ success: false, message: 'Cannot move attendance to a church outside your scope' });
    return;
  }

  const blockingParticipantCount = await (prisma as any).attendanceParticipant.count({
    where: {
      attendanceId: id,
      checkInMethod: { notIn: visitorParticipantMethods },
    },
  });
  const summaryLocked = !!record.qrToken || record.digitalCheckInEnabled || blockingParticipantCount > 0;
  const parsedAttendanceDate = parseRequiredDate(data.date, 'attendance date');
  if (!parsedAttendanceDate.ok) {
    res.status(400).json({ success: false, message: parsedAttendanceDate.message });
    return;
  }

  if (summaryLocked) {
    const updated = await prisma.attendance.update({
      where: { id },
      data: {
        churchId: record.serviceId ? record.churchId : targetChurchId,
        date: record.serviceId ? record.date : parsedAttendanceDate.date,
        serviceType: record.serviceId ? record.serviceType : data.serviceType,
        eventId: record.serviceId ? record.eventId : eventId,
        notes: data.notes,
      },
      select: attendanceListSelect,
    } as any);
    res.json({ success: true, data: updated });
    return;
  }

  const newVisitorsCount = visitors && visitors.length > 0 ? visitors.length : data.newVisitors;
  const newConvertsCount = visitors?.filter(v => v.isNewConvert).length ?? 0;

  const updated = await prisma.$transaction(async (tx) => {
    const attendance = await tx.attendance.update({
      where: { id },
      data: { ...data, newVisitors: newVisitorsCount, newConverts: newConvertsCount, date: record.serviceId ? record.date : parsedAttendanceDate.date, churchId: record.serviceId ? record.churchId : targetChurchId, serviceType: record.serviceId ? record.serviceType : data.serviceType, eventId: record.serviceId ? record.eventId : eventId },
    });
    if (visitors !== undefined) {
      await (tx as any).attendanceParticipant.deleteMany({
        where: { attendanceId: id, checkInMethod: { in: visitorParticipantMethods } },
      });
      if (visitors.length > 0) {
        await (tx as any).attendanceParticipant.createMany({
          data: visitors.map(v => visitorToParticipantData(v, id)),
        });
      }
    }
    return attendance;
  });

  res.json({ success: true, data: updated });
}

export async function getAttendanceVisitors(req: Request, res: Response): Promise<void> {
  const id = String(req.params.id);
  const limit = Math.min(parseInt(req.query.limit as string) || 20, 100);
  const page  = Math.max(1, parseInt(req.query.page  as string) || 1);
  const skip  = (page - 1) * limit;

  const [visitors, total] = await Promise.all([
    (prisma as any).attendanceParticipant.findMany({
      where: { attendanceId: id, checkInMethod: { in: visitorParticipantMethods } },
      include: { invitedByUser: { select: { id: true, firstName: true, lastName: true, email: true, phone: true } } },
      orderBy: { createdAt: 'asc' },
      skip,
      take: limit,
    }),
    (prisma as any).attendanceParticipant.count({ where: { attendanceId: id, checkInMethod: { in: visitorParticipantMethods } } }),
  ]);

  res.json({ success: true, data: visitors.map(participantToVisitor), total, hasMore: skip + visitors.length < total, page, limit });
}

export async function addAttendanceVisitor(req: Request, res: Response): Promise<void> {
  const attendanceId = String(req.params.id);
  const parsed = visitorSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: parsed.error.errors[0].message });
    return;
  }
  const participant = await (prisma as any).attendanceParticipant.create({
    data: visitorToParticipantData(parsed.data, attendanceId),
    include: { invitedByUser: { select: { id: true, firstName: true, lastName: true, email: true, phone: true } } },
  });
  // Keep newVisitors count in sync
  await prisma.attendance.update({
    where: { id: attendanceId },
    data: {
      newVisitors: { increment: 1 },
      ...(parsed.data.isNewConvert ? { newConverts: { increment: 1 } } : {}),
    },
  });
  res.status(201).json({ success: true, data: participantToVisitor(participant) });
}

export async function deleteAttendanceVisitor(req: Request, res: Response): Promise<void> {
  const attendanceId = String(req.params.id);
  const visitorId = String(req.params.visitorId);
  const visitor = await (prisma as any).attendanceParticipant.findFirst({
    where: { id: visitorId, attendanceId, checkInMethod: { in: visitorParticipantMethods } },
    select: { isNewConvert: true },
  });
  if (!visitor) {
    res.status(404).json({ success: false, message: 'Visitor not found' });
    return;
  }
  await (prisma as any).attendanceParticipant.delete({ where: { id: visitorId } });
  await prisma.attendance.update({
    where: { id: attendanceId },
    data: {
      newVisitors: { decrement: 1 },
      ...(visitor.isNewConvert ? { newConverts: { decrement: 1 } } : {}),
    },
  });
  res.json({ success: true });
}

export async function getAttendanceParticipants(req: Request, res: Response): Promise<void> {
  const attendanceId = String(req.params.id);
  const access = await assertAttendanceAccess(req, attendanceId);
  if (!access.ok) {
    res.status(access.status).json({ success: false, message: access.message });
    return;
  }

  const page = Math.max(1, parseInt(req.query.page as string) || 1);
  const limit = Math.max(1, Math.min(parseInt(req.query.limit as string) || 50, 1000));
  const skip = (page - 1) * limit;
  const participantType = String(req.query.participantType || 'all');
  const validParticipantTypes = new Set(['all', 'visitors', 'ministry_member_guests', 'new_converts']);
  if (!validParticipantTypes.has(participantType)) {
    res.status(400).json({ success: false, message: 'Invalid participant type filter' });
    return;
  }
  const participantWhere: any = {
    attendanceId,
    ...(participantType === 'new_converts' ? { isNewConvert: true } : {}),
  };
  const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 120) : '';
  if (q) {
    participantWhere.OR = [
      { guestName: { contains: q } }, { guestEmail: { contains: q } }, { guestPhone: { contains: q } },
      { user: { OR: [{ firstName: { contains: q } }, { lastName: { contains: q } }, { email: { contains: q } }, { phone: { contains: q } }] } },
      { eventTicket: { ticketNumber: { contains: q } } },
    ];
  }

  const participantDelegate = (prisma as any).attendanceParticipant;
  // These filters depend on contact matching, so apply their pagination after enrichment.
  const filterAfterMatching = participantType === 'visitors' || participantType === 'ministry_member_guests';
  const [participants, databaseTotal] = await Promise.all([participantDelegate.findMany({
    where: participantWhere,
    include: {
      user: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          phone: true,
          memberType: true,
          gender: true,
          dateOfBirth: true,
          church: { select: { id: true, name: true } },
        },
      },
      sourceChurch: { select: { id: true, name: true } },
      invitedByUser: { select: { id: true, firstName: true, lastName: true, email: true, phone: true } },
      eventTicket: { select: attendanceTicketSelect },
    },
    orderBy: [{ checkedInAt: 'desc' }, { id: 'desc' }],
    ...(!filterAfterMatching ? { skip, take: limit } : {}),
  }), filterAfterMatching ? Promise.resolve(0) : participantDelegate.count({ where: participantWhere })]);

  const attendanceMinistryId = access.record.church?.ministryAdminId;
  const guestEmails = participants
    .filter((participant: any) => !participant.userId)
    .map((participant: any) => normalizeContactValue(participant.guestEmail))
    .filter((value: string): value is string => Boolean(value));
  const guestPhones = participants
    .filter((participant: any) => !participant.userId)
    .flatMap((participant: any) => phoneLookupKeys(participant.guestPhone));

  let matchedMembers: any[] = [];
  if (attendanceMinistryId && (guestEmails.length > 0 || guestPhones.length > 0)) {
    matchedMembers = await prisma.user.findMany({
      where: {
        AND: [
          {
            OR: [
              { ministryAdminId: attendanceMinistryId },
              { church: { ministryAdminId: attendanceMinistryId } },
            ],
          },
          {
            OR: [
              ...(guestEmails.length ? [{ email: { in: Array.from(new Set<string>(guestEmails)) } }] : []),
              ...(guestPhones.length ? [{ phone: { in: Array.from(new Set<string>(guestPhones)) } }] : []),
            ],
          },
        ],
        status: 'active',
        loginEnabled: true,
        memberType: { not: 'child' },
      },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        phone: true,
        memberType: true,
        church: { select: { id: true, name: true } },
      },
    });
  }

  const memberByEmail = new Map<string, any>();
  const memberByPhone = new Map<string, any>();
  for (const member of matchedMembers) {
    const email = normalizeContactValue(member.email);
    const phoneKeys = phoneLookupKeys(member.phone);
    if (email) memberByEmail.set(email, member);
    for (const phone of phoneKeys) {
      memberByPhone.set(phone, member);
    }
  }

  const enrichedParticipants = participants.map((participant: any) => {
    if (participant.userId) return participant;
    const matchedMember =
      memberByEmail.get(normalizeContactValue(participant.guestEmail)) ||
      phoneLookupKeys(participant.guestPhone).map(phone => memberByPhone.get(phone)).find(Boolean);
    if (!matchedMember) return participant;
    return {
      ...participant,
      ministryMember: {
        id: matchedMember.id,
        firstName: matchedMember.firstName,
        lastName: matchedMember.lastName,
        email: matchedMember.email,
        phone: matchedMember.phone,
        memberType: matchedMember.memberType,
        church: matchedMember.church,
      },
    };
  });
  const filteredParticipants = enrichedParticipants.filter((participant: any) => {
    if (participantType === 'visitors') return !participant.user && !participant.ministryMember;
    if (participantType === 'ministry_member_guests') {
      const userHomeChurchId = participant.user?.church?.id || '';
      return Boolean(
        participant.ministryMember ||
        (participant.user && userHomeChurchId && userHomeChurchId !== access.record.churchId)
      );
    }
    return true;
  });
  const total = filterAfterMatching ? filteredParticipants.length : databaseTotal;
  const pagedParticipants = filterAfterMatching ? filteredParticipants.slice(skip, skip + limit) : filteredParticipants;

  res.json({ success: true, data: pagedParticipants, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } });
}

export async function searchAttendanceMembers(req: Request, res: Response): Promise<void> {
  const attendanceId = String(req.params.id);
  const access = await assertAttendanceAccess(req, attendanceId);
  if (!access.ok) {
    res.status(access.status).json({ success: false, message: access.message });
    return;
  }

  const q = String(req.query.q || '').trim();
  const page = Math.max(1, parseInt(req.query.page as string) || 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit as string) || 70, 1), 100);

  if (q.length < 3) {
    res.json({ success: true, data: [], pagination: { page, limit, total: 0, totalPages: 0 } });
    return;
  }

  const linkedChurchIds = await getAttendanceLinkedChurchIds(access.record);
  if (!linkedChurchIds.length) {
    res.json({ success: true, data: [], pagination: { page, limit, total: 0, totalPages: 0 } });
    return;
  }

  const { members, total } = await searchActiveMembers({ churchIds: linkedChurchIds, query: q, page, limit });

  const participantDelegate = (prisma as any).attendanceParticipant;
  const existing = members.length
    ? await participantDelegate.findMany({
        where: { attendanceId, userId: { in: members.map(member => member.id) } },
        select: { userId: true },
      })
    : [];
  const checkedInIds = new Set(existing.map((participant: any) => participant.userId));
  let dailyStatus: Map<string, boolean> | undefined;
  if (req.query.scanner === 'true' && access.record.eventId) {
    const event = await prisma.event.findUnique({ where: { id: access.record.eventId }, include: certificateEventInclude });
    if (event) {
      const rows = await prisma.eventAttendanceDay.findMany({ where: { eventId: event.id, day: eventDayForInstant(event), attendeeKey: { in: members.map(member => `user:${member.id}`) } }, select: { attendeeKey: true, present: true } });
      dailyStatus = new Map(rows.map(row => [row.attendeeKey, row.present]));
    }
  }

  res.json({
    success: true,
    data: members.map(member => ({ ...member, alreadyCheckedIn: dailyStatus ? dailyStatus.get(`user:${member.id}`) === true : checkedInIds.has(member.id),
      markedAbsentToday: dailyStatus?.get(`user:${member.id}`) === false })),
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  });
}

export async function addManualAttendanceMembers(req: Request, res: Response): Promise<void> {
  const attendanceId = String(req.params.id);
  const parsed = manualMembersSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: parsed.error.errors[0].message });
    return;
  }

  const access = await assertAttendanceAccess(req, attendanceId);
  if (!access.ok) {
    res.status(access.status).json({ success: false, message: access.message });
    return;
  }

  const userIds = Array.from(new Set(parsed.data.userIds));
  const linkedChurchIds = await getAttendanceLinkedChurchIds(access.record);
  const members = await prisma.user.findMany({
    where: { id: { in: userIds }, churchId: { in: linkedChurchIds }, status: 'active' },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
      phone: true,
      memberType: true,
      churchId: true,
      gender: true,
      dateOfBirth: true,
      church: { select: { id: true, name: true } },
    },
  });

  if (!members.length) {
    res.status(400).json({ success: false, message: 'No valid members found for this attendance' });
    return;
  }

  const { created, marked } = await withManualAttendance(access.record.eventId, parsed.data.day, async (tx, markPresent) => {
    const existing = await tx.attendanceParticipant.findMany({
      where: { attendanceId, userId: { in: members.map(member => member.id) } },
      select: { id: true, userId: true, eventTicketId: true, status: true },
    });
    const existingIds = new Set(existing.map(participant => participant.userId));
    const membersToAdd = members.filter(member => !existingIds.has(member.id));
    const rows = [];
    let incrementData: any = {};

    for (const member of membersToAdd) {
      rows.push(await (tx as any).attendanceParticipant.create({
        data: {
          attendanceId,
          sourceChurchId: member.churchId,
          userId: member.id,
          checkInMethod: 'manual_member',
        },
        include: { user: { select: { firstName: true, lastName: true, email: true, phone: true, memberType: true, gender: true, dateOfBirth: true } } },
      }));
      incrementData = mergeAttendanceIncrement(
        incrementData,
        attendanceIncrementData(member.gender, ageBucketForMember(member))
      );
    }

    if (rows.length) {
      await (tx.attendance as any).update({ where: { id: attendanceId }, data: incrementData });
    }
    const dailyAttendees = access.record.eventId
      ? [...rows, ...existing.filter(participant => participant.status === 'present')]
      : rows;
    for (const row of dailyAttendees) await markPresent(attendeeKey(row));
    return { created: rows, marked: dailyAttendees.length };
  });

  res.status(201).json({
    success: true,
    data: created,
    created: created.length,
    marked,
    skipped: userIds.length - marked,
  });
}

export async function addManualAttendanceVisitor(req: Request, res: Response): Promise<void> {
  const attendanceId = String(req.params.id);
  const parsed = manualVisitorSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: parsed.error.errors[0].message });
    return;
  }

  const access = await assertAttendanceAccess(req, attendanceId);
  if (!access.ok) {
    res.status(access.status).json({ success: false, message: access.message });
    return;
  }

  const data = parsed.data;
  const duplicateWhere: any[] = [];
  if (data.guestPhone?.trim()) duplicateWhere.push({ guestPhone: data.guestPhone.trim() });
  if (data.guestEmail?.trim()) duplicateWhere.push({ guestEmail: data.guestEmail.trim() });
  // Resolve the member before obtaining the event transaction lock.
  const matchedMember = await findLinkedMemberByContact(access.record, data.guestEmail, data.guestPhone);
  const result = await withManualAttendance(access.record.eventId, data.day, async (tx, markPresent) => {
    const existing = duplicateWhere.length
      ? await tx.attendanceParticipant.findFirst({ where: { attendanceId, OR: duplicateWhere } })
      : null;
    if (existing) {
      await markPresent(attendeeKey(existing));
      return { data: existing, alreadyCheckedIn: true };
    }
    if (matchedMember) {
      const existingMember = await tx.attendanceParticipant.findUnique({
        where: { attendanceId_userId: { attendanceId, userId: matchedMember.id } },
      });
      const participant = existingMember ?? await createMatchedMemberParticipant(tx, attendanceId, matchedMember, 'manual_visitor_matched_member');
      await markPresent(attendeeKey(participant));
      return { data: participant, alreadyCheckedIn: Boolean(existingMember), matchedMember: true };
    }
    const created = await (tx as any).attendanceParticipant.create({
      data: {
        attendanceId,
        guestName: data.guestName.trim(),
        guestEmail: data.guestEmail?.trim() || null,
        guestPhone: data.guestPhone?.trim() || null,
        guestGender: data.guestGender?.trim() || null,
        guestAgeBracket: data.guestAgeBracket?.trim() || null,
        guestResidentialArea: data.guestResidentialArea?.trim() || null,
        guestHowHeard: data.guestHowHeard?.trim() || null,
        guestNotes: data.guestNotes?.trim() || null,
        guestFirstTime: data.guestFirstTime ?? false,
        invitedBy: data.invitedBy?.trim() || null,
        invitedByUserId: data.invitedByUserId?.trim() || null,
        isNewConvert: data.isNewConvert ?? false,
        checkInMethod: 'manual_visitor',
      },
    });
    await (tx.attendance as any).update({
      where: { id: attendanceId },
      data: {
        ...attendanceIncrementData(data.guestGender, ageBucketFromBracket(data.guestAgeBracket), true),
        ...(data.isNewConvert ? { newConverts: { increment: 1 } } : {}),
      },
    });
    await markPresent(attendeeKey(created));
    return { data: created, alreadyCheckedIn: false };
  });

  res.status(result.alreadyCheckedIn ? 200 : 201).json({ success: true, ...result });
}

export async function updateAttendanceQrSettings(req: Request, res: Response): Promise<void> {
  const attendanceId = String(req.params.id);
  const parsed = qrSettingsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: parsed.error.errors[0].message });
    return;
  }

  const access = await assertAttendanceAccess(req, attendanceId);
  if (!access.ok) {
    res.status(access.status).json({ success: false, message: access.message });
    return;
  }

  const data: any = {};
  if (parsed.data.digitalCheckInEnabled !== undefined) data.digitalCheckInEnabled = parsed.data.digitalCheckInEnabled;
  if (parsed.data.qrStatus) data.qrStatus = parsed.data.qrStatus;
  const qrActiveFrom = validateOptionalDate(parsed.data.qrActiveFrom, 'QR active from');
  const qrActiveUntil = validateOptionalDate(parsed.data.qrActiveUntil, 'QR active until');
  if (!qrActiveFrom.ok) {
    res.status(400).json({ success: false, message: qrActiveFrom.message });
    return;
  }
  if (!qrActiveUntil.ok) {
    res.status(400).json({ success: false, message: qrActiveUntil.message });
    return;
  }
  const effectiveQrActiveFrom = parsed.data.qrActiveFrom !== undefined ? qrActiveFrom.date : access.record.qrActiveFrom;
  const effectiveQrActiveUntil = parsed.data.qrActiveUntil !== undefined ? qrActiveUntil.date : access.record.qrActiveUntil;
  if (effectiveQrActiveFrom && effectiveQrActiveUntil && effectiveQrActiveUntil <= effectiveQrActiveFrom) {
    res.status(400).json({ success: false, message: 'QR active until must be after QR active from' });
    return;
  }
  if (parsed.data.qrActiveFrom !== undefined) data.qrActiveFrom = qrActiveFrom.date;
  if (parsed.data.qrActiveUntil !== undefined) data.qrActiveUntil = qrActiveUntil.date;
  if (!access.record.qrToken) data.qrToken = generateQrToken();

  const updated = await (prisma.attendance as any).update({
    where: { id: attendanceId },
    data,
    include: { church: { select: { id: true, name: true } }, _count: { select: { participants: true } } },
  });

  res.json({ success: true, data: updated });
}

export async function activateAttendanceQr(req: Request, res: Response): Promise<void> {
  const attendanceId = String(req.params.id);
  const access = await assertAttendanceAccess(req, attendanceId);
  if (!access.ok) {
    res.status(access.status).json({ success: false, message: access.message });
    return;
  }

  const updated = await (prisma.attendance as any).update({
    where: { id: attendanceId },
    data: {
      digitalCheckInEnabled: true,
      qrStatus: 'active',
      qrToken: access.record.qrToken || generateQrToken(),
      qrActiveFrom: access.record.qrActiveFrom || new Date(),
    },
    include: { church: { select: { id: true, name: true } }, _count: { select: { participants: true } } },
  });

  res.json({ success: true, data: updated });
}

export async function closeAttendanceQr(req: Request, res: Response): Promise<void> {
  const attendanceId = String(req.params.id);
  const access = await assertAttendanceAccess(req, attendanceId);
  if (!access.ok) {
    res.status(access.status).json({ success: false, message: access.message });
    return;
  }

  const updated = await (prisma.attendance as any).update({
    where: { id: attendanceId },
    data: { qrStatus: 'closed', digitalCheckInEnabled: false },
    include: { church: { select: { id: true, name: true } }, _count: { select: { participants: true } } },
  });

  res.json({ success: true, data: updated });
}

export async function regenerateAttendanceQr(req: Request, res: Response): Promise<void> {
  const attendanceId = String(req.params.id);
  const access = await assertAttendanceAccess(req, attendanceId);
  if (!access.ok) {
    res.status(access.status).json({ success: false, message: access.message });
    return;
  }

  const updated = await (prisma.attendance as any).update({
    where: { id: attendanceId },
    data: { qrToken: generateQrToken(), qrRegeneratedAt: new Date() },
    include: { church: { select: { id: true, name: true } }, _count: { select: { participants: true } } },
  });

  res.json({ success: true, data: updated });
}

export async function getQrCheckInSession(req: Request, res: Response): Promise<void> {
  const token = String(req.params.token);
  const attendance = await (prisma.attendance as any).findUnique({
    where: { qrToken: token },
    include: {
      church: {
        select: {
          id: true,
          name: true,
          ministryAdmin: {
            select: {
              subdomain: true,
              churchProfile: { select: { logoUrl: true, primaryColor: true, tagline: true } },
            },
          },
        },
      },
      _count: { select: { participants: true } },
    },
  });

  if (!attendance) {
    res.status(404).json({ success: false, message: 'Check-in link not found' });
    return;
  }

  const event = attendance.eventId
    ? await prisma.event.findUnique({ where: { id: attendance.eventId }, select: { id: true, title: true, date: true, time: true, location: true } })
    : null;

  res.json({
    success: true,
    data: {
      id: attendance.id,
      date: attendance.date,
      serviceType: attendance.serviceType,
      church: attendance.church,
      event,
      qrStatus: attendance.qrStatus,
      qrActiveFrom: attendance.qrActiveFrom,
      qrActiveUntil: attendance.qrActiveUntil,
      isOpen: isQrOpen(attendance),
      participantCount: attendance._count?.participants ?? 0,
    },
  });
}

export async function checkInMemberByQr(req: Request, res: Response): Promise<void> {
  const token = String(req.params.token);
  const userId = req.user?.userId;
  if (!userId) {
    res.status(401).json({ success: false, message: 'Sign in to check in as a member' });
    return;
  }

  const attendance = await (prisma.attendance as any).findUnique({ where: { qrToken: token } });
  if (!attendance) {
    res.status(404).json({ success: false, message: 'Check-in link not found' });
    return;
  }
  if (!isQrOpen(attendance)) {
    res.status(400).json({ success: false, message: 'This check-in QR code is not active' });
    return;
  }

  const user = await prisma.user.findUnique({ where: { id: userId }, select: { churchId: true, firstName: true, lastName: true, email: true, phone: true, memberType: true, gender: true, dateOfBirth: true } });
  if (!user || !(await attendanceAcceptsChurch(attendance, user.churchId))) {
    res.status(403).json({ success: false, message: 'This check-in is only for members of churches linked to this attendance' });
    return;
  }

  const participantDelegate = (prisma as any).attendanceParticipant;
  const existing = await participantDelegate.findUnique({
    where: { attendanceId_userId: { attendanceId: attendance.id, userId } },
    include: { user: { select: { firstName: true, lastName: true, email: true, phone: true, memberType: true, gender: true, dateOfBirth: true } } },
  });
  if (existing) {
    if (attendance.eventId) await recordCurrentEventDay(attendance.eventId, attendeeKey(existing));
    res.json({ success: true, data: existing, alreadyCheckedIn: true });
    return;
  }

  const participant = await prisma.$transaction(async (tx) => {
    const created = await (tx as any).attendanceParticipant.create({
      data: {
        attendanceId: attendance.id,
        sourceChurchId: user.churchId,
        userId,
        checkInMethod: 'qr_member',
      },
      include: { user: { select: { firstName: true, lastName: true, email: true, phone: true, memberType: true, gender: true, dateOfBirth: true } } },
    });
    await (tx.attendance as any).update({
      where: { id: attendance.id },
      data: attendanceIncrementData(user.gender, ageBucketForMember(user)),
    });
    return created;
  });

  if (attendance.eventId) await recordCurrentEventDay(attendance.eventId, attendeeKey(participant));
  res.status(201).json({ success: true, data: participant });
}

export async function checkInGuestByQr(req: Request, res: Response): Promise<void> {
  const token = String(req.params.token);
  const parsed = guestCheckInSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: parsed.error.errors[0].message });
    return;
  }

  const attendance = await (prisma.attendance as any).findUnique({ where: { qrToken: token } });
  if (!attendance) {
    res.status(404).json({ success: false, message: 'Check-in link not found' });
    return;
  }
  if (!isQrOpen(attendance)) {
    res.status(400).json({ success: false, message: 'This check-in QR code is not active' });
    return;
  }

  const data = parsed.data;
  const participantDelegate = (prisma as any).attendanceParticipant;
  const duplicateWhere: any[] = [];
  if (data.guestPhone?.trim()) duplicateWhere.push({ guestPhone: data.guestPhone.trim() });
  if (data.guestEmail?.trim()) duplicateWhere.push({ guestEmail: data.guestEmail.trim() });
  const existing = duplicateWhere.length
    ? await participantDelegate.findFirst({ where: { attendanceId: attendance.id, OR: duplicateWhere } })
    : null;

  if (existing) {
    if (attendance.eventId) await recordCurrentEventDay(attendance.eventId, attendeeKey(existing));
    res.json({ success: true, data: existing, alreadyCheckedIn: true });
    return;
  }

  const matchedMember = await findLinkedMemberByContact(attendance, data.guestEmail, data.guestPhone);
  if (matchedMember) {
    const existingMember = await participantDelegate.findUnique({
      where: { attendanceId_userId: { attendanceId: attendance.id, userId: matchedMember.id } },
    });
    if (existingMember) {
      if (attendance.eventId) await recordCurrentEventDay(attendance.eventId, attendeeKey(existingMember));
      res.json({ success: true, data: existingMember, alreadyCheckedIn: true, matchedMember: true });
      return;
    }

    const participant = await prisma.$transaction((tx) =>
      createMatchedMemberParticipant(tx, attendance.id, matchedMember, 'qr_guest_matched_member')
    );
    if (attendance.eventId) await recordCurrentEventDay(attendance.eventId, attendeeKey(participant));
    res.status(201).json({ success: true, data: participant, matchedMember: true });
    return;
  }

  const participant = await prisma.$transaction(async (tx) => {
    const created = await (tx as any).attendanceParticipant.create({
      data: {
        attendanceId: attendance.id,
        guestName: data.guestName.trim(),
        guestEmail: data.guestEmail?.trim() || null,
        guestPhone: data.guestPhone?.trim() || null,
        guestGender: data.guestGender?.trim() || null,
        guestAgeBracket: data.guestAgeBracket?.trim() || null,
        guestResidentialArea: data.guestResidentialArea?.trim() || null,
        guestHowHeard: data.guestHowHeard?.trim() || null,
        guestNotes: data.guestNotes?.trim() || null,
        guestFirstTime: data.guestFirstTime ?? false,
        invitedBy: data.invitedBy?.trim() || null,
        invitedByUserId: data.invitedByUserId?.trim() || null,
        isNewConvert: data.isNewConvert ?? false,
        checkInMethod: 'qr_guest',
      },
    });
    await (tx.attendance as any).update({
      where: { id: attendance.id },
      data: {
        ...attendanceIncrementData(data.guestGender, ageBucketFromBracket(data.guestAgeBracket), true),
        ...(data.isNewConvert ? { newConverts: { increment: 1 } } : {}),
      },
    });
    return created;
  });

  if (attendance.eventId) await recordCurrentEventDay(attendance.eventId, attendeeKey(participant));
  res.status(201).json({ success: true, data: participant });
}

type SharedScannerContext = {
  attendance: NonNullable<Awaited<ReturnType<typeof prisma.attendance.findUnique>>>;
  consume: (db: Prisma.TransactionClient) => Promise<void>;
};

export async function scanMemberAttendanceQr(req: Request, res: Response, shared?: SharedScannerContext): Promise<void> {
  const attendanceId = shared?.attendance.id ?? String(req.params.id);
  const rawToken = typeof req.body?.token === 'string' ? req.body.token : '';
  const token = extractQrToken(rawToken);
  if (!token) {
    res.status(400).json({ success: false, message: 'Member QR token is required' });
    return;
  }

  const access = shared ? { ok: true as const, record: shared.attendance } : await assertAttendanceAccess(req, attendanceId);
  if (!access.ok) {
    res.status(access.status).json({ success: false, message: access.message });
    return;
  }

  const attendance = access.record;
  if (!isQrOpen(attendance)) {
    res.status(400).json({ success: false, message: 'This attendance QR session is not active' });
    return;
  }

  const member = await prisma.user.findUnique({
    where: { attendanceQrToken: token } as any,
    select: {
      id: true,
      churchId: true,
      firstName: true,
      lastName: true,
      email: true,
      phone: true,
      memberType: true,
      gender: true,
      dateOfBirth: true,
      status: true,
      loginEnabled: true,
    },
  });

  if (!member || member.status !== 'active' || member.loginEnabled === false) {
    res.status(404).json({ success: false, message: 'Member QR not found or inactive' });
    return;
  }
  if (!(await attendanceAcceptsChurch(attendance, member.churchId))) {
    res.status(403).json({ success: false, message: 'This member belongs to a church not linked to this attendance' });
    return;
  }

  const participantDelegate = (prisma as any).attendanceParticipant;
  const existing = await participantDelegate.findUnique({
    where: { attendanceId_userId: { attendanceId, userId: member.id } },
    include: { user: { select: { firstName: true, lastName: true, email: true, phone: true, memberType: true, gender: true, dateOfBirth: true } } },
  });

  if (req.body?.preview === true) {
    const eventDay = await previewQrAttendanceDay(attendance.eventId, `user:${member.id}`);
    res.json({ success: true, data: existing ?? { attendanceId, user: member }, alreadyCheckedIn: Boolean(existing), eventDay });
    return;
  }

  if (existing) {
    const eventDay = await withQrAttendance(attendance.eventId, async (tx, recordDay) => {
      const result = await recordDay(attendeeKey(existing));
      if (result?.status === 'recorded') await shared?.consume(tx);
      return result;
    });
    res.json({ success: true, data: existing, alreadyCheckedIn: true, eventDay });
    return;
  }

  const result = await withQrAttendance(attendance.eventId, async (tx, recordDay) => {
    await shared?.consume(tx);
    const created = await (tx as any).attendanceParticipant.create({
      data: {
        attendanceId,
        sourceChurchId: member.churchId,
        userId: member.id,
        checkInMethod: 'admin_scan',
      },
      include: { user: { select: { firstName: true, lastName: true, email: true, phone: true, memberType: true, gender: true, dateOfBirth: true } } },
    });
    await (tx.attendance as any).update({
      where: { id: attendanceId },
      data: attendanceIncrementData(member.gender, ageBucketForMember(member)),
    });
    return { data: created, eventDay: await recordDay(attendeeKey(created)) };
  });

  res.status(201).json({ success: true, ...result });
}

export async function scanEventTicketAttendance(req: Request, res: Response, shared?: SharedScannerContext): Promise<void> {
  const attendanceId = shared?.attendance.id ?? String(req.params.id);
  const parsed = ticketScanSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: parsed.error.errors[0].message });
    return;
  }

  const access = shared ? { ok: true as const, record: shared.attendance } : await assertAttendanceAccess(req, attendanceId);
  if (!access.ok) {
    res.status(access.status).json({ success: false, message: access.message });
    return;
  }

  const attendance = access.record;
  const manual = !shared && parsed.data.manual === true;
  if (!attendance.eventId) {
    res.status(400).json({ success: false, message: 'Ticket scanning is only available for event attendance' });
    return;
  }
  if (!manual && !isQrOpen(attendance)) {
    res.status(400).json({ success: false, message: 'This attendance QR session is not active' });
    return;
  }

  const ticketNumber = extractTicketNumber(parsed.data.ticket);
  const ticket = await (prisma.eventTicket as any).findUnique({
    where: { ticketNumber },
    include: {
      user: {
        select: {
          id: true,
          churchId: true,
          firstName: true,
          lastName: true,
          email: true,
          phone: true,
          memberType: true,
          gender: true,
          dateOfBirth: true,
          status: true,
          church: { select: { id: true, name: true } },
        },
      },
      church: { select: { id: true, name: true } },
    },
  });

  if (!ticket) {
    res.status(404).json({ success: false, message: 'Ticket not found' });
    return;
  }
  if (ticket.eventId !== attendance.eventId) {
    res.status(400).json({ success: false, message: 'This ticket belongs to a different event' });
    return;
  }
  if (ticket.status === 'cancelled') {
    res.status(400).json({ success: false, message: 'This ticket has been cancelled' });
    return;
  }
  if (ticket.status !== 'confirmed' && ticket.status !== 'used') {
    res.status(400).json({ success: false, message: 'This ticket is awaiting confirmation.' });
    return;
  }
  if (ticket.churchId && !(await attendanceAcceptsChurch(attendance, ticket.churchId))) {
    res.status(403).json({ success: false, message: 'This ticket belongs to a church not linked to this attendance' });
    return;
  }

  const participantDelegate = (prisma as any).attendanceParticipant;
  const existingByTicket = await participantDelegate.findUnique({
    where: { eventTicketId: ticket.id },
    include: {
      user: { select: { firstName: true, lastName: true, email: true, phone: true, memberType: true, gender: true, dateOfBirth: true } },
      sourceChurch: { select: { id: true, name: true } },
      eventTicket: { select: attendanceTicketSelect },
    },
  });
  if (existingByTicket) {
    if (existingByTicket.attendanceId !== attendanceId) {
      res.status(409).json({
        success: false,
        message: 'This ticket was already checked in on another attendance record',
      });
      return;
    }
    if (parsed.data.preview) {
      const eventDay = await previewQrAttendanceDay(ticket.eventId, attendeeKey(existingByTicket), manual);
      res.json({ success: true, data: existingByTicket, alreadyCheckedIn: true, eventDay });
      return;
    }
    const eventDay = await withQrAttendance(ticket.eventId, async (tx, recordDay) => {
      const result = await recordDay(attendeeKey(existingByTicket));
      if (result?.status === 'recorded') await shared?.consume(tx);
      return result;
    }, manual);
    res.json({ success: true, data: existingByTicket, alreadyCheckedIn: true, eventDay });
    return;
  }

  const matchedMember = ticket.userId
    ? ticket.user
    : await findLinkedMemberByContact(attendance, ticket.guestEmail, ticket.guestPhone);

  if (parsed.data.preview) {
    if (matchedMember?.id && !(await attendanceAcceptsChurch(attendance, matchedMember.churchId))) {
      res.status(403).json({ success: false, message: 'Matched member belongs to a church not linked to this attendance' });
      return;
    }
    const eventDay = await previewQrAttendanceDay(ticket.eventId, attendeeKey({ id: ticket.id, userId: matchedMember?.id, eventTicketId: ticket.id }), manual);
    res.json({ success: true, data: {
      attendanceId, user: matchedMember, guestName: ticket.guestName, guestEmail: ticket.guestEmail,
      guestPhone: ticket.guestPhone, guestGender: ticket.guestGender,
      eventTicket: { id: ticket.id, ticketNumber: ticket.ticketNumber, categoryName: ticket.categoryName,
        attendeeAffiliation: ticket.attendeeAffiliation, attendeeChurchName: ticket.attendeeChurchName, church: ticket.church },
    }, alreadyCheckedIn: ticket.attended, eventDay });
    return;
  }

  if (matchedMember?.id) {
    if (!(await attendanceAcceptsChurch(attendance, matchedMember.churchId))) {
      res.status(403).json({ success: false, message: 'Matched member belongs to a church not linked to this attendance' });
      return;
    }

    const existingMember = await participantDelegate.findUnique({
      where: { attendanceId_userId: { attendanceId, userId: matchedMember.id } },
      include: {
        user: { select: { firstName: true, lastName: true, email: true, phone: true, memberType: true, gender: true, dateOfBirth: true } },
        sourceChurch: { select: { id: true, name: true } },
        eventTicket: { select: attendanceTicketSelect },
      },
    });
    if (existingMember) {
      const result = await withQrAttendance(ticket.eventId, async (tx, recordDay) => {
        await shared?.consume(tx);
        const checkedIn = await tx.eventTicket.update({
          where: { id: ticket.id },
          data: { attended: true, attendedAt: ticket.attendedAt || new Date() },
          select: attendanceTicketSelect,
        });
        await tx.attendanceParticipant.updateMany({
          where: { id: existingMember.id, eventTicketId: null },
          data: { eventTicketId: ticket.id },
        });
        return { data: { ...existingMember, eventTicket: checkedIn }, eventDay: await recordDay(attendeeKey(existingMember)) };
      }, manual);
      res.json({
        success: true,
        ...result,
        alreadyCheckedIn: true,
      });
      return;
    }

    const result = await withQrAttendance(ticket.eventId, async (tx, recordDay) => {
      await shared?.consume(tx);
      const checkIn = await tx.eventTicket.updateMany({
        where: { id: ticket.id, attended: false },
        data: { attended: true, attendedAt: new Date() },
      });
      const created = await (tx as any).attendanceParticipant.create({
        data: {
          attendanceId,
          eventTicketId: ticket.id,
          sourceChurchId: matchedMember.churchId,
          userId: matchedMember.id,
          checkInMethod: ticket.userId ? 'ticket_scan' : 'ticket_scan_matched_member',
        },
        include: {
          user: { select: { firstName: true, lastName: true, email: true, phone: true, memberType: true, gender: true, dateOfBirth: true } },
          sourceChurch: { select: { id: true, name: true } },
          eventTicket: { select: attendanceTicketSelect },
        },
      });
      await (tx.attendance as any).update({
        where: { id: attendanceId },
        data: attendanceIncrementData(checkIn.count || !ticket.guestGender ? matchedMember.gender : null, ageBucketForMember(matchedMember), false, checkIn.count > 0),
      });
      return { data: created, eventDay: await recordDay(attendeeKey(created)) };
    }, manual);

    res.status(201).json({ success: true, ...result });
    return;
  }

  const result = await withQrAttendance(ticket.eventId, async (tx, recordDay) => {
    await shared?.consume(tx);
    const checkIn = await tx.eventTicket.updateMany({
      where: { id: ticket.id, attended: false },
      data: { attended: true, attendedAt: new Date() },
    });
    const created = await (tx as any).attendanceParticipant.create({
      data: {
        attendanceId,
        eventTicketId: ticket.id,
        sourceChurchId: ticket.churchId || attendance.churchId,
        guestName: ticket.guestName,
        guestEmail: ticket.guestEmail,
        guestPhone: ticket.guestPhone,
        guestGender: ticket.guestGender ?? null,
        checkInMethod: 'ticket_scan_guest',
      },
      include: {
        sourceChurch: { select: { id: true, name: true } },
      eventTicket: { select: attendanceTicketSelect },
      },
    });
    await (tx.attendance as any).update({
      where: { id: attendanceId },
      data: attendanceIncrementData(checkIn.count ? ticket.guestGender : null, null, true, checkIn.count > 0),
    });
    return { data: created, eventDay: await recordDay(attendeeKey(created)) };
  }, manual);

  res.status(201).json({ success: true, ...result });
}

export async function scanVisitorAttendance(req: Request, res: Response): Promise<void> {
  const attendanceId = String(req.params.id);
  const parsed = guestCheckInSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: parsed.error.errors[0].message });
    return;
  }

  const access = await assertAttendanceAccess(req, attendanceId);
  if (!access.ok) {
    res.status(access.status).json({ success: false, message: access.message });
    return;
  }

  if (!isQrOpen(access.record)) {
    res.status(400).json({ success: false, message: 'This attendance session is not active' });
    return;
  }

  const data = parsed.data;
  const participantDelegate = (prisma as any).attendanceParticipant;
  const duplicateWhere: any[] = [];
  if (data.guestPhone?.trim()) duplicateWhere.push({ guestPhone: data.guestPhone.trim() });
  if (data.guestEmail?.trim()) duplicateWhere.push({ guestEmail: data.guestEmail.trim() });
  const existing = duplicateWhere.length
    ? await participantDelegate.findFirst({ where: { attendanceId, OR: duplicateWhere } })
    : null;

  if (existing) {
    if (access.record.eventId) await recordCurrentEventDay(access.record.eventId, attendeeKey(existing));
    res.json({ success: true, data: existing, alreadyCheckedIn: true });
    return;
  }

  const matchedMember = await findLinkedMemberByContact(access.record, data.guestEmail, data.guestPhone);
  if (matchedMember) {
    const existingMember = await participantDelegate.findUnique({
      where: { attendanceId_userId: { attendanceId, userId: matchedMember.id } },
    });
    if (existingMember) {
      res.json({ success: true, data: existingMember, alreadyCheckedIn: true, matchedMember: true });
      return;
    }

    const participant = await prisma.$transaction((tx) =>
      createMatchedMemberParticipant(tx, attendanceId, matchedMember, 'admin_visitor_matched_member')
    );
    res.status(201).json({ success: true, data: participant, matchedMember: true });
    return;
  }

  const participant = await prisma.$transaction(async (tx) => {
    const created = await (tx as any).attendanceParticipant.create({
      data: {
        attendanceId,
        guestName: data.guestName.trim(),
        guestEmail: data.guestEmail?.trim() || null,
        guestPhone: data.guestPhone?.trim() || null,
        guestGender: data.guestGender?.trim() || null,
        guestAgeBracket: data.guestAgeBracket?.trim() || null,
        guestResidentialArea: data.guestResidentialArea?.trim() || null,
        guestHowHeard: data.guestHowHeard?.trim() || null,
        guestNotes: data.guestNotes?.trim() || null,
        guestFirstTime: data.guestFirstTime ?? false,
        invitedBy: data.invitedBy?.trim() || null,
        invitedByUserId: data.invitedByUserId?.trim() || null,
        isNewConvert: data.isNewConvert ?? false,
        checkInMethod: 'admin_visitor',
      },
    });
    await (tx.attendance as any).update({
      where: { id: attendanceId },
      data: {
        ...attendanceIncrementData(data.guestGender, ageBucketFromBracket(data.guestAgeBracket), true),
        ...(data.isNewConvert ? { newConverts: { increment: 1 } } : {}),
      },
    });
    return created;
  });

  if (access.record.eventId) await recordCurrentEventDay(access.record.eventId, attendeeKey(participant));
  res.status(201).json({ success: true, data: participant });
}

export async function getServiceVisitorsReport(req: Request, res: Response): Promise<void> {
  const userId = req.user?.userId;
  const churchId = req.user?.churchId;
  const roleName = req.user?.role ?? 'member';
  const { churchId: filterChurchId, serviceType, startDate, endDate } = req.query;
  const groupByVisitor = req.query.groupByVisitor === 'true';

  if (!userId) { res.status(401).json({ success: false, message: 'Not authenticated' }); return; }

  const accessibleChurchIds = await getAccessibleChurchIds(
    roleName, churchId, req.user?.districts, req.user?.traditionalAuthorities, req.user?.regions, userId,
  );

  if (accessibleChurchIds.length === 0) { res.json({ success: true, data: [] }); return; }

  let scopedChurchIds = accessibleChurchIds;
  if (filterChurchId && typeof filterChurchId === 'string') {
    if (!accessibleChurchIds.includes(filterChurchId)) { res.json({ success: true, data: [] }); return; }
    scopedChurchIds = [filterChurchId];
  }

  const attendanceWhere: any = { churchId: { in: scopedChurchIds } };
  if (serviceType && typeof serviceType === 'string') attendanceWhere.serviceType = serviceType;
  if (startDate || endDate) {
    const timezone = await resolveTimeZone({ req, churchId: typeof filterChurchId === 'string' ? filterChurchId : churchId });
    attendanceWhere.date = dateRangeInTimeZone(
      typeof startDate === 'string' ? startDate : undefined,
      typeof endDate === 'string' ? endDate : undefined,
      timezone,
    );
  }

  const page = Math.max(1, parseInt(req.query.page as string) || 1);
  const limit = Math.min(parseInt(req.query.limit as string) || 5000, 5000);
  const skip = (page - 1) * limit;
  const visitorWhere = {
    userId: null,
    attendance: attendanceWhere,
    OR: [
      { checkInMethod: { in: visitorParticipantMethods } },
      { checkInMethod: { contains: 'guest' } },
      { checkInMethod: { contains: 'visitor' } },
    ],
  };
  const visitorInclude = {
    attendance: { select: { id: true, churchId: true, date: true, serviceType: true, church: { select: { name: true } } } },
    invitedByUser: { select: { id: true, firstName: true, lastName: true, email: true, phone: true } },
  };

  if (groupByVisitor) {
    const historyAttendanceWhere = { churchId: { in: scopedChurchIds } };
    const [filteredVisitors, historyVisitors] = await Promise.all([
      (prisma as any).attendanceParticipant.findMany({
        where: visitorWhere,
        include: visitorInclude,
        orderBy: { createdAt: 'desc' },
        take: 50000,
      }),
      (prisma as any).attendanceParticipant.findMany({
        where: {
          userId: null,
          attendance: historyAttendanceWhere,
          OR: [
            { checkInMethod: { in: visitorParticipantMethods } },
            { checkInMethod: { contains: 'guest' } },
            { checkInMethod: { contains: 'visitor' } },
          ],
        },
        include: visitorInclude,
        orderBy: { createdAt: 'desc' },
        take: 50000,
      }),
    ]);

    const groupedVisitors = groupedServiceVisitorSummary(filteredVisitors, historyVisitors);
    const data = groupedVisitors.slice(skip, skip + limit);
    res.json({ success: true, data, pagination: { page, limit, total: groupedVisitors.length, totalPages: Math.ceil(groupedVisitors.length / limit) } });
    return;
  }

  const [visitors, total] = await Promise.all([
    (prisma as any).attendanceParticipant.findMany({
      where: visitorWhere,
      include: visitorInclude,
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
    }),
    (prisma as any).attendanceParticipant.count({
      where: visitorWhere,
    }),
  ]);

  res.json({ success: true, data: visitors.map(participantToVisitor), pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } });
}

export async function deleteAttendance(req: Request, res: Response): Promise<void> {
  const userId = req.user?.userId;
  const churchId = req.user?.churchId;
  const roleName = req.user?.role;
  const id = String(req.params.id);

  const record = await prisma.attendance.findUnique({ where: { id }, include: { church: true } });
  if (!record) {
    res.status(404).json({ success: false, message: 'Record not found' });
    return;
  }

  // Verify user has access to delete
  const accessibleChurchIds = await getAccessibleChurchIds(
    roleName!,
    churchId,
    req.user?.districts,
    req.user?.traditionalAuthorities,
    req.user?.regions,
    userId
  );

  if (!accessibleChurchIds.includes(record.churchId)) {
    res.status(403).json({ success: false, message: 'Access denied' });
    return;
  }

  await prisma.attendance.delete({ where: { id } });
  res.json({ success: true, message: 'Record deleted' });
}
