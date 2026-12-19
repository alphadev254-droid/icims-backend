import { Request, Response } from 'express';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import prisma from '../lib/prisma';
import { getAccessibleChurchIds } from '../lib/churchScope';
import { searchActiveMembers } from '../lib/memberSearch';
import { scanMemberAttendanceQr, scanEventTicketAttendance } from './attendanceController';
import { TicketSaleError } from '../lib/eventTicketCategories';
import { attendeeKey, withQrAttendance } from '../services/eventCertificateService';
import { hasFeature } from '../lib/packageChecker';
import type { Prisma } from '@prisma/client';

// ─── Protected: Generate a new shared access link ──────────────────────────

export async function generateLink(req: Request, res: Response): Promise<void> {
  const userId = req.user?.userId;
  const churchId = req.user?.churchId;
  const roleName = req.user?.role ?? 'member';

  if (!userId) {
    res.status(401).json({ success: false, message: 'Not authenticated' });
    return;
  }

  const { churchId: targetChurchId, serviceType, validFrom, expiresAt, usageLimit, accessCode } = req.body;

  // Validate required fields
  if (!targetChurchId) {
    res.status(400).json({ success: false, message: 'churchId is required' });
    return;
  }
  if (!expiresAt) {
    res.status(400).json({ success: false, message: 'expiresAt is required' });
    return;
  }

  // Validate access code if provided
  if (accessCode !== undefined && accessCode !== null && accessCode !== '') {
    const codeStr = String(accessCode);
    if (!/^\d{4}$/.test(codeStr)) {
      res.status(400).json({ success: false, message: 'Access code must be exactly 4 digits' });
      return;
    }
  }

  const expiresDate = new Date(expiresAt);
  if (isNaN(expiresDate.getTime())) {
    res.status(400).json({ success: false, message: 'Invalid expiresAt date' });
    return;
  }

  const validFromDate = validFrom ? new Date(validFrom) : new Date();
  if (isNaN(validFromDate.getTime())) {
    res.status(400).json({ success: false, message: 'Invalid validFrom date' });
    return;
  }

  if (validFromDate >= expiresDate) {
    res.status(400).json({ success: false, message: 'validFrom must be before expiresAt' });
    return;
  }

  // Verify user has access to this church
  const accessibleChurchIds = await getAccessibleChurchIds(
    roleName,
    churchId,
    req.user?.districts,
    req.user?.traditionalAuthorities,
    req.user?.regions,
    userId
  );

  if (!accessibleChurchIds.includes(targetChurchId)) {
    res.status(403).json({ success: false, message: 'Access denied to this church' });
    return;
  }

  // Hash the access code if provided
  const hashedCode = (accessCode && String(accessCode).trim())
    ? await bcrypt.hash(String(accessCode), 10)
    : null;

  // Generate a unique token (24 hex chars from 12 random bytes)
  const token = crypto.randomBytes(12).toString('hex');

  const link = await prisma.sharedAccessLink.create({
    data: {
      token,
      type: 'attendance',
      churchId: targetChurchId,
      serviceType: serviceType || 'Sunday Service',
      validFrom: validFromDate,
      expiresAt: expiresDate,
      usageLimit: usageLimit ?? null,
      accessCode: hashedCode,
      createdBy: userId,
    },
  });

  // Derive the frontend URL from the request's origin or use a default
  const origin = req.get('origin') || req.get('host') || 'http://localhost:5173';
  const protocol = origin.includes('localhost') ? 'http' : 'https';
  const baseUrl = origin.includes('localhost') ? `${protocol}://${origin}` : `${protocol}://${origin}`;
  const url = `${baseUrl}/attendance/enter/${token}`;

  res.status(201).json({
    success: true,
    data: {
      id: link.id,
      token: link.token,
      url,
      accessCode: accessCode || null,
      hasAccessCode: !!hashedCode,
      validFrom: link.validFrom,
      expiresAt: link.expiresAt,
    },
  });
}



export async function generateAttendanceEntryLink(req: Request, res: Response): Promise<void> {
  const userId = req.user?.userId;
  const churchId = req.user?.churchId;
  const roleName = req.user?.role ?? 'member';
  const attendanceId = String(req.params.attendanceId);

  if (!userId) {
    res.status(401).json({ success: false, message: 'Not authenticated' });
    return;
  }

  const { validFrom, expiresAt, usageLimit, accessCode } = req.body;
  if (!expiresAt) {
    res.status(400).json({ success: false, message: 'expiresAt is required' });
    return;
  }
  if (accessCode !== undefined && accessCode !== null && accessCode !== '') {
    const codeStr = String(accessCode);
    if (!/^\d{4}$/.test(codeStr)) {
      res.status(400).json({ success: false, message: 'Access code must be exactly 4 digits' });
      return;
    }
  }

  const expiresDate = new Date(expiresAt);
  const validFromDate = validFrom ? new Date(validFrom) : new Date();
  if (isNaN(expiresDate.getTime()) || isNaN(validFromDate.getTime()) || validFromDate >= expiresDate) {
    res.status(400).json({ success: false, message: 'Invalid link dates' });
    return;
  }

  const attendance = await prisma.attendance.findUnique({
    where: { id: attendanceId },
    include: { sharedAccessLink: true, church: { select: { id: true, name: true } } },
  });
  if (!attendance) {
    res.status(404).json({ success: false, message: 'Attendance not found' });
    return;
  }

  const accessibleChurchIds = await getAccessibleChurchIds(
    roleName,
    churchId,
    req.user?.districts,
    req.user?.traditionalAuthorities,
    req.user?.regions,
    userId
  );
  if (!accessibleChurchIds.includes(attendance.churchId)) {
    res.status(403).json({ success: false, message: 'Access denied' });
    return;
  }

  const hashedCode = (accessCode && String(accessCode).trim()) ? await bcrypt.hash(String(accessCode), 10) : null;

  const link = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM attendance WHERE id = ${attendanceId} FOR UPDATE`;
    const current = await tx.attendance.findUnique({ where: { id: attendanceId }, include: { sharedAccessLink: true } });
    if (!current) throw new TicketSaleError(404, 'Attendance record not found');
    const existing = current.sharedAccessLink?.type === 'attendance' ? current.sharedAccessLink : null;
    const saved = existing
      ? await tx.sharedAccessLink.update({
          where: { id: existing.id },
          data: {
            validFrom: validFromDate,
            expiresAt: expiresDate,
            usageLimit: usageLimit ?? null,
            ...(accessCode !== undefined ? { accessCode: hashedCode } : {}),
            isActive: true,
          },
        })
      : await tx.sharedAccessLink.create({
          data: {
            token: crypto.randomBytes(12).toString('hex'),
            type: 'attendance',
            churchId: attendance.churchId,
            serviceType: attendance.serviceType,
            validFrom: validFromDate,
            expiresAt: expiresDate,
            usageLimit: usageLimit ?? null,
            accessCode: hashedCode,
            createdBy: userId,
          },
        });

    if (!existing) {
      await tx.attendance.update({ where: { id: attendanceId }, data: { sharedAccessLinkId: saved.id } });
    }
    return saved;
  });

  const origin = req.get('origin') || req.get('host') || 'http://localhost:5173';
  const protocol = origin.includes('localhost') || origin.includes('127.0.0.1') ? 'http' : 'https';
  const baseUrl = origin.startsWith('http') ? origin : `${protocol}://${origin}`;

  res.status(attendance.sharedAccessLink ? 200 : 201).json({
    success: true,
    data: {
      id: link.id,
      token: link.token,
      url: `${baseUrl}/attendance/enter/${link.token}`,
      accessCode: accessCode || null,
      hasAccessCode: !!link.accessCode,
      validFrom: link.validFrom,
      expiresAt: link.expiresAt,
      attendanceId,
    },
  });
}

export async function generateAttendanceScannerLink(req: Request, res: Response): Promise<void> {
  const userId = req.user?.userId;
  const churchId = req.user?.churchId;
  const roleName = req.user?.role ?? 'member';
  const attendanceId = String(req.params.attendanceId);

  if (!userId) {
    res.status(401).json({ success: false, message: 'Not authenticated' });
    return;
  }

  const { validFrom, expiresAt, usageLimit, accessCode } = req.body;
  if (!expiresAt) {
    res.status(400).json({ success: false, message: 'expiresAt is required' });
    return;
  }
  if (accessCode !== undefined && accessCode !== null && accessCode !== '') {
    const codeStr = String(accessCode);
    if (!/^\d{4}$/.test(codeStr)) {
      res.status(400).json({ success: false, message: 'Access code must be exactly 4 digits' });
      return;
    }
  }

  const expiresDate = new Date(expiresAt);
  const validFromDate = validFrom ? new Date(validFrom) : new Date();
  if (isNaN(expiresDate.getTime()) || isNaN(validFromDate.getTime()) || validFromDate >= expiresDate) {
    res.status(400).json({ success: false, message: 'Invalid link dates' });
    return;
  }

  const attendance = await prisma.attendance.findUnique({
    where: { id: attendanceId },
    include: { scannerAccessLink: true, church: { select: { id: true, name: true } } },
  });
  if (!attendance) {
    res.status(404).json({ success: false, message: 'Attendance not found' });
    return;
  }

  const accessibleChurchIds = await getAccessibleChurchIds(
    roleName,
    churchId,
    req.user?.districts,
    req.user?.traditionalAuthorities,
    req.user?.regions,
    userId
  );
  if (!accessibleChurchIds.includes(attendance.churchId)) {
    res.status(403).json({ success: false, message: 'Access denied' });
    return;
  }

  const hashedCode = (accessCode && String(accessCode).trim()) ? await bcrypt.hash(String(accessCode), 10) : null;

  const link = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM attendance WHERE id = ${attendanceId} FOR UPDATE`;
    const current = await tx.attendance.findUnique({ where: { id: attendanceId }, include: { scannerAccessLink: true } });
    if (!current) throw new TicketSaleError(404, 'Attendance record not found');
    const existing = current.scannerAccessLink?.type === 'attendance_scanner' ? current.scannerAccessLink : null;
    const saved = existing
      ? await tx.sharedAccessLink.update({
          where: { id: existing.id },
          data: {
            validFrom: validFromDate,
            expiresAt: expiresDate,
            usageLimit: usageLimit ?? null,
            ...(accessCode !== undefined ? { accessCode: hashedCode } : {}),
            isActive: true,
          },
        })
      : await tx.sharedAccessLink.create({
          data: {
            token: crypto.randomBytes(12).toString('hex'),
            type: 'attendance_scanner',
            churchId: attendance.churchId,
            serviceType: attendance.serviceType,
            validFrom: validFromDate,
            expiresAt: expiresDate,
            usageLimit: usageLimit ?? null,
            accessCode: hashedCode,
            createdBy: userId,
          },
        });

    if (!existing) {
      await tx.attendance.update({ where: { id: attendanceId }, data: { scannerAccessLinkId: saved.id } });
    }
    return saved;
  });

  const origin = req.get('origin') || req.get('host') || 'http://localhost:5173';
  const protocol = origin.includes('localhost') || origin.includes('127.0.0.1') ? 'http' : 'https';
  const baseUrl = origin.startsWith('http') ? origin : `${protocol}://${origin}`;

  res.status(attendance.scannerAccessLink ? 200 : 201).json({
    success: true,
    data: {
      id: link.id,
      token: link.token,
      url: `${baseUrl}/attendance/scan/${link.token}`,
      accessCode: accessCode || null,
      hasAccessCode: !!link.accessCode,
      validFrom: link.validFrom,
      expiresAt: link.expiresAt,
      attendanceId,
    },
  });
}

// ─── Protected: List links created by the current user ─────────────────────

export async function getMyLinks(req: Request, res: Response): Promise<void> {
  const userId = req.user?.userId;
  if (!userId) {
    res.status(401).json({ success: false, message: 'Not authenticated' });
    return;
  }

  const links = await prisma.sharedAccessLink.findMany({
    where: { createdBy: userId },
    select: {
      id: true,
      token: true,
      type: true,
      serviceType: true,
      validFrom: true,
      expiresAt: true,
      isActive: true,
      useCount: true,
      usageLimit: true,
      lastUsedAt: true,
      createdAt: true,
      attendance: { select: { eventId: true } },
      scannerAttendance: { select: { eventId: true } },
      church: {
        select: {
          id: true,
          name: true,
          logoUrl: true,
          ministryAdmin: {
            select: {
              churchProfile: {
                select: {
                  logoUrl: true,
                  primaryColor: true,
                  tagline: true,
                },
              },
            },
          },
        },
      },
    },
    orderBy: { createdAt: 'desc' },
  });

  const origin = req.get('origin');
  const host = req.get('host');
  let baseUrl: string;
  if (origin) {
    baseUrl = origin;
  } else if (host) {
    const protocol = host.includes('localhost') || host.includes('127.0.0.1') ? 'http' : 'https';
    baseUrl = `${protocol}://${host}`;
  } else {
    baseUrl = 'http://localhost:5173';
  }

  const data = links.map(({ scannerAttendance, ...l }) => ({
    ...l,
    attendance: l.type === 'attendance_scanner' ? scannerAttendance : l.attendance,
    url: `${baseUrl}/attendance/${l.type === 'attendance_scanner' ? 'scan' : 'enter'}/${l.token}`,
  }));

  res.json({ success: true, data });
}

// ─── Protected: Revoke/deactivate a link ───────────────────────────────────

export async function revokeLink(req: Request, res: Response): Promise<void> {
  const userId = req.user?.userId;
  if (!userId) {
    res.status(401).json({ success: false, message: 'Not authenticated' });
    return;
  }

  const id = String(req.params.id);

  const link = await prisma.sharedAccessLink.findUnique({ where: { id } });
  if (!link) {
    res.status(404).json({ success: false, message: 'Link not found' });
    return;
  }

  if (link.createdBy !== userId) {
    res.status(403).json({ success: false, message: 'You can only revoke your own links' });
    return;
  }

  await prisma.sharedAccessLink.update({
    where: { id },
    data: { isActive: false },
  });

  res.json({ success: true, message: 'Link revoked' });
}

// ─── Public: Validate a token and return scope info ────────────────────────

export async function validateLink(req: Request, res: Response): Promise<void> {
  const token = String(req.params.token);

  if (!token) {
    res.status(400).json({ success: false, message: 'Token is required' });
    return;
  }

  const link = await prisma.sharedAccessLink.findUnique({
    where: { token },
    select: {
      id: true,
      type: true,
      serviceType: true,
      validFrom: true,
      expiresAt: true,
      isActive: true,
      useCount: true,
      usageLimit: true,
      accessCode: true,
      scannerAttendance: { select: { id: true }, take: 1 },
      church: { select: { id: true, name: true } },
    },
  });

  if (!link) {
    res.status(404).json({ success: false, message: 'Link not found', valid: false });
    return;
  }

  if (!link.isActive) {
    res.status(410).json({ success: false, message: 'Link has been revoked', valid: false });
    return;
  }

  if (link.type === 'attendance_scanner' && !link.scannerAttendance.length) {
    res.status(410).json({ success: false, valid: false, message: 'This scanner link is no longer linked to an attendance record. Ask the organizer for a current link.' });
    return;
  }

  const now = new Date();
  if (now < link.validFrom) {
    res.status(400).json({
      success: false,
      message: `Link is not yet active. It becomes valid at ${link.validFrom.toISOString()}`,
      valid: false,
    });
    return;
  }

  if (now > link.expiresAt) {
    res.status(410).json({ success: false, message: 'Link has expired', valid: false });
    return;
  }

  if (link.usageLimit !== null && link.useCount >= link.usageLimit) {
    res.status(410).json({ success: false, message: 'Link has reached its usage limit', valid: false });
    return;
  }

  const church = link.church as any;

  res.json({
    success: true,
    valid: true,
    data: {
      type: link.type,
      serviceType: link.serviceType,
      church: {
        id: church.id,
        name: church.name,
        logoUrl: church.logoUrl || church.ministryAdmin?.churchProfile?.logoUrl || null,
        primaryColor: church.ministryAdmin?.churchProfile?.primaryColor || '#d89b12',
        tagline: church.ministryAdmin?.churchProfile?.tagline || null,
      },
      hasAccessCode: !!link.accessCode,
    },
  });
}

// ─── Public: Submit attendance via a valid token ───────────────────────────

const attendanceSchema = z.object({
  date: z.string().min(1, 'Date required'),
  maleCount: z.number().int().min(0).default(0),
  femaleCount: z.number().int().min(0).default(0),
  children: z.number().int().min(0).default(0),
  youth: z.number().int().min(0).default(0),
  youngAdults: z.number().int().min(0).default(0),
  adults: z.number().int().min(0).default(0),
  seniors: z.number().int().min(0).default(0),
  newVisitors: z.number().int().min(0).default(0),
  notes: z.string().optional(),
  visitors: z.array(
    z.object({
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
    })
  ).optional(),
});

const visitorParticipantMethods = ['visitor_detail', 'legacy_visitor'];

function visitorToParticipantData(visitor: any, attendanceId: string, method = 'visitor_detail') {
  return {
    attendanceId,
    guestName: String(visitor.name || '').trim(),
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
    invitedByUserId: participant.invitedByUserId,
    invitedByUser: participant.invitedByUser,
    isNewConvert: participant.isNewConvert,
    createdAt: participant.createdAt,
  };
}

export async function submitAttendance(req: Request, res: Response): Promise<void> {
  const token = String(req.params.token);

  if (!token) {
    res.status(400).json({ success: false, message: 'Token is required' });
    return;
  }

  // Validate and increment the link atomically
  const link = await prisma.sharedAccessLink.findUnique({ where: { token } });

  if (!link) {
    res.status(404).json({ success: false, message: 'Link not found' });
    return;
  }

  if (link.type !== 'attendance') {
    res.status(400).json({ success: false, message: 'This link is for scanning attendees.' });
    return;
  }

  if (!link.isActive) {
    res.status(410).json({ success: false, message: 'Link has been revoked' });
    return;
  }

  const now = new Date();
  if (now < link.validFrom) {
    res.status(400).json({ success: false, message: 'Link is not yet active' });
    return;
  }

  if (now > link.expiresAt) {
    res.status(410).json({ success: false, message: 'Link has expired' });
    return;
  }

  if (link.usageLimit !== null && link.useCount >= link.usageLimit) {
    res.status(410).json({ success: false, message: 'Link has reached its usage limit' });
    return;
  }

  // Validate request body
  const parsed = attendanceSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: parsed.error.errors[0].message });
    return;
  }

  const { visitors, ...data } = parsed.data;
  const newVisitorsCount = visitors && visitors.length > 0 ? visitors.length : (data.newVisitors || 0);
  const newConvertsCount = visitors?.filter((visitor: any) => visitor.isNewConvert).length ?? 0;
  const attendanceDate = new Date(data.date);

  // Use a transaction to create attendance + increment useCount
  const result = await prisma.$transaction(async (tx) => {
    // Increment use count
    await tx.sharedAccessLink.update({
      where: { id: link.id },
      data: {
        useCount: { increment: 1 },
        lastUsedAt: now,
      },
    });

    // Create attendance record linked to this shared access link
    const totalAttendees = (data.maleCount || 0) + (data.femaleCount || 0);
    const attendance = await tx.attendance.create({
      data: {
        churchId: link.churchId,
        date: attendanceDate,
        serviceType: link.serviceType || 'Sunday Service',
        totalAttendees,
        maleCount: data.maleCount || 0,
        femaleCount: data.femaleCount || 0,
        children: data.children || 0,
        youth: data.youth || 0,
        youngAdults: data.youngAdults || 0,
        adults: data.adults || 0,
        seniors: data.seniors || 0,
        newVisitors: newVisitorsCount,
        newConverts: newConvertsCount,
        notes: data.notes || null,
        sharedAccessLinkId: link.id,
      },
    });

    // Create visitors if provided
    if (visitors?.length) {
      await (tx as any).attendanceParticipant.createMany({
        data: visitors.map((v: any) => visitorToParticipantData(v, attendance.id)),
      });
    }

    return attendance;
  });

  res.status(201).json({
    success: true,
    message: 'Attendance recorded successfully',
    data: result,
  });
}

// ─── Public: Get attendance records by link token ──────────────────────────

export async function getAttendanceByLink(req: Request, res: Response): Promise<void> {
  const token = String(req.params.token);

  if (!token) {
    res.status(400).json({ success: false, message: 'Token is required' });
    return;
  }

  const link = await prisma.sharedAccessLink.findUnique({ where: { token } });

  if (!link) {
    res.status(404).json({ success: false, message: 'Link not found' });
    return;
  }

  const records = await prisma.attendance.findMany({
    where: { sharedAccessLinkId: link.id },
    include: {
      _count: { select: { participants: true } },
    },
    orderBy: { date: 'desc' },
  });

  res.json({ success: true, data: records });
}

// ─── Helper: verify link is active and valid ──────────────────────────────

async function verifyLink(token: string): Promise<{ link: any; error?: { status: number; message: string } }> {
  if (!token) return { link: null, error: { status: 400, message: 'Token is required' } };

  const link = await prisma.sharedAccessLink.findUnique({ where: { token } });
  if (!link) return { link: null, error: { status: 404, message: 'Link not found' } };
  if (!link.isActive) return { link: null, error: { status: 410, message: 'Link has been revoked' } };

  const now = new Date();
  if (now < link.validFrom) return { link: null, error: { status: 400, message: 'Link is not yet active' } };
  if (now > link.expiresAt) return { link: null, error: { status: 410, message: 'Link has expired' } };
  if (link.usageLimit !== null && link.useCount >= link.usageLimit) {
    return { link: null, error: { status: 410, message: 'Link has reached its usage limit' } };
  }

  return { link };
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

function attendanceIncrementData(gender?: string | null, ageBucket?: string | null) {
  const data: any = { totalAttendees: { increment: 1 } };
  const normalizedGender = String(gender || '').toLowerCase();
  if (normalizedGender === 'male') data.maleCount = { increment: 1 };
  if (normalizedGender === 'female') data.femaleCount = { increment: 1 };
  if (ageBucket && ['children', 'youth', 'youngAdults', 'adults', 'seniors'].includes(ageBucket)) data[ageBucket] = { increment: 1 };
  return data;
}

function extractQrToken(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return '';
  const match = trimmed.match(/\/member-qr\/([^/?#]+)/i) || trimmed.match(/[?&]token=([^&#]+)/i);
  return decodeURIComponent(match?.[1] || trimmed);
}

function eventChurchIds(event: any): string[] {
  const ids = new Set<string>();
  if (event?.churchId) ids.add(event.churchId);
  for (const link of event?.linkedChurches || []) {
    if (link.churchId) ids.add(link.churchId);
  }
  return Array.from(ids);
}

async function getAttendanceLinkedChurchIds(attendance: any) {
  if (!attendance.eventId) return [attendance.churchId].filter(Boolean);
  const event = await (prisma.event as any).findUnique({
    where: { id: attendance.eventId },
    include: { linkedChurches: { select: { churchId: true } } },
  });
  return event ? eventChurchIds(event) : [attendance.churchId].filter(Boolean);
}

async function attendanceAcceptsChurch(attendance: any, churchId?: string | null) {
  if (!churchId) return false;
  const linkedChurchIds = await getAttendanceLinkedChurchIds(attendance);
  return linkedChurchIds.includes(churchId);
}

async function verifyCodeIfNeeded(link: any, code?: string) {
  if (!link.accessCode) return true;
  if (!code) return false;
  return bcrypt.compare(String(code), link.accessCode);
}


const scannerMemberIdsSchema = z.object({
  userIds: z.array(z.string().min(1)).min(1, 'Select at least one member'),
  accessCode: z.string().optional(),
});

async function getScannerAttendanceContext(token: string, accessCode?: string) {
  const { link, error } = await verifyLink(token);
  if (error) return { error };
  if (link.type !== 'attendance_scanner') return { error: { status: 400, message: 'This is not a scanner link' } };
  const codeOk = await verifyCodeIfNeeded(link, accessCode);
  if (!codeOk) return { error: { status: 401, message: 'Access code is required' } };
  const attendance = await prisma.attendance.findFirst({ where: { scannerAccessLinkId: link.id } });
  if (!attendance) return { error: { status: 404, message: 'Attendance record not found' } };
  return { link, attendance };
}
export async function getScannerAttendanceByLink(req: Request, res: Response): Promise<void> {
  const token = String(req.params.token);
  const context = await getScannerAttendanceContext(token, typeof req.query.accessCode === 'string' ? req.query.accessCode : undefined);
  if (context.error) { res.status(context.error.status).json({ success: false, message: context.error.message }); return; }
  const attendance = await prisma.attendance.findFirst({
    where: { id: context.attendance.id },
    select: { id: true, eventId: true, serviceType: true, church: { select: { id: true, name: true } }, _count: { select: { participants: true } } },
  });
  if (!attendance) {
    res.status(404).json({ success: false, message: 'Attendance record not found' });
    return;
  }
  const event = attendance.eventId
    ? await prisma.event.findUnique({ where: { id: attendance.eventId }, select: { id: true, title: true, requiresTicket: true } })
    : null;
  res.json({ success: true, data: { ...attendance, event } });
}

export async function searchMembersByScannerLink(req: Request, res: Response): Promise<void> {
  const token = String(req.params.token);
  const q = String(req.query.q || '').trim();
  const page = Math.max(1, parseInt(req.query.page as string) || 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit as string) || 20, 1), 50);
  const accessCode = typeof req.query.accessCode === 'string' ? req.query.accessCode : undefined;

  const context = await getScannerAttendanceContext(token, accessCode);
  if (context.error) { res.status(context.error.status).json({ success: false, message: context.error.message }); return; }
  const attendance = context.attendance;

  if (q.length < 3) {
    res.json({ success: true, data: [], pagination: { page, limit, total: 0, totalPages: 0 } });
    return;
  }

  const linkedChurchIds = await getAttendanceLinkedChurchIds(attendance);
  if (attendance.eventId) {
    const event = await prisma.event.findUnique({ where: { id: attendance.eventId }, select: { requiresTicket: true } });
    if (event?.requiresTicket) {
      const where: Prisma.EventTicketWhereInput = {
        eventId: attendance.eventId, churchId: { in: linkedChurchIds }, status: { in: ['confirmed', 'used'] },
        OR: [{ guestName: { contains: q } }, { guestEmail: { contains: q } }, { guestPhone: { contains: q } }, { ticketNumber: { contains: q } },
          { user: { OR: [{ firstName: { contains: q } }, { lastName: { contains: q } }, { email: { contains: q } }, { phone: { contains: q } }] } }],
      };
      const [tickets, total] = await Promise.all([prisma.eventTicket.findMany({ where, skip: (page - 1) * limit, take: limit,
        orderBy: { ticketNumber: 'asc' }, select: { id: true, ticketNumber: true, guestName: true, guestEmail: true, guestPhone: true, user: { select: { firstName: true, lastName: true, email: true, phone: true } } } }),
        prisma.eventTicket.count({ where })]);
      res.json({ success: true, data: tickets.map(ticket => ({ id: ticket.id, ticketNumber: ticket.ticketNumber, firstName: ticket.user?.firstName ?? ticket.guestName, lastName: ticket.user?.lastName ?? '', email: ticket.user?.email ?? ticket.guestEmail, phone: ticket.user?.phone ?? ticket.guestPhone })), pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } });
      return;
    }
  }
  const { members, total } = await searchActiveMembers({ churchIds: linkedChurchIds, query: q, page, limit });

  const participantDelegate = (prisma as any).attendanceParticipant;
  const existing = members.length
    ? await participantDelegate.findMany({
        where: { attendanceId: attendance.id, userId: { in: members.map(member => member.id) } },
        select: { userId: true },
      })
    : [];
  const checkedInIds = new Set(existing.map((participant: any) => participant.userId));

  res.json({
    success: true,
    data: members.map(member => ({ ...member, alreadyCheckedIn: checkedInIds.has(member.id) })),
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  });
}

export async function addMembersByScannerLink(req: Request, res: Response): Promise<void> {
  const token = String(req.params.token);
  const parsed = scannerMemberIdsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: parsed.error.errors[0].message });
    return;
  }

  const context = await getScannerAttendanceContext(token, parsed.data.accessCode);
  if (context.error) { res.status(context.error.status).json({ success: false, message: context.error.message }); return; }
  const { link, attendance } = context;
  if (attendance.eventId) {
    const event = await prisma.event.findUnique({ where: { id: attendance.eventId }, select: { requiresTicket: true } });
    if (event?.requiresTicket) throw new TicketSaleError(422, 'Select a registered ticket from the event roster.');
  }

  const userIds = Array.from(new Set(parsed.data.userIds));
  const linkedChurchIds = await getAttendanceLinkedChurchIds(attendance);
  const members = await prisma.user.findMany({
    where: { id: { in: userIds }, churchId: { in: linkedChurchIds }, status: 'active' },
    select: { id: true, churchId: true, firstName: true, lastName: true, email: true, phone: true, memberType: true, gender: true, dateOfBirth: true },
  });

  if (!members.length) {
    res.status(400).json({ success: false, message: 'No valid members found for this attendance' });
    return;
  }

  const participantDelegate = (prisma as any).attendanceParticipant;
  const existing = await participantDelegate.findMany({
    where: { attendanceId: attendance.id, userId: { in: members.map(member => member.id) } },
    select: { userId: true },
  });
  const existingIds = new Set(existing.map((participant: any) => participant.userId));
  const membersToAdd = members.filter(member => !existingIds.has(member.id));

  const created = await withQrAttendance(attendance.eventId, async (tx, recordDay) => {
    const rows = [];
    let incrementData: any = {};

    for (const member of membersToAdd) {
      rows.push(await (tx as any).attendanceParticipant.create({
        data: {
          attendanceId: attendance.id,
          sourceChurchId: member.churchId,
          userId: member.id,
          checkInMethod: 'shared_scanner_search',
        },
        include: { user: { select: { firstName: true, lastName: true, email: true, phone: true, memberType: true, gender: true, dateOfBirth: true } } },
      }));
      const memberIncrement = attendanceIncrementData(member.gender, ageBucketForMember(member));
      for (const key of Object.keys(memberIncrement)) {
        incrementData[key] = { increment: (incrementData[key]?.increment || 0) + memberIncrement[key].increment };
      }
    }

    if (rows.length) {
      await (tx.attendance as any).update({ where: { id: attendance.id }, data: incrementData });
    }
    let uses = attendance.eventId ? 0 : rows.length;
    if (attendance.eventId) {
      for (const member of members) {
        const result = await recordDay(attendeeKey({ id: member.id, userId: member.id }));
        if (result?.status === 'recorded') uses += 1;
      }
    }
    if (uses) {
      const changed = await tx.sharedAccessLink.updateMany({
        where: { id: link.id, isActive: true, validFrom: { lte: new Date() }, expiresAt: { gte: new Date() }, accessCode: link.accessCode,
          ...(link.usageLimit != null ? { usageLimit: link.usageLimit, useCount: { lte: link.usageLimit - uses } } : { usageLimit: null }) },
        data: { useCount: { increment: uses }, lastUsedAt: new Date() },
      });
      if (!changed.count) throw new TicketSaleError(410, 'Scanner link usage limit reached or link expired.');
    }

    return rows;
  });

  res.status(201).json({ success: true, data: created, created: created.length, skipped: userIds.length - created.length });
}
export async function scanMemberByScannerLink(req: Request, res: Response): Promise<void> {
  const parsed = z.object({ memberQr: z.string().trim().min(1).max(512), accessCode: z.string().optional(), mode: z.enum(['member', 'ticket']).default('member'), preview: z.boolean().default(false) }).safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ success: false, message: 'Invalid scanner request' }); return; }
  const context = await getScannerAttendanceContext(String(req.params.token), parsed.data.accessCode);
  if (context.error) { res.status(context.error.status).json({ success: false, message: context.error.message }); return; }
  const { attendance, link } = context;
  const consume = async (db: Prisma.TransactionClient) => {
    const changed = await db.sharedAccessLink.updateMany({
      where: { id: link.id, isActive: true, validFrom: { lte: new Date() }, expiresAt: { gte: new Date() },
        accessCode: link.accessCode, ...(link.usageLimit != null ? { useCount: { lt: link.usageLimit }, usageLimit: link.usageLimit } : { usageLimit: null }) },
      data: { useCount: { increment: 1 }, lastUsedAt: new Date() },
    });
    if (!changed.count) throw new TicketSaleError(410, 'Scanner link is no longer available.');
  };
  req.body = { ...req.body, token: parsed.data.memberQr, ticket: parsed.data.memberQr, preview: parsed.data.preview };
  if (parsed.data.mode === 'ticket') {
    const church = await prisma.church.findUnique({ where: { id: attendance.churchId }, select: { ministryAdminId: true } });
    if (!church?.ministryAdminId || !await hasFeature(church.ministryAdminId, 'event_ticket_scanning')) {
      throw new TicketSaleError(403, 'Ticket scanning is unavailable for this event.');
    }
    return scanEventTicketAttendance(req, res, { attendance, consume });
  }
  return scanMemberAttendanceQr(req, res, { attendance, consume });
}

export async function updateAttendanceByLink(req: Request, res: Response): Promise<void> {
  const token = String(req.params.token);
  const id = String(req.params.id);

  const { link, error } = await verifyLink(token);
  if (error) { res.status(error.status).json({ success: false, message: error.message }); return; }

  // Ensure the attendance record belongs to this link
  const record = await prisma.attendance.findUnique({ where: { id } });
  if (!record || record.sharedAccessLinkId !== link.id) {
    res.status(404).json({ success: false, message: 'Attendance record not found for this link' });
    return;
  }

  const parsed = attendanceSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: parsed.error.errors[0].message });
    return;
  }

  const { visitors, ...data } = parsed.data;
  const newVisitorsCount = visitors && visitors.length > 0 ? visitors.length : (data.newVisitors || 0);
  const newConvertsCount = visitors?.filter((visitor: any) => visitor.isNewConvert).length ?? 0;

  const updated = await prisma.$transaction(async (tx) => {
    const attendance = await tx.attendance.update({
      where: { id },
      data: {
        date: new Date(data.date),
        maleCount: data.maleCount || 0,
        femaleCount: data.femaleCount || 0,
        children: data.children || 0,
        youth: data.youth || 0,
        youngAdults: data.youngAdults || 0,
        adults: data.adults || 0,
        seniors: data.seniors || 0,
        newVisitors: newVisitorsCount,
        newConverts: newConvertsCount,
        notes: data.notes || null,
      },
    });
    if (visitors !== undefined) {
      await (tx as any).attendanceParticipant.deleteMany({
        where: { attendanceId: id, checkInMethod: { in: visitorParticipantMethods } },
      });
      if (visitors.length > 0) {
        await (tx as any).attendanceParticipant.createMany({
          data: visitors.map((v: any) => visitorToParticipantData(v, id)),
        });
      }
    }
    return attendance;
  });

  res.json({ success: true, data: updated });
}

// ─── Public: Get visitors for an attendance record via token ──────────────

export async function getVisitorsByLink(req: Request, res: Response): Promise<void> {
  const token = String(req.params.token);
  const id = String(req.params.id);

  const { link, error } = await verifyLink(token);
  if (error) { res.status(error.status).json({ success: false, message: error.message }); return; }

  const record = await prisma.attendance.findUnique({ where: { id } });
  if (!record || record.sharedAccessLinkId !== link.id) {
    res.status(404).json({ success: false, message: 'Attendance record not found for this link' });
    return;
  }

  const limit = Math.min(parseInt(req.query.limit as string) || 20, 100);
  const page = Math.max(1, parseInt(req.query.page as string) || 1);
  const skip = (page - 1) * limit;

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

// ─── Public: Add visitor to an attendance record via token ────────────────

export async function addVisitorByLink(req: Request, res: Response): Promise<void> {
  const token = String(req.params.token);
  const id = String(req.params.id);

  const { link, error } = await verifyLink(token);
  if (error) { res.status(error.status).json({ success: false, message: error.message }); return; }

  const record = await prisma.attendance.findUnique({ where: { id } });
  if (!record || record.sharedAccessLinkId !== link.id) {
    res.status(404).json({ success: false, message: 'Attendance record not found for this link' });
    return;
  }

  const visitorSchema = z.object({
    name: z.string().min(1, 'Name required'),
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

  const parsed = visitorSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: parsed.error.errors[0].message });
    return;
  }

  const participant = await (prisma as any).attendanceParticipant.create({
    data: visitorToParticipantData(parsed.data, id),
    include: { invitedByUser: { select: { id: true, firstName: true, lastName: true, email: true, phone: true } } },
  });

  await prisma.attendance.update({
    where: { id },
    data: {
      newVisitors: { increment: 1 },
      ...(parsed.data.isNewConvert ? { newConverts: { increment: 1 } } : {}),
    },
  });

  res.status(201).json({ success: true, data: participantToVisitor(participant) });
}

// ─── Public: Delete visitor from an attendance record via token ───────────

export async function deleteVisitorByLink(req: Request, res: Response): Promise<void> {
  const token = String(req.params.token);
  const id = String(req.params.id);
  const visitorId = String(req.params.visitorId);

  const { link, error } = await verifyLink(token);
  if (error) { res.status(error.status).json({ success: false, message: error.message }); return; }

  const record = await prisma.attendance.findUnique({ where: { id } });
  if (!record || record.sharedAccessLinkId !== link.id) {
    res.status(404).json({ success: false, message: 'Attendance record not found for this link' });
    return;
  }

  const visitor = await (prisma as any).attendanceParticipant.findFirst({
    where: { id: visitorId, attendanceId: id, checkInMethod: { in: visitorParticipantMethods } },
    select: { id: true, isNewConvert: true },
  });
  if (!visitor) {
    res.status(404).json({ success: false, message: 'Visitor not found' });
    return;
  }
  await (prisma as any).attendanceParticipant.delete({ where: { id: visitor.id } });
  await prisma.attendance.update({
    where: { id },
    data: {
      newVisitors: { decrement: 1 },
      ...(visitor.isNewConvert ? { newConverts: { decrement: 1 } } : {}),
    },
  });

  res.json({ success: true, message: 'Visitor removed' });
}

// ─── Public: Verify a 4-digit access code for a token ────────────────────

export async function verifyLinkCode(req: Request, res: Response): Promise<void> {
  const token = String(req.params.token);
  const { code } = req.body;

  if (!token) {
    res.status(400).json({ success: false, message: 'Token is required' });
    return;
  }

  const { link, error } = await verifyLink(token);
  if (error) {
    res.status(error.status).json({ success: false, valid: false, message: error.message });
    return;
  }

  if (!link.accessCode) {
    // No code set — automatically valid
    res.json({ success: true, valid: true });
    return;
  }

  if (!code) {
    res.status(400).json({ success: false, message: 'Access code is required' });
    return;
  }

  const valid = await bcrypt.compare(String(code), link.accessCode);
  if (!valid) {
    res.status(401).json({ success: false, valid: false, message: 'Invalid access code' });
    return;
  }

  res.json({ success: true, valid: true });
}

// ─── Protected: Permanently delete a link ────────────────────────────────

export async function deleteLink(req: Request, res: Response): Promise<void> {
  const userId = req.user?.userId;
  if (!userId) {
    res.status(401).json({ success: false, message: 'Not authenticated' });
    return;
  }

  const id = String(req.params.id);

  const link = await prisma.sharedAccessLink.findUnique({ where: { id } });
  if (!link) {
    res.status(404).json({ success: false, message: 'Link not found' });
    return;
  }

  if (link.createdBy !== userId) {
    res.status(403).json({ success: false, message: 'You can only delete your own links' });
    return;
  }

  await prisma.sharedAccessLink.delete({ where: { id } });

  res.json({ success: true, message: 'Link permanently deleted' });
}

// ─── Protected: Activate a deactivated link ────────────────────────────────

export async function activateLink(req: Request, res: Response): Promise<void> {
  const userId = req.user?.userId;
  if (!userId) {
    res.status(401).json({ success: false, message: 'Not authenticated' });
    return;
  }

  const id = String(req.params.id);

  const link = await prisma.sharedAccessLink.findUnique({ where: { id } });
  if (!link) {
    res.status(404).json({ success: false, message: 'Link not found' });
    return;
  }

  if (link.createdBy !== userId) {
    res.status(403).json({ success: false, message: 'You can only activate your own links' });
    return;
  }

  await prisma.sharedAccessLink.update({
    where: { id },
    data: { isActive: true },
  });

  res.json({ success: true, message: 'Link activated' });
}
