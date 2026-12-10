ALTER TABLE `comments` ADD COLUMN `parent_id` integer REFERENCES `comments`(`id`) ON DELETE CASCADE;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `comments_parent_idx` ON `comments` (`parent_id`);
--> statement-breakpoint
UPDATE `info` SET `value` = '13' WHERE `key` = 'migration_version';
