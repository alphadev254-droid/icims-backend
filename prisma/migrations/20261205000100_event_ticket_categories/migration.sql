CREATE TABLE `event_ticket_categories` (
  `id` VARCHAR(191) NOT NULL,
  `eventId` VARCHAR(191) NOT NULL,
  `name` VARCHAR(80) NOT NULL,
  `nameKey` VARCHAR(80) NOT NULL,
  `description` VARCHAR(300) NULL,
  `priceMinor` INTEGER NOT NULL,
  `capacity` INTEGER NULL,
  `archivedAt` DATETIME(3) NULL,
  UNIQUE INDEX `evt_cat_event_name_uq` (`eventId`, `nameKey`),
  PRIMARY KEY (`id`),
  CONSTRAINT `event_ticket_categories_eventId_fkey` FOREIGN KEY (`eventId`) REFERENCES `events` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `event_tickets`
  ADD COLUMN `categoryId` VARCHAR(191) NULL,
  ADD COLUMN `categoryName` VARCHAR(80) NULL,
  ADD COLUMN `unitPriceMinor` INTEGER NULL,
  ADD COLUMN `ticketCurrency` VARCHAR(3) NULL,
  ADD INDEX `evt_ticket_category_status_idx` (`categoryId`, `status`),
  ADD CONSTRAINT `evt_ticket_category_fk` FOREIGN KEY (`categoryId`) REFERENCES `event_ticket_categories` (`id`) ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE `pending_transactions`
  ADD COLUMN `ticketCategoryId` VARCHAR(191) NULL,
  ADD COLUMN `ticketQuantity` INTEGER NULL,
  ADD INDEX `pending_evt_stock_idx` (`eventId`, `status`, `expiresAt`);

UPDATE `pending_transactions`
SET `ticketQuantity` = COALESCE(
  CASE WHEN JSON_VALID(`metadata`) THEN
    CASE WHEN JSON_UNQUOTE(JSON_EXTRACT(`metadata`, '$.quantity')) REGEXP '^[1-9][0-9]{0,3}$'
      THEN CAST(JSON_UNQUOTE(JSON_EXTRACT(`metadata`, '$.quantity')) AS UNSIGNED)
    END
  END, 1
)
WHERE `type` = 'event_ticket' AND `status` = 'pending' AND `expiresAt` > CURRENT_TIMESTAMP(3);
