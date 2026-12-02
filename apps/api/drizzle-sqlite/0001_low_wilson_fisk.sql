CREATE TABLE `audit_event` (
	`id` text PRIMARY KEY NOT NULL,
	`actor_user_id` text NOT NULL,
	`event_type` text NOT NULL,
	`target` text NOT NULL,
	`outcome` text DEFAULT 'success' NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z') NOT NULL,
	FOREIGN KEY (`actor_user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "audit_event_id_shape" CHECK(typeof("audit_event"."id") = 'text' and length(cast("audit_event"."id" as blob)) = 36
    and substr("audit_event"."id", 9, 1) = '-' and substr("audit_event"."id", 14, 1) = '-'
    and substr("audit_event"."id", 19, 1) = '-' and substr("audit_event"."id", 24, 1) = '-'
    and length(replace("audit_event"."id", '-', '')) = 32
    and replace("audit_event"."id", '-', '') not glob '*[^0-9a-f]*'),
	CONSTRAINT "audit_event_time_shape" CHECK(typeof("audit_event"."created_at") = 'text'
      and length(cast("audit_event"."created_at" as blob)) = 27
      and "audit_event"."created_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9][0-9][0-9][0-9]Z'
      and substr("audit_event"."created_at", 1, 4) between '0001' and '9999'
      and date(substr("audit_event"."created_at", 1, 10), '+0 days') is substr("audit_event"."created_at", 1, 10)
      and substr("audit_event"."created_at", 12, 2) between '00' and '23'
      and substr("audit_event"."created_at", 15, 2) between '00' and '59'
      and substr("audit_event"."created_at", 18, 2) between '00' and '59')
);
--> statement-breakpoint
CREATE INDEX `audit_event_created_id_idx` ON `audit_event` ("created_at" desc,"id" desc);--> statement-breakpoint
CREATE INDEX `audit_event_actor_created_id_idx` ON `audit_event` (`actor_user_id`,"created_at" desc,"id" desc);--> statement-breakpoint
CREATE INDEX `audit_event_type_created_id_idx` ON `audit_event` (`event_type`,"created_at" desc,"id" desc);--> statement-breakpoint
CREATE TABLE `blocked_email_domain` (
	`domain` text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
CREATE TABLE `login_device` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`credential_hash` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`last_logged_in_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "login_device_id_shape" CHECK(typeof("login_device"."id") = 'text' and length(cast("login_device"."id" as blob)) = 36
    and substr("login_device"."id", 9, 1) = '-' and substr("login_device"."id", 14, 1) = '-'
    and substr("login_device"."id", 19, 1) = '-' and substr("login_device"."id", 24, 1) = '-'
    and length(replace("login_device"."id", '-', '')) = 32
    and replace("login_device"."id", '-', '') not glob '*[^0-9a-f]*'),
	CONSTRAINT "login_device_credential_shape" CHECK(typeof("login_device"."credential_hash") = 'text' and length(cast("login_device"."credential_hash" as blob)) = 64 and length("login_device"."credential_hash") = 64 and "login_device"."credential_hash" not glob '*[^0-9a-f]*'),
	CONSTRAINT "login_device_time_shape" CHECK(typeof("login_device"."created_at") = 'integer' and "login_device"."created_at" between -8640000000000000 and 8640000000000000 and typeof("login_device"."last_logged_in_at") = 'integer' and "login_device"."last_logged_in_at" between -8640000000000000 and 8640000000000000 and "login_device"."last_logged_in_at" >= "login_device"."created_at")
);
--> statement-breakpoint
CREATE UNIQUE INDEX `login_device_credential_hash_unique` ON `login_device` (`credential_hash`);--> statement-breakpoint
CREATE INDEX `login_device_user_login_idx` ON `login_device` (`user_id`,"last_logged_in_at" desc,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `login_device_id_user_unique` ON `login_device` (`id`,`user_id`);--> statement-breakpoint
CREATE TABLE `membership` (
	`user_id` text NOT NULL,
	`plan` text NOT NULL,
	`expires_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	PRIMARY KEY(`user_id`, `plan`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "membership_plan_check" CHECK("membership"."plan" in ('pro', 'max', 'lifetime')),
	CONSTRAINT "membership_expiry_shape" CHECK(("membership"."plan" = 'lifetime' and "membership"."expires_at" is null) or ("membership"."plan" in ('pro', 'max') and typeof("membership"."expires_at") = 'integer' and "membership"."expires_at" between -8640000000000000 and 8640000000000000)),
	CONSTRAINT "membership_time_shape" CHECK(typeof("membership"."created_at") = 'integer' and "membership"."created_at" between -8640000000000000 and 8640000000000000 and typeof("membership"."updated_at") = 'integer' and "membership"."updated_at" between -8640000000000000 and 8640000000000000 and "membership"."updated_at" >= "membership"."created_at")
);
--> statement-breakpoint
CREATE TABLE `membership_point_grant` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`code_id` text NOT NULL,
	`points` integer NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`code_id`) REFERENCES `redemption_code`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "membership_point_grant_id_shape" CHECK(typeof("membership_point_grant"."id") = 'text' and length(cast("membership_point_grant"."id" as blob)) = 36
    and substr("membership_point_grant"."id", 9, 1) = '-' and substr("membership_point_grant"."id", 14, 1) = '-'
    and substr("membership_point_grant"."id", 19, 1) = '-' and substr("membership_point_grant"."id", 24, 1) = '-'
    and length(replace("membership_point_grant"."id", '-', '')) = 32
    and replace("membership_point_grant"."id", '-', '') not glob '*[^0-9a-f]*'),
	CONSTRAINT "membership_point_grant_value" CHECK(typeof("membership_point_grant"."points") = 'integer' and "membership_point_grant"."points" between 1 and 1000000 and typeof("membership_point_grant"."created_at") = 'integer' and "membership_point_grant"."created_at" between -8640000000000000 and 8640000000000000)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `membership_point_grant_user_id_unique` ON `membership_point_grant` (`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `membership_point_grant_code_id_unique` ON `membership_point_grant` (`code_id`);--> statement-breakpoint
CREATE TABLE `redemption_code` (
	`id` text PRIMARY KEY NOT NULL,
	`batch_id` text NOT NULL,
	`code_hash` text NOT NULL,
	`code_suffix` text NOT NULL,
	`plan` text NOT NULL,
	`duration_days` integer,
	`gift_points` integer,
	`expires_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`created_by_user_id` text NOT NULL,
	`disabled_at` integer,
	`disabled_by_user_id` text,
	`disable_reason` text,
	`redeemed_at` integer,
	`redeemed_by_user_id` text,
	`redeemed_expires_at` integer,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`disabled_by_user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`redeemed_by_user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "redemption_code_id_shape" CHECK(typeof("redemption_code"."id") = 'text' and length(cast("redemption_code"."id" as blob)) = 36
    and substr("redemption_code"."id", 9, 1) = '-' and substr("redemption_code"."id", 14, 1) = '-'
    and substr("redemption_code"."id", 19, 1) = '-' and substr("redemption_code"."id", 24, 1) = '-'
    and length(replace("redemption_code"."id", '-', '')) = 32
    and replace("redemption_code"."id", '-', '') not glob '*[^0-9a-f]*' and typeof("redemption_code"."batch_id") = 'text' and length(cast("redemption_code"."batch_id" as blob)) = 36
    and substr("redemption_code"."batch_id", 9, 1) = '-' and substr("redemption_code"."batch_id", 14, 1) = '-'
    and substr("redemption_code"."batch_id", 19, 1) = '-' and substr("redemption_code"."batch_id", 24, 1) = '-'
    and length(replace("redemption_code"."batch_id", '-', '')) = 32
    and replace("redemption_code"."batch_id", '-', '') not glob '*[^0-9a-f]*'),
	CONSTRAINT "redemption_code_plan_check" CHECK("redemption_code"."plan" in ('pro', 'max', 'lifetime')),
	CONSTRAINT "redemption_code_secret_shape" CHECK(typeof("redemption_code"."code_hash") = 'text' and length(cast("redemption_code"."code_hash" as blob)) = 64 and length("redemption_code"."code_hash") = 64 and "redemption_code"."code_hash" not glob '*[^0-9a-f]*' and typeof("redemption_code"."code_suffix") = 'text' and length(cast("redemption_code"."code_suffix" as blob)) = 4 and length("redemption_code"."code_suffix") = 4 and "redemption_code"."code_suffix" not glob '*[^0-9A-F]*'),
	CONSTRAINT "redemption_code_benefit_shape" CHECK(("redemption_code"."plan" in ('pro', 'max') and typeof("redemption_code"."duration_days") = 'integer' and "redemption_code"."duration_days" between 1 and 3650 and "redemption_code"."gift_points" is null) or ("redemption_code"."plan" = 'lifetime' and "redemption_code"."duration_days" is null and typeof("redemption_code"."gift_points") = 'integer' and "redemption_code"."gift_points" between 1 and 1000000)),
	CONSTRAINT "redemption_code_disable_shape" CHECK(("redemption_code"."disabled_at" is null and "redemption_code"."disabled_by_user_id" is null and "redemption_code"."disable_reason" is null) or ("redemption_code"."disabled_at" is not null and "redemption_code"."disabled_by_user_id" is not null and "redemption_code"."disable_reason" is not null and length(trim("redemption_code"."disable_reason")) between 1 and 500 and instr("redemption_code"."disable_reason", char(0)) = 0 and "redemption_code"."redeemed_at" is null)),
	CONSTRAINT "redemption_code_redeem_shape" CHECK(("redemption_code"."redeemed_at" is null and "redemption_code"."redeemed_by_user_id" is null and "redemption_code"."redeemed_expires_at" is null) or ("redemption_code"."redeemed_at" is not null and "redemption_code"."redeemed_by_user_id" is not null and "redemption_code"."disabled_at" is null and (("redemption_code"."plan" = 'lifetime' and "redemption_code"."redeemed_expires_at" is null) or ("redemption_code"."plan" in ('pro', 'max') and typeof("redemption_code"."redeemed_expires_at") = 'integer' and "redemption_code"."redeemed_expires_at" between -8640000000000000 and 8640000000000000)))),
	CONSTRAINT "redemption_code_time_shape" CHECK(typeof("redemption_code"."created_at") = 'integer' and "redemption_code"."created_at" between -8640000000000000 and 8640000000000000 and ("redemption_code"."expires_at" is null or (typeof("redemption_code"."expires_at") = 'integer' and "redemption_code"."expires_at" between -8640000000000000 and 8640000000000000)) and ("redemption_code"."disabled_at" is null or (typeof("redemption_code"."disabled_at") = 'integer' and "redemption_code"."disabled_at" between -8640000000000000 and 8640000000000000 and "redemption_code"."disabled_at" >= "redemption_code"."created_at")) and ("redemption_code"."redeemed_at" is null or (typeof("redemption_code"."redeemed_at") = 'integer' and "redemption_code"."redeemed_at" between -8640000000000000 and 8640000000000000 and "redemption_code"."redeemed_at" >= "redemption_code"."created_at")))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `redemption_code_code_hash_unique` ON `redemption_code` (`code_hash`);--> statement-breakpoint
CREATE INDEX `redemption_code_created_idx` ON `redemption_code` ("created_at" desc,`id`);--> statement-breakpoint
CREATE INDEX `redemption_code_batch_idx` ON `redemption_code` (`batch_id`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_session` (
	`id` text PRIMARY KEY NOT NULL,
	`expires_at` integer NOT NULL,
	`token` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer NOT NULL,
	`ip_address` text,
	`user_agent` text,
	`user_id` text NOT NULL,
	`impersonated_by` text,
	`device_id` text,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`device_id`,`user_id`) REFERENCES `login_device`(`id`,`user_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_session`("id", "expires_at", "token", "created_at", "updated_at", "ip_address", "user_agent", "user_id", "impersonated_by", "device_id") SELECT "id", "expires_at", "token", "created_at", "updated_at", "ip_address", "user_agent", "user_id", "impersonated_by", "device_id" FROM `session`;--> statement-breakpoint
DROP TABLE `session`;--> statement-breakpoint
ALTER TABLE `__new_session` RENAME TO `session`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `session_token_unique` ON `session` (`token`);--> statement-breakpoint
CREATE INDEX `session_userId_idx` ON `session` (`user_id`);--> statement-breakpoint
CREATE INDEX `session_user_device_expiry_idx` ON `session` (`user_id`,`device_id`,`expires_at`);