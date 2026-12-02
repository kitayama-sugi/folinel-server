CREATE TABLE `library_annotation` (
	`user_id` text NOT NULL,
	`id` text NOT NULL,
	`entry_id` text NOT NULL,
	`data` text NOT NULL,
	`created_at` text NOT NULL,
	`version` text NOT NULL,
	`clocks` text NOT NULL,
	PRIMARY KEY(`user_id`, `id`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`,`entry_id`) REFERENCES `library_entry`(`user_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `library_annotation_entry` ON `library_annotation` (`user_id`,`entry_id`,`id`);--> statement-breakpoint
CREATE TABLE `library_body` (
	`user_id` text NOT NULL,
	`entry_id` text NOT NULL,
	`data` text NOT NULL,
	PRIMARY KEY(`user_id`, `entry_id`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`,`entry_id`) REFERENCES `library_entry`(`user_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `library_change` (
	`user_id` text NOT NULL,
	`cursor` text NOT NULL,
	`resource` text NOT NULL,
	`id` text NOT NULL,
	`entry_id` text,
	`deleted` integer NOT NULL,
	PRIMARY KEY(`user_id`, `cursor`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `library_entry` (
	`user_id` text NOT NULL,
	`id` text NOT NULL,
	`canonical_url` text NOT NULL,
	`source_identity` text,
	`meta` text NOT NULL,
	`is_read` integer DEFAULT false NOT NULL,
	`is_starred` integer DEFAULT false NOT NULL,
	`is_archived` integer DEFAULT false NOT NULL,
	`folder_id` text,
	`saved_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`version` text NOT NULL,
	`clocks` text NOT NULL,
	PRIMARY KEY(`user_id`, `id`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`,`folder_id`) REFERENCES `library_folder`(`user_id`,`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `library_entry_folder` ON `library_entry` (`user_id`,`folder_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `library_entry_user_id_canonical_url_unique` ON `library_entry` (`user_id`,`canonical_url`);--> statement-breakpoint
CREATE UNIQUE INDEX `library_entry_user_id_source_identity_unique` ON `library_entry` (`user_id`,`source_identity`);--> statement-breakpoint
CREATE TABLE `library_entry_tag` (
	`user_id` text NOT NULL,
	`entry_id` text NOT NULL,
	`tag_id` text NOT NULL,
	`enabled` integer NOT NULL,
	`version` text NOT NULL,
	PRIMARY KEY(`user_id`, `entry_id`, `tag_id`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`,`entry_id`) REFERENCES `library_entry`(`user_id`,`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`,`tag_id`) REFERENCES `library_tag`(`user_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `library_entry_tag_by_tag` ON `library_entry_tag` (`user_id`,`tag_id`);--> statement-breakpoint
CREATE TABLE `library_position` (
	`user_id` text NOT NULL,
	`entry_id` text NOT NULL,
	`data` text NOT NULL,
	`updated_at` text NOT NULL,
	`version` text NOT NULL,
	PRIMARY KEY(`user_id`, `entry_id`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`,`entry_id`) REFERENCES `library_entry`(`user_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `library_receipt` (
	`user_id` text NOT NULL,
	`operation_id` text NOT NULL,
	`digest` text NOT NULL,
	`id` text NOT NULL,
	`version` text NOT NULL,
	PRIMARY KEY(`user_id`, `operation_id`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `library_tag` (
	`user_id` text NOT NULL,
	`id` text NOT NULL,
	`name` text NOT NULL,
	`name_key` text NOT NULL,
	`created_at` text NOT NULL,
	`version` text NOT NULL,
	PRIMARY KEY(`user_id`, `id`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `library_tag_user_id_name_key_unique` ON `library_tag` (`user_id`,`name_key`);
--> statement-breakpoint
-- 现有文件夹的最后一次变更纳入首轮同步，保持账号已有版本。
INSERT INTO library_change(user_id,cursor,resource,id,deleted) SELECT user_id, substr('0000000000000000000' || version,-19), 'folder',id,0 FROM library_folder;
