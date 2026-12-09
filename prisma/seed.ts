import { PrismaClient } from '@prisma/client';
import { hashPassword } from '../src/lib/password';

const prisma = new PrismaClient();

const PERMISSIONS = [
  { name: 'dashboard:read', resource: 'dashboard', action: 'read' },
  { name: 'members:read', resource: 'members', action: 'read' },
  { name: 'members:create', resource: 'members', action: 'create' },
  { name: 'members:update', resource: 'members', action: 'update' },
  { name: 'members:delete', resource: 'members', action: 'delete' },
  { name: 'events:read', resource: 'events', action: 'read' },
  { name: 'events:create', resource: 'events', action: 'create' },
  { name: 'events:update', resource: 'events', action: 'update' },
  { name: 'events:delete', resource: 'events', action: 'delete' },
  { name: 'programs:read', resource: 'programs', action: 'read' },
  { name: 'programs:manage', resource: 'programs', action: 'manage' },
  { name: 'programs:send', resource: 'programs', action: 'send' },
  { name: 'giving:read', resource: 'giving', action: 'read' },
  { name: 'giving:create', resource: 'giving', action: 'create' },
  { name: 'giving:update', resource: 'giving', action: 'update' },
  { name: 'giving:delete', resource: 'giving', action: 'delete' },
  { name: 'attendance:read', resource: 'attendance', action: 'read' },
  { name: 'attendance:create', resource: 'attendance', action: 'create' },
  { name: 'attendance:update', resource: 'attendance', action: 'update' },
  { name: 'event_certificates:manage', resource: 'event_certificates', action: 'manage' },
  { name: 'event_certificates:download_any', resource: 'event_certificates', action: 'download_any' },
  { name: 'attendance:delete', resource: 'attendance', action: 'delete' },
  { name: 'churches:read', resource: 'churches', action: 'read' },
  { name: 'churches:create', resource: 'churches', action: 'create' },
  { name: 'churches:update', resource: 'churches', action: 'update' },
  { name: 'churches:delete', resource: 'churches', action: 'delete' },
  { name: 'churches:invite', resource: 'churches', action: 'invite' },
  { name: 'communication:read', resource: 'communication', action: 'read' },
  { name: 'communication:create', resource: 'communication', action: 'create' },
  { name: 'communication:update', resource: 'communication', action: 'update' },
  { name: 'communication:delete', resource: 'communication', action: 'delete' },
  { name: 'resources:read', resource: 'resources', action: 'read' },
  { name: 'resources:create', resource: 'resources', action: 'create' },
  { name: 'resource_booking:read', resource: 'resource_booking', action: 'read' },
  { name: 'resource_booking:request', resource: 'resource_booking', action: 'request' },
  { name: 'resource_booking:approve', resource: 'resource_booking', action: 'approve' },
  { name: 'resource_booking:manage', resource: 'resource_booking', action: 'manage' },
  { name: 'reports:read', resource: 'reports', action: 'read' },
  { name: 'reports:create', resource: 'reports', action: 'create' },
  { name: 'reports:update', resource: 'reports', action: 'update' },
  { name: 'reports:delete', resource: 'reports', action: 'delete' },
  { name: 'performance:read', resource: 'performance', action: 'read' },
  { name: 'settings:read', resource: 'settings', action: 'read' },
  { name: 'settings:update', resource: 'settings', action: 'update' },
  { name: 'calendar:read', resource: 'calendar', action: 'read' },
  { name: 'calendar:export', resource: 'calendar', action: 'export' },
  { name: 'discipleship_courses:read', resource: 'discipleship_courses', action: 'read' },
  { name: 'discipleship_courses:manage', resource: 'discipleship_courses', action: 'manage' },
  { name: 'discipleship_attendance:manage', resource: 'discipleship_attendance', action: 'manage' },
  { name: 'discipleship_attendance:checkin', resource: 'discipleship_attendance', action: 'checkin' },
  { name: 'discipleship_mentors:manage', resource: 'discipleship_mentors', action: 'manage' },
  { name: 'discipleship_reports:read', resource: 'discipleship_reports', action: 'read' },
  { name: 'users:read', resource: 'users', action: 'read' },
  { name: 'users:create', resource: 'users', action: 'create' },
  { name: 'users:update', resource: 'users', action: 'update' },
  { name: 'users:delete', resource: 'users', action: 'delete' },
  { name: 'registration_requests:read', resource: 'registration_requests', action: 'read' },
  { name: 'registration_requests:approve', resource: 'registration_requests', action: 'approve' },
  { name: 'registration_requests:reject', resource: 'registration_requests', action: 'reject' },
  { name: 'roles:read', resource: 'roles', action: 'read' },
  { name: 'roles:assign', resource: 'roles', action: 'assign' },
  { name: 'roles:manage', resource: 'roles', action: 'manage' },
  { name: 'packages:read', resource: 'packages', action: 'read' },
  { name: 'packages:manage', resource: 'packages', action: 'manage' },
  { name: 'packages:view', resource: 'packages', action: 'view' },
  { name: 'packages:update', resource: 'packages', action: 'update' },
  { name: 'system_payments:view', resource: 'system_payments', action: 'view' },
  { name: 'payments:read', resource: 'payments', action: 'read' },
  { name: 'payments:create', resource: 'payments', action: 'create' },
  { name: 'payments:pay', resource: 'payments', action: 'pay' },
  { name: 'transactions:read', resource: 'transactions', action: 'read' },
  { name: 'transactions:create', resource: 'transactions', action: 'create' },
  { name: 'transactions:update', resource: 'transactions', action: 'update' },
  { name: 'transactions:delete', resource: 'transactions', action: 'delete' },
  { name: 'withdrawals:read', resource: 'withdrawals', action: 'read' },
  { name: 'withdrawals:create', resource: 'withdrawals', action: 'create' },
  { name: 'tickets:read', resource: 'tickets', action: 'read' },
  { name: 'tickets:create', resource: 'tickets', action: 'create' },
  { name: 'tickets:cancel', resource: 'tickets', action: 'cancel' },
  { name: 'subaccounts:create', resource: 'subaccounts', action: 'create' },
  { name: 'subaccounts:view', resource: 'subaccounts', action: 'view' },
  { name: 'subaccounts:update', resource: 'subaccounts', action: 'update' },
  { name: 'campaigns:read', resource: 'campaigns', action: 'read' },
  { name: 'campaigns:create', resource: 'campaigns', action: 'create' },
  { name: 'campaigns:update', resource: 'campaigns', action: 'update' },
  { name: 'campaigns:delete', resource: 'campaigns', action: 'delete' },
  { name: 'donations:read', resource: 'donations', action: 'read' },
  { name: 'donations:create', resource: 'donations', action: 'create' },
  { name: 'teams:read', resource: 'teams', action: 'read' },
  { name: 'teams:create', resource: 'teams', action: 'create' },
  { name: 'teams:update', resource: 'teams', action: 'update' },
  { name: 'teams:delete', resource: 'teams', action: 'delete' },
  { name: 'teams:assign', resource: 'teams', action: 'assign' },
  { name: 'reminders:read', resource: 'reminders', action: 'read' },
  { name: 'cells:read',   resource: 'cells', action: 'read' },
  { name: 'cells:create', resource: 'cells', action: 'create' },
  { name: 'cells:update', resource: 'cells', action: 'update' },
  { name: 'cells:delete', resource: 'cells', action: 'delete' },
  { name: 'pledges:read',   resource: 'pledges', action: 'read' },
  { name: 'pledges:create', resource: 'pledges', action: 'create' },
  { name: 'church_website:manage', resource: 'church_website', action: 'manage' },
  { name: 'system_notifications:read', resource: 'system_notifications', action: 'read' },
  { name: 'system_notifications:acknowledge', resource: 'system_notifications', action: 'acknowledge' },
  { name: 'discipleship_workflows:read', resource: 'discipleship_workflows', action: 'read' },
  { name: 'discipleship_workflows:manage', resource: 'discipleship_workflows', action: 'manage' },
  { name: 'discipleship_journeys:read', resource: 'discipleship_journeys', action: 'read' },
  { name: 'discipleship_journeys:create', resource: 'discipleship_journeys', action: 'create' },
  { name: 'discipleship_journeys:update', resource: 'discipleship_journeys', action: 'update' },
  { name: 'discipleship_journeys:advance', resource: 'discipleship_journeys', action: 'advance' },
  { name: 'discipleship_journeys:complete', resource: 'discipleship_journeys', action: 'complete' },
];

const ROLES = [
  { name: 'ministry_admin', displayName: 'Ministry Administrator' },
  { name: 'member', displayName: 'Member' },
  { name: 'discipleship_candidate', displayName: 'Discipleship Candidate' },
  { name: 'referrer', displayName: 'Referrer' },
];

const DISCIPLESHIP_CANDIDATE_PERMISSIONS = [
  'dashboard:read',
  'discipleship_workflows:read',
  'discipleship_journeys:read',
  'discipleship_courses:read',
  'discipleship_attendance:checkin',
  'settings:read',
  'system_notifications:read',
  'system_notifications:acknowledge',
];

const MEMBER_PERMISSIONS = [
  'dashboard:read',
  'events:read',
  'giving:read',
  'giving:create',
  'communication:read',
  'communication:create',
  'communication:update',
  'communication:delete',
  'resources:read',
  'transactions:read',
  'payments:pay',
  'tickets:read',
  'campaigns:read',
  'donations:create',
  'donations:read',
  'settings:read',
  'calendar:read',
  'teams:read',
  'reminders:read',
  'cells:read',
  'cells:update',  // members can submit attendance (cell leaders)
  'pledges:read',
  'pledges:create',
];


async function main() {
  console.log('🌱 Starting database seed...\n');

  // 1. Create Permissions
  console.log('📋 Creating permissions...');
  for (const perm of PERMISSIONS) {
    await prisma.permission.upsert({
      where: { name: perm.name },
      update: {},
      create: perm,
    });
  }
  console.log(`✅ Created ${PERMISSIONS.length} permissions\n`);

  // 2. Create Roles
  console.log('👥 Creating roles...');
  for (const role of ROLES) {
    await prisma.role.upsert({
      where: { name: role.name },
      update: {},
      create: role,
    });
  }
  console.log(`✅ Created ${ROLES.length} roles\n`);

  // 3. Create admin user if not exists
  console.log('👤 Creating admin user...');
  const ministryAdminRole = await prisma.role.findUnique({
    where: { name: 'ministry_admin' },
  });

  if (!ministryAdminRole) {
    throw new Error('Ministry admin role not found');
  }

  let adminUser = await prisma.user.findUnique({
    where: { email: 'admin@icims.org' },
  });

  if (!adminUser) {
    const hashedPassword = await hashPassword('Admin@1234');
    adminUser = await prisma.user.create({
      data: {
        email: 'admin@icims.org',
        password: hashedPassword,
        firstName: 'Admin',
        lastName: 'User',
        roleId: ministryAdminRole.id,
      },
    });
    console.log('✅ Created admin user: admin@icims.org\n');
  } else {
    console.log('✅ Admin user already exists: admin@icims.org\n');
  }

  // 4. Link ALL permissions to ministry_admin role (global)
  console.log('🔗 Linking all permissions to ministry_admin role (global)...');
  const allPermissions = await prisma.permission.findMany();
  
  let linked = 0;
  for (const permission of allPermissions) {
    await prisma.rolePermission.upsert({
      where: {
        ministryAdminId_roleId_permissionId: {
          ministryAdminId: 'GLOBAL',
          roleId: ministryAdminRole.id,
          permissionId: permission.id,
        },
      },
      update: {},
      create: {
        ministryAdminId: 'GLOBAL',
        roleId: ministryAdminRole.id,
        permissionId: permission.id,
      },
    });
    linked++;
  }

  console.log(`✅ Linked ${linked} permissions to ministry_admin\n`);

  // 5. Assign member permissions to member role (global)
  console.log('🔗 Assigning member permissions to member role (global)...');
  const memberRole = await prisma.role.findUnique({ where: { name: 'member' } });
  
  if (memberRole) {
    const memberPerms = await prisma.permission.findMany({
      where: { name: { in: MEMBER_PERMISSIONS } },
    });
    
    let memberLinked = 0;
    for (const permission of memberPerms) {
      await prisma.rolePermission.upsert({
        where: {
          ministryAdminId_roleId_permissionId: {
            ministryAdminId: 'GLOBAL',
            roleId: memberRole.id,
            permissionId: permission.id,
          },
        },
        update: {},
        create: {
          ministryAdminId: 'GLOBAL',
          roleId: memberRole.id,
          permissionId: permission.id,
        },
      });
      memberLinked++;
    }
    console.log(`✅ Linked ${memberLinked} permissions to member role\n`);
  }

  const candidateRole = await prisma.role.findUnique({ where: { name: 'discipleship_candidate' } });
  if (candidateRole) {
    const candidatePermissions = await prisma.permission.findMany({
      where: { name: { in: DISCIPLESHIP_CANDIDATE_PERMISSIONS } },
    });
    for (const permission of candidatePermissions) {
      await prisma.rolePermission.upsert({
        where: { ministryAdminId_roleId_permissionId: { ministryAdminId: 'GLOBAL', roleId: candidateRole.id, permissionId: permission.id } },
        update: {},
        create: { ministryAdminId: 'GLOBAL', roleId: candidateRole.id, permissionId: permission.id },
      });
    }
  }


  console.log('🎉 Database seeded successfully!\n');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('📝 Login Credentials:');
  console.log('   Email:    admin@icims.org');
  console.log('   Password: Admin@1234');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
}

main()
  .catch((e) => {
    console.error('❌ Error seeding database:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
