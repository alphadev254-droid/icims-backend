ALTER TABLE `event_tickets`
  ADD COLUMN `attendeeAffiliation` VARCHAR(24) NULL,
  ADD COLUMN `attendeeChurchId` VARCHAR(191) NULL,
  ADD COLUMN `attendeeChurchName` VARCHAR(191) NULL;
