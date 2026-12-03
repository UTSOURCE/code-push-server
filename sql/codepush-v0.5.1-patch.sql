CREATE TABLE IF NOT EXISTS `download_receipts` (
  `package_id` int unsigned NOT NULL,
  `receipt_id` binary(16) NOT NULL,
  PRIMARY KEY (`package_id`, `receipt_id`)
) ENGINE=InnoDB;

UPDATE `versions` SET `version` = '0.5.1' WHERE `type` = 1 AND `version` = '0.5.0';
