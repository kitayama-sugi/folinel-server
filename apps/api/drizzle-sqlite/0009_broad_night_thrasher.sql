CREATE TABLE `ai_ledger` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`period_id` text NOT NULL,
	`request_id` text NOT NULL,
	`phase` text NOT NULL,
	`reserved_delta` integer NOT NULL,
	`spent_delta` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`,`period_id`,`request_id`) REFERENCES `ai_request`(`user_id`,`period_id`,`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "ai_ledger_delta" CHECK(typeof("ai_ledger"."reserved_delta") = 'integer' and typeof("ai_ledger"."spent_delta") = 'integer' and (("ai_ledger"."phase" = 'reserve' and "ai_ledger"."reserved_delta" > 0 and "ai_ledger"."spent_delta" = 0) or ("ai_ledger"."phase" = 'finish' and "ai_ledger"."reserved_delta" < 0 and "ai_ledger"."spent_delta" between 0 and -"ai_ledger"."reserved_delta"))),
	CONSTRAINT "ai_ledger_time" CHECK(typeof("ai_ledger"."created_at") = 'integer' and "ai_ledger"."created_at" between -8640000000000000 and 8640000000000000)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ai_ledger_request_id_phase_unique` ON `ai_ledger` (`request_id`,`phase`);--> statement-breakpoint
CREATE TABLE `ai_period` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`anchor_at` integer NOT NULL,
	`starts_at` integer NOT NULL,
	`ends_at` integer NOT NULL,
	`granted_units` integer NOT NULL,
	`reserved_units` integer DEFAULT 0 NOT NULL,
	`spent_units` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "ai_period_time" CHECK(typeof("ai_period"."anchor_at") = 'integer' and "ai_period"."anchor_at" between -8640000000000000 and 8640000000000000 and typeof("ai_period"."starts_at") = 'integer' and "ai_period"."starts_at" between -8640000000000000 and 8640000000000000 and typeof("ai_period"."ends_at") = 'integer' and "ai_period"."ends_at" between -8640000000000000 and 8640000000000000 and "ai_period"."starts_at" >= "ai_period"."anchor_at" and "ai_period"."ends_at" > "ai_period"."starts_at"),
	CONSTRAINT "ai_period_balance" CHECK(typeof("ai_period"."granted_units") = 'integer' and "ai_period"."granted_units" between 1 and 1000000000000 and typeof("ai_period"."reserved_units") = 'integer' and "ai_period"."reserved_units" >= 0 and typeof("ai_period"."spent_units") = 'integer' and "ai_period"."spent_units" >= 0 and "ai_period"."reserved_units" + "ai_period"."spent_units" <= "ai_period"."granted_units")
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ai_period_user_id_anchor_at_starts_at_unique` ON `ai_period` (`user_id`,`anchor_at`,`starts_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `ai_period_user_id_id_unique` ON `ai_period` (`user_id`,`id`);--> statement-breakpoint
CREATE TABLE `ai_request` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`request_id` text NOT NULL,
	`digest` text NOT NULL,
	`period_id` text NOT NULL,
	`state` text NOT NULL,
	`input_characters` integer NOT NULL,
	`output_limit` integer NOT NULL,
	`output_characters` integer DEFAULT 0 NOT NULL,
	`input_rate` integer NOT NULL,
	`output_rate` integer NOT NULL,
	`price_version` text NOT NULL,
	`reserved_units` integer NOT NULL,
	`charged_units` integer DEFAULT 0 NOT NULL,
	`outcome` text,
	`created_at` integer NOT NULL,
	`finished_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`user_id`,`period_id`) REFERENCES `ai_period`(`user_id`,`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "ai_request_digest" CHECK(typeof("ai_request"."digest") = 'text' and length(cast("ai_request"."digest" as blob)) = 64 and length("ai_request"."digest") = 64 and "ai_request"."digest" not glob '*[^0-9a-f]*'),
	CONSTRAINT "ai_request_characters" CHECK(typeof("ai_request"."input_characters") = 'integer' and "ai_request"."input_characters" between 1 and 1000000 and typeof("ai_request"."output_limit") = 'integer' and "ai_request"."output_limit" between 1 and 100000 and typeof("ai_request"."output_characters") = 'integer' and "ai_request"."output_characters" between 0 and "ai_request"."output_limit"),
	CONSTRAINT "ai_request_rates" CHECK(typeof("ai_request"."input_rate") = 'integer' and "ai_request"."input_rate" between 1 and 1000000 and typeof("ai_request"."output_rate") = 'integer' and "ai_request"."output_rate" between 1 and 1000000),
	CONSTRAINT "ai_request_amount" CHECK(typeof("ai_request"."reserved_units") = 'integer' and "ai_request"."reserved_units" = "ai_request"."input_characters" * "ai_request"."input_rate" + "ai_request"."output_limit" * "ai_request"."output_rate" and typeof("ai_request"."charged_units") = 'integer' and "ai_request"."charged_units" between 0 and "ai_request"."reserved_units"),
	CONSTRAINT "ai_request_state" CHECK(("ai_request"."state" = 'reserved' and "ai_request"."finished_at" is null and "ai_request"."outcome" is null and "ai_request"."charged_units" = 0 and "ai_request"."output_characters" = 0) or ("ai_request"."state" = 'settled' and "ai_request"."finished_at" is not null and "ai_request"."outcome" is not null and "ai_request"."outcome" in ('completed', 'cancelled') and "ai_request"."charged_units" = "ai_request"."input_characters" * "ai_request"."input_rate" + "ai_request"."output_characters" * "ai_request"."output_rate") or ("ai_request"."state" = 'released' and "ai_request"."finished_at" is not null and "ai_request"."outcome" is not null and "ai_request"."outcome" in ('failed', 'cancelled') and "ai_request"."charged_units" = 0)),
	CONSTRAINT "ai_request_time" CHECK(typeof("ai_request"."created_at") = 'integer' and "ai_request"."created_at" between -8640000000000000 and 8640000000000000 and ("ai_request"."finished_at" is null or (typeof("ai_request"."finished_at") = 'integer' and "ai_request"."finished_at" between -8640000000000000 and 8640000000000000 and "ai_request"."finished_at" >= "ai_request"."created_at")))
);
--> statement-breakpoint
CREATE INDEX `ai_request_user_created` ON `ai_request` (`user_id`,`created_at`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `ai_request_user_id_request_id_unique` ON `ai_request` (`user_id`,`request_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `ai_request_user_id_period_id_id_unique` ON `ai_request` (`user_id`,`period_id`,`id`);--> statement-breakpoint
CREATE TABLE `ai_subscription` (
	`user_id` text PRIMARY KEY NOT NULL,
	`anchor_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "ai_subscription_time" CHECK(typeof("ai_subscription"."anchor_at") = 'integer' and "ai_subscription"."anchor_at" between -8640000000000000 and 8640000000000000)
);
--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_membership` (
	`user_id` text NOT NULL,
	`plan` text NOT NULL,
	`expires_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	PRIMARY KEY(`user_id`, `plan`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "membership_plan_check" CHECK("__new_membership"."plan" in ('pro', 'pro_plus', 'max', 'lifetime')),
	CONSTRAINT "membership_expiry_shape" CHECK(("__new_membership"."plan" = 'lifetime' and "__new_membership"."expires_at" is null) or ("__new_membership"."plan" in ('pro', 'pro_plus', 'max') and typeof("__new_membership"."expires_at") = 'integer' and "__new_membership"."expires_at" between -8640000000000000 and 8640000000000000)),
	CONSTRAINT "membership_time_shape" CHECK(typeof("__new_membership"."created_at") = 'integer' and "__new_membership"."created_at" between -8640000000000000 and 8640000000000000 and typeof("__new_membership"."updated_at") = 'integer' and "__new_membership"."updated_at" between -8640000000000000 and 8640000000000000 and "__new_membership"."updated_at" >= "__new_membership"."created_at")
);
--> statement-breakpoint
INSERT INTO `__new_membership`("user_id", "plan", "expires_at", "created_at", "updated_at") SELECT "user_id", "plan", "expires_at", "created_at", "updated_at" FROM `membership`;--> statement-breakpoint
DROP TABLE `membership`;--> statement-breakpoint
ALTER TABLE `__new_membership` RENAME TO `membership`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE TABLE `__new_redemption_code` (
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
	CONSTRAINT "redemption_code_id_shape" CHECK(typeof("__new_redemption_code"."id") = 'text' and length(cast("__new_redemption_code"."id" as blob)) = 36
    and substr("__new_redemption_code"."id", 9, 1) = '-' and substr("__new_redemption_code"."id", 14, 1) = '-'
    and substr("__new_redemption_code"."id", 19, 1) = '-' and substr("__new_redemption_code"."id", 24, 1) = '-'
    and length(replace("__new_redemption_code"."id", '-', '')) = 32
    and replace("__new_redemption_code"."id", '-', '') not glob '*[^0-9a-f]*' and typeof("__new_redemption_code"."batch_id") = 'text' and length(cast("__new_redemption_code"."batch_id" as blob)) = 36
    and substr("__new_redemption_code"."batch_id", 9, 1) = '-' and substr("__new_redemption_code"."batch_id", 14, 1) = '-'
    and substr("__new_redemption_code"."batch_id", 19, 1) = '-' and substr("__new_redemption_code"."batch_id", 24, 1) = '-'
    and length(replace("__new_redemption_code"."batch_id", '-', '')) = 32
    and replace("__new_redemption_code"."batch_id", '-', '') not glob '*[^0-9a-f]*'),
	CONSTRAINT "redemption_code_plan_check" CHECK("__new_redemption_code"."plan" in ('pro', 'pro_plus', 'max', 'lifetime')),
	CONSTRAINT "redemption_code_secret_shape" CHECK(typeof("__new_redemption_code"."code_hash") = 'text' and length(cast("__new_redemption_code"."code_hash" as blob)) = 64 and length("__new_redemption_code"."code_hash") = 64 and "__new_redemption_code"."code_hash" not glob '*[^0-9a-f]*' and typeof("__new_redemption_code"."code_suffix") = 'text' and length(cast("__new_redemption_code"."code_suffix" as blob)) = 4 and length("__new_redemption_code"."code_suffix") = 4 and "__new_redemption_code"."code_suffix" not glob '*[^0-9A-F]*'),
	CONSTRAINT "redemption_code_benefit_shape" CHECK(("__new_redemption_code"."plan" in ('pro', 'pro_plus', 'max') and typeof("__new_redemption_code"."duration_days") = 'integer' and "__new_redemption_code"."duration_days" between 1 and 3650 and "__new_redemption_code"."gift_points" is null) or ("__new_redemption_code"."plan" = 'lifetime' and "__new_redemption_code"."duration_days" is null and typeof("__new_redemption_code"."gift_points") = 'integer' and "__new_redemption_code"."gift_points" between 1 and 1000000)),
	CONSTRAINT "redemption_code_disable_shape" CHECK(("__new_redemption_code"."disabled_at" is null and "__new_redemption_code"."disabled_by_user_id" is null and "__new_redemption_code"."disable_reason" is null) or ("__new_redemption_code"."disabled_at" is not null and "__new_redemption_code"."disabled_by_user_id" is not null and "__new_redemption_code"."disable_reason" is not null and length(trim("__new_redemption_code"."disable_reason")) between 1 and 500 and instr("__new_redemption_code"."disable_reason", char(0)) = 0 and "__new_redemption_code"."redeemed_at" is null)),
	CONSTRAINT "redemption_code_redeem_shape" CHECK(("__new_redemption_code"."redeemed_at" is null and "__new_redemption_code"."redeemed_by_user_id" is null and "__new_redemption_code"."redeemed_expires_at" is null) or ("__new_redemption_code"."redeemed_at" is not null and "__new_redemption_code"."redeemed_by_user_id" is not null and "__new_redemption_code"."disabled_at" is null and (("__new_redemption_code"."plan" = 'lifetime' and "__new_redemption_code"."redeemed_expires_at" is null) or ("__new_redemption_code"."plan" in ('pro', 'pro_plus', 'max') and typeof("__new_redemption_code"."redeemed_expires_at") = 'integer' and "__new_redemption_code"."redeemed_expires_at" between -8640000000000000 and 8640000000000000)))),
	CONSTRAINT "redemption_code_time_shape" CHECK(typeof("__new_redemption_code"."created_at") = 'integer' and "__new_redemption_code"."created_at" between -8640000000000000 and 8640000000000000 and ("__new_redemption_code"."expires_at" is null or (typeof("__new_redemption_code"."expires_at") = 'integer' and "__new_redemption_code"."expires_at" between -8640000000000000 and 8640000000000000)) and ("__new_redemption_code"."disabled_at" is null or (typeof("__new_redemption_code"."disabled_at") = 'integer' and "__new_redemption_code"."disabled_at" between -8640000000000000 and 8640000000000000 and "__new_redemption_code"."disabled_at" >= "__new_redemption_code"."created_at")) and ("__new_redemption_code"."redeemed_at" is null or (typeof("__new_redemption_code"."redeemed_at") = 'integer' and "__new_redemption_code"."redeemed_at" between -8640000000000000 and 8640000000000000 and "__new_redemption_code"."redeemed_at" >= "__new_redemption_code"."created_at")))
);
--> statement-breakpoint
INSERT INTO `__new_redemption_code`("id", "batch_id", "code_hash", "code_suffix", "plan", "duration_days", "gift_points", "expires_at", "created_at", "created_by_user_id", "disabled_at", "disabled_by_user_id", "disable_reason", "redeemed_at", "redeemed_by_user_id", "redeemed_expires_at") SELECT "id", "batch_id", "code_hash", "code_suffix", "plan", "duration_days", "gift_points", "expires_at", "created_at", "created_by_user_id", "disabled_at", "disabled_by_user_id", "disable_reason", "redeemed_at", "redeemed_by_user_id", "redeemed_expires_at" FROM `redemption_code`;--> statement-breakpoint
DROP TABLE `redemption_code`;--> statement-breakpoint
ALTER TABLE `__new_redemption_code` RENAME TO `redemption_code`;--> statement-breakpoint
CREATE UNIQUE INDEX `redemption_code_code_hash_unique` ON `redemption_code` (`code_hash`);--> statement-breakpoint
CREATE INDEX `redemption_code_created_idx` ON `redemption_code` ("created_at" desc,`id`);--> statement-breakpoint
CREATE INDEX `redemption_code_batch_idx` ON `redemption_code` (`batch_id`);