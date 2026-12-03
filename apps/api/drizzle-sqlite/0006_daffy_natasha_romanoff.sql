CREATE TABLE `device_code` (
	`id` text PRIMARY KEY NOT NULL,
	`device_code` text NOT NULL,
	`user_code` text NOT NULL,
	`user_id` text,
	`expires_at` integer NOT NULL,
	`status` text NOT NULL,
	`last_polled_at` integer,
	`polling_interval` integer,
	`client_id` text,
	`scope` text,
	`approval_session_id` text,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`approval_session_id`) REFERENCES `session`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "device_code_status_check" CHECK("device_code"."status" in ('pending', 'approved', 'denied')),
	CONSTRAINT "device_code_expiry_check" CHECK(typeof("device_code"."expires_at") = 'integer' and "device_code"."expires_at" between -8640000000000000 and 8640000000000000)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `deviceCode_deviceCode_uidx` ON `device_code` (`device_code`);--> statement-breakpoint
CREATE UNIQUE INDEX `deviceCode_userCode_uidx` ON `device_code` (`user_code`);--> statement-breakpoint
CREATE INDEX `device_code_expiry_idx` ON `device_code` (`expires_at`);--> statement-breakpoint
CREATE INDEX `device_code_user_idx` ON `device_code` (`user_id`);--> statement-breakpoint
CREATE INDEX `device_code_approval_session_idx` ON `device_code` (`approval_session_id`);