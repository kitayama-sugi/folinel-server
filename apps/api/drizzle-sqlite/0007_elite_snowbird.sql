CREATE TABLE `library_retention` (
	`user_id` text PRIMARY KEY NOT NULL,
	`change_floor` text DEFAULT '0' NOT NULL,
	`legacy_receipts_expire_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `library_upload_state` (
	`user_id` text NOT NULL,
	`client_id` text NOT NULL,
	`sequence` text NOT NULL,
	`operation_id` text NOT NULL,
	`digest` text NOT NULL,
	`id` text NOT NULL,
	`version` text NOT NULL,
	PRIMARY KEY(`user_id`, `client_id`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
