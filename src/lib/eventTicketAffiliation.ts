import { z } from 'zod';
import prisma from './prisma';
import { TicketSaleError } from './eventTicketCategories';

const churchName = z.string().trim().min(1).max(191).regex(/^[^\x00-\x1F\x7F]*$/);
export const ticketAffiliationSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('listed_member'), churchId: z.string().min(1).max(191) }).strict(),
  z.object({ type: z.literal('ministry_member'), churchId: z.string().min(1).max(191) }).strict(),
  z.object({ type: z.literal('guest'), churchName: churchName.nullable() }).strict(),
]);

type Input = z.infer<typeof ticketAffiliationSchema>;
export type TicketAffiliation = {
  attendeeAffiliation: Input['type'];
  attendeeChurchId: string | null;
  attendeeChurchName: string | null;
};

export async function listTicketAffiliations(ministryAdminId: string | null, listedIds: string[]) {
  const branches = ministryAdminId ? await prisma.church.findMany({
    where: { ministryAdminId, status: 'active' },
    select: { id: true, name: true },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  }) : [];
  const listedSet = new Set(listedIds);
  return {
    listed: branches.filter(branch => listedSet.has(branch.id)),
    other: branches.filter(branch => !listedSet.has(branch.id)),
  };
}

export async function snapshotTicketAffiliation(input: Input, ministryAdminId: string | null, listedIds: string[]): Promise<TicketAffiliation> {
  if (input.type === 'guest') {
    return { attendeeAffiliation: 'guest', attendeeChurchId: null, attendeeChurchName: input.churchName };
  }
  const isListed = listedIds.includes(input.churchId);
  if (!ministryAdminId || (input.type === 'listed_member') !== isListed) {
    throw new TicketSaleError(400, 'Select a church from the correct affiliation list.');
  }
  const branch = await prisma.church.findFirst({
    where: { id: input.churchId, ministryAdminId, status: 'active' }, select: { id: true, name: true },
  });
  if (!branch) throw new TicketSaleError(400, 'The selected church is not available in this ministry.');
  return { attendeeAffiliation: input.type, attendeeChurchId: branch.id, attendeeChurchName: branch.name };
}
