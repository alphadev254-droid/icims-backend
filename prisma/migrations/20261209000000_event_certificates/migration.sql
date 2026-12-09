-- CreateTable
CREATE TABLE `event_certificate_configs` (
    `eventId` VARCHAR(191) NOT NULL,
    `enabled` BOOLEAN NOT NULL DEFAULT false,
    `eligibility` VARCHAR(191) NOT NULL DEFAULT 'any',
    `template` MEDIUMBLOB NULL,
    `nameField` JSON NULL,
    `daysField` JSON NULL,
    `finalizedAt` DATETIME(3) NULL,

    PRIMARY KEY (`eventId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `event_attendance_days` (
    `eventId` VARCHAR(191) NOT NULL,
    `attendeeKey` VARCHAR(191) NOT NULL,
    `day` CHAR(10) NOT NULL,

    PRIMARY KEY (`eventId`, `attendeeKey`, `day`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `event_certificates` (
    `id` VARCHAR(191) NOT NULL,
    `eventId` VARCHAR(191) NOT NULL,
    `attendeeKey` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NULL,
    `recipientName` VARCHAR(191) NOT NULL,
    `email` VARCHAR(191) NULL,
    `daysAttended` INTEGER NOT NULL,
    `eventDays` INTEGER NOT NULL,
    `downloadToken` CHAR(64) NOT NULL,
    `emailedAt` DATETIME(3) NULL,
    `issuedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `event_certificates_downloadToken_key`(`downloadToken`),
    INDEX `event_certificates_eventId_emailedAt_idx`(`eventId`, `emailedAt`),
    UNIQUE INDEX `event_certificates_recipient_key`(`eventId`, `attendeeKey`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `event_certificate_configs` ADD CONSTRAINT `event_certificate_configs_eventId_fkey` FOREIGN KEY (`eventId`) REFERENCES `events`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `event_attendance_days` ADD CONSTRAINT `event_attendance_days_eventId_fkey` FOREIGN KEY (`eventId`) REFERENCES `events`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `event_certificates` ADD CONSTRAINT `event_certificates_eventId_fkey` FOREIGN KEY (`eventId`) REFERENCES `events`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

INSERT INTO `permissions` (`id`, `name`, `resource`, `action`)
VALUES (UUID(), 'event_certificates:manage', 'event_certificates', 'manage'),
       (UUID(), 'event_certificates:download_any', 'event_certificates', 'download_any')
ON DUPLICATE KEY UPDATE `name` = VALUES(`name`);

INSERT IGNORE INTO `role_permissions` (`ministryAdminId`, `roleId`, `permissionId`)
SELECT 'GLOBAL', r.`id`, p.`id`
FROM `roles` r
JOIN `permissions` p ON p.`name` IN ('event_certificates:manage', 'event_certificates:download_any')
WHERE r.`name` = 'ministry_admin';

INSERT INTO `package_features` (`id`, `name`, `displayName`, `description`, `category`, `sortOrder`)
VALUES (UUID(), 'event_certificates', 'Event Certificates', 'Issue participation certificates to eligible event attendees.', 'events', 39)
ON DUPLICATE KEY UPDATE `name` = VALUES(`name`);

INSERT INTO `module_bundle_features` (`bundleId`, `featureId`, `enabled`, `createdAt`, `updatedAt`)
SELECT b.`id`, f.`id`, true, NOW(3), NOW(3)
FROM `module_bundles` b
JOIN `package_features` f ON f.`name` = 'event_certificates'
WHERE b.`key` = 'events_full'
ON DUPLICATE KEY UPDATE `enabled` = true, `updatedAt` = NOW(3);
