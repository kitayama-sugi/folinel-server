CREATE TABLE `ai_gift_period` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`starts_at` integer NOT NULL,
	`ends_at` integer NOT NULL,
	`granted_units` integer NOT NULL,
	`remaining_units` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "ai_gift_period_id" CHECK(typeof("ai_gift_period"."id") = 'text' and length(cast("ai_gift_period"."id" as blob)) = 36
    and substr("ai_gift_period"."id", 9, 1) = '-' and substr("ai_gift_period"."id", 14, 1) = '-'
    and substr("ai_gift_period"."id", 19, 1) = '-' and substr("ai_gift_period"."id", 24, 1) = '-'
    and length(replace("ai_gift_period"."id", '-', '')) = 32
    and replace("ai_gift_period"."id", '-', '') not glob '*[^0-9a-f]*'),
	CONSTRAINT "ai_gift_period_bounds" CHECK(typeof("ai_gift_period"."starts_at") = 'integer' and "ai_gift_period"."starts_at" between -8640000000000000 and 8640000000000000 and typeof("ai_gift_period"."ends_at") = 'integer' and "ai_gift_period"."ends_at" between -8640000000000000 and 8640000000000000 and "ai_gift_period"."ends_at" > "ai_gift_period"."starts_at"),
	CONSTRAINT "ai_gift_period_units" CHECK(typeof("ai_gift_period"."granted_units") = 'integer' and "ai_gift_period"."granted_units" > 0 and typeof("ai_gift_period"."remaining_units") = 'integer' and "ai_gift_period"."remaining_units" between 0 and "ai_gift_period"."granted_units")
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ai_gift_period_user_id_starts_at_unique` ON `ai_gift_period` (`user_id`,`starts_at`);--> statement-breakpoint
CREATE TABLE `ai_prompt_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`revision` integer NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT "ai_prompt_settings_singleton" CHECK("ai_prompt_settings"."id" = 1),
	CONSTRAINT "ai_prompt_settings_revision" CHECK(typeof("ai_prompt_settings"."revision") = 'integer' and "ai_prompt_settings"."revision" > 0),
	CONSTRAINT "ai_prompt_settings_time" CHECK(typeof("ai_prompt_settings"."updated_at") = 'integer' and "ai_prompt_settings"."updated_at" between -8640000000000000 and 8640000000000000)
);
--> statement-breakpoint
CREATE TABLE `ai_prompt_template` (
	`task` text PRIMARY KEY NOT NULL,
	`template` text NOT NULL,
	`revision` integer NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT "ai_prompt_template_task" CHECK(length("ai_prompt_template"."task") between 1 and 64),
	CONSTRAINT "ai_prompt_template_length" CHECK(length("ai_prompt_template"."template") between 1 and 20000),
	CONSTRAINT "ai_prompt_template_revision" CHECK(typeof("ai_prompt_template"."revision") = 'integer' and "ai_prompt_template"."revision" > 0),
	CONSTRAINT "ai_prompt_template_time" CHECK(typeof("ai_prompt_template"."updated_at") = 'integer' and "ai_prompt_template"."updated_at" between -8640000000000000 and 8640000000000000)
);
--> statement-breakpoint
CREATE TABLE `ai_vector_index` (
	`user_id` text NOT NULL,
	`document_id` text NOT NULL,
	`source_version` text NOT NULL,
	`index_version` integer NOT NULL,
	`chunk_count` integer NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	PRIMARY KEY(`user_id`, `document_id`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "ai_vector_index_version" CHECK("ai_vector_index"."index_version" >= 1),
	CONSTRAINT "ai_vector_index_chunks" CHECK("ai_vector_index"."chunk_count" >= 0),
	CONSTRAINT "ai_vector_index_source_version" CHECK(length("ai_vector_index"."source_version") between 1 and 256),
	CONSTRAINT "ai_vector_index_time" CHECK(typeof("ai_vector_index"."updated_at") = 'integer' and "ai_vector_index"."updated_at" between -8640000000000000 and 8640000000000000)
);
--> statement-breakpoint
CREATE INDEX `ai_vector_index_state_updated` ON `ai_vector_index` (`state`,`updated_at`);--> statement-breakpoint
CREATE TABLE `ai_wallet` (
	`user_id` text PRIMARY KEY NOT NULL,
	`gift_units` integer DEFAULT 0 NOT NULL,
	`purchased_units` integer DEFAULT 0 NOT NULL,
	`reserved_gift_units` integer DEFAULT 0 NOT NULL,
	`reserved_purchased_units` integer DEFAULT 0 NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "ai_wallet_units" CHECK(typeof("ai_wallet"."gift_units") = 'integer' and "ai_wallet"."gift_units" >= 0 and typeof("ai_wallet"."purchased_units") = 'integer' and "ai_wallet"."purchased_units" >= 0 and typeof("ai_wallet"."reserved_gift_units") = 'integer' and "ai_wallet"."reserved_gift_units" >= 0 and "ai_wallet"."reserved_gift_units" <= "ai_wallet"."gift_units" and typeof("ai_wallet"."reserved_purchased_units") = 'integer' and "ai_wallet"."reserved_purchased_units" >= 0 and "ai_wallet"."reserved_purchased_units" <= "ai_wallet"."purchased_units"),
	CONSTRAINT "ai_wallet_time" CHECK(typeof("ai_wallet"."updated_at") = 'integer' and "ai_wallet"."updated_at" between -8640000000000000 and 8640000000000000)
);
--> statement-breakpoint
CREATE TABLE `ai_wallet_ledger` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`request_id` text,
	`idempotency_key` text NOT NULL,
	`entry_type` text NOT NULL,
	`gift_delta` integer DEFAULT 0 NOT NULL,
	`purchased_delta` integer DEFAULT 0 NOT NULL,
	`category` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`request_id`) REFERENCES `ai_wallet_request`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "ai_wallet_ledger_id" CHECK(typeof("ai_wallet_ledger"."id") = 'text' and length(cast("ai_wallet_ledger"."id" as blob)) = 36
    and substr("ai_wallet_ledger"."id", 9, 1) = '-' and substr("ai_wallet_ledger"."id", 14, 1) = '-'
    and substr("ai_wallet_ledger"."id", 19, 1) = '-' and substr("ai_wallet_ledger"."id", 24, 1) = '-'
    and length(replace("ai_wallet_ledger"."id", '-', '')) = 32
    and replace("ai_wallet_ledger"."id", '-', '') not glob '*[^0-9a-f]*'),
	CONSTRAINT "ai_wallet_ledger_delta" CHECK(typeof("ai_wallet_ledger"."gift_delta") = 'integer' and typeof("ai_wallet_ledger"."purchased_delta") = 'integer' and ("ai_wallet_ledger"."gift_delta" != 0 or "ai_wallet_ledger"."purchased_delta" != 0)),
	CONSTRAINT "ai_wallet_ledger_time" CHECK(typeof("ai_wallet_ledger"."created_at") = 'integer' and "ai_wallet_ledger"."created_at" between -8640000000000000 and 8640000000000000)
);
--> statement-breakpoint
CREATE INDEX `ai_wallet_ledger_user_created` ON `ai_wallet_ledger` (`user_id`,`created_at`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `ai_wallet_ledger_user_id_idempotency_key_unique` ON `ai_wallet_ledger` (`user_id`,`idempotency_key`);--> statement-breakpoint
CREATE TABLE `ai_wallet_redemption` (
	`code_id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`units` integer NOT NULL,
	`ledger_id` text NOT NULL,
	`redeemed_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`ledger_id`) REFERENCES `ai_wallet_ledger`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "ai_wallet_redemption_units" CHECK(typeof("ai_wallet_redemption"."units") = 'integer' and "ai_wallet_redemption"."units" > 0),
	CONSTRAINT "ai_wallet_redemption_time" CHECK(typeof("ai_wallet_redemption"."redeemed_at") = 'integer' and "ai_wallet_redemption"."redeemed_at" between -8640000000000000 and 8640000000000000)
);
--> statement-breakpoint
CREATE TABLE `ai_wallet_request` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`idempotency_key` text NOT NULL,
	`input_units` integer NOT NULL,
	`output_limit_units` integer NOT NULL,
	`reserved_gift_units` integer NOT NULL,
	`reserved_purchased_units` integer NOT NULL,
	`charged_gift_units` integer DEFAULT 0 NOT NULL,
	`charged_purchased_units` integer DEFAULT 0 NOT NULL,
	`category` text NOT NULL,
	`state` text DEFAULT 'reserved' NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`finished_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "ai_wallet_request_id" CHECK(typeof("ai_wallet_request"."id") = 'text' and length(cast("ai_wallet_request"."id" as blob)) = 36
    and substr("ai_wallet_request"."id", 9, 1) = '-' and substr("ai_wallet_request"."id", 14, 1) = '-'
    and substr("ai_wallet_request"."id", 19, 1) = '-' and substr("ai_wallet_request"."id", 24, 1) = '-'
    and length(replace("ai_wallet_request"."id", '-', '')) = 32
    and replace("ai_wallet_request"."id", '-', '') not glob '*[^0-9a-f]*'),
	CONSTRAINT "ai_wallet_request_key" CHECK(length("ai_wallet_request"."idempotency_key") between 1 and 128),
	CONSTRAINT "ai_wallet_request_units" CHECK(typeof("ai_wallet_request"."input_units") = 'integer' and "ai_wallet_request"."input_units" >= 0 and typeof("ai_wallet_request"."output_limit_units") = 'integer' and "ai_wallet_request"."output_limit_units" >= 0 and typeof("ai_wallet_request"."reserved_gift_units") = 'integer' and "ai_wallet_request"."reserved_gift_units" >= 0 and typeof("ai_wallet_request"."reserved_purchased_units") = 'integer' and "ai_wallet_request"."reserved_purchased_units" >= 0 and typeof("ai_wallet_request"."charged_gift_units") = 'integer' and "ai_wallet_request"."charged_gift_units" >= 0 and typeof("ai_wallet_request"."charged_purchased_units") = 'integer' and "ai_wallet_request"."charged_purchased_units" >= 0),
	CONSTRAINT "ai_wallet_request_state" CHECK(("ai_wallet_request"."state" = 'reserved' and "ai_wallet_request"."finished_at" is null and "ai_wallet_request"."charged_gift_units" = 0 and "ai_wallet_request"."charged_purchased_units" = 0) or ("ai_wallet_request"."state" in ('settled', 'released') and "ai_wallet_request"."finished_at" is not null)),
	CONSTRAINT "ai_wallet_request_time" CHECK(typeof("ai_wallet_request"."created_at") = 'integer' and "ai_wallet_request"."created_at" between -8640000000000000 and 8640000000000000 and ("ai_wallet_request"."finished_at" is null or typeof("ai_wallet_request"."finished_at") = 'integer' and "ai_wallet_request"."finished_at" between -8640000000000000 and 8640000000000000))
);
--> statement-breakpoint
CREATE INDEX `ai_wallet_request_created` ON `ai_wallet_request` (`user_id`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `ai_wallet_request_user_id_idempotency_key_unique` ON `ai_wallet_request` (`user_id`,`idempotency_key`);