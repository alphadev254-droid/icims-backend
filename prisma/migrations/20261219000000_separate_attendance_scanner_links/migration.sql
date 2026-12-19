ALTER TABLE `attendance` ADD COLUMN `scannerAccessLinkId` VARCHAR(191) NULL;

UPDATE `attendance` AS a
INNER JOIN `shared_access_links` AS l ON l.`id` = a.`sharedAccessLinkId`
SET a.`scannerAccessLinkId` = a.`sharedAccessLinkId`, a.`sharedAccessLinkId` = NULL
WHERE l.`type` = 'attendance_scanner';

CREATE INDEX `attendance_scannerAccessLinkId_idx` ON `attendance`(`scannerAccessLinkId`);
ALTER TABLE `attendance` ADD CONSTRAINT `attendance_scannerAccessLinkId_fkey` FOREIGN KEY (`scannerAccessLinkId`) REFERENCES `shared_access_links`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
