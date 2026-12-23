CREATE TABLE `vector_provider_usage` (
	`month` text NOT NULL,
	`provider_id` text NOT NULL,
	`name` text NOT NULL,
	`calls` integer NOT NULL,
	`tests` integer NOT NULL,
	`failed` integer NOT NULL,
	`cancelled` integer NOT NULL,
	`input_characters` integer NOT NULL,
	`latency_ms` integer NOT NULL,
	`cost_fen` integer,
	`revision` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`month`, `provider_id`),
	CONSTRAINT "vector_usage_provider" CHECK(typeof("vector_provider_usage"."provider_id") = 'text' and length(cast("vector_provider_usage"."provider_id" as blob)) = 36
    and substr("vector_provider_usage"."provider_id", 9, 1) = '-' and substr("vector_provider_usage"."provider_id", 14, 1) = '-'
    and substr("vector_provider_usage"."provider_id", 19, 1) = '-' and substr("vector_provider_usage"."provider_id", 24, 1) = '-'
    and length(replace("vector_provider_usage"."provider_id", '-', '')) = 32
    and replace("vector_provider_usage"."provider_id", '-', '') not glob '*[^0-9a-f]*'),
	CONSTRAINT "vector_usage_cost" CHECK("vector_provider_usage"."cost_fen" is null or (typeof("vector_provider_usage"."cost_fen")='integer' and "vector_provider_usage"."cost_fen" between 0 and 99999999999))
);
--> statement-breakpoint
DROP TABLE `ai_ledger`;--> statement-breakpoint
DROP TABLE `ai_request`;--> statement-breakpoint
DROP TABLE `vector_request`;--> statement-breakpoint
DROP TABLE `ai_period`;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_vector_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`revision` integer NOT NULL,
	CONSTRAINT "vector_settings_singleton" CHECK("__new_vector_settings"."id" = 1),
	CONSTRAINT "vector_settings_revision" CHECK(typeof("__new_vector_settings"."revision") = 'integer' and "__new_vector_settings"."revision" > 0)
);
--> statement-breakpoint
INSERT INTO `__new_vector_settings`("id", "revision") SELECT "id", "revision" FROM `vector_settings`;--> statement-breakpoint
DROP TABLE `vector_settings`;--> statement-breakpoint
ALTER TABLE `__new_vector_settings` RENAME TO `vector_settings`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE TABLE `__new_vector_provider` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`base_url` text NOT NULL,
	`model` text DEFAULT 'Qwen3-Embedding-8B' NOT NULL,
	`encrypted_api_key` text NOT NULL,
	`priority` integer NOT NULL,
	`timeout_ms` integer DEFAULT 8000 NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`paused` integer DEFAULT false NOT NULL,
	`cooldown_until` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT "vector_provider_id" CHECK(typeof("__new_vector_provider"."id") = 'text' and length(cast("__new_vector_provider"."id" as blob)) = 36
    and substr("__new_vector_provider"."id", 9, 1) = '-' and substr("__new_vector_provider"."id", 14, 1) = '-'
    and substr("__new_vector_provider"."id", 19, 1) = '-' and substr("__new_vector_provider"."id", 24, 1) = '-'
    and length(replace("__new_vector_provider"."id", '-', '')) = 32
    and replace("__new_vector_provider"."id", '-', '') not glob '*[^0-9a-f]*'),
	CONSTRAINT "vector_provider_url" CHECK("__new_vector_provider"."base_url" glob 'https://*'),
	CONSTRAINT "vector_provider_priority" CHECK("__new_vector_provider"."priority" >= 1 and "__new_vector_provider"."priority" <= 1000),
	CONSTRAINT "vector_provider_timeout" CHECK("__new_vector_provider"."timeout_ms" between 1000 and 30000),
	CONSTRAINT "vector_provider_enabled" CHECK("__new_vector_provider"."enabled" in (0,1)),
	CONSTRAINT "vector_provider_paused" CHECK("__new_vector_provider"."paused" in (0,1))
);
--> statement-breakpoint
INSERT INTO `__new_vector_provider`("id", "name", "base_url", "model", "encrypted_api_key", "priority", "timeout_ms", "enabled", "paused", "cooldown_until", "created_at", "updated_at") SELECT "id", "name", "base_url", "model", "encrypted_api_key", "priority", "timeout_ms", "enabled", 0, "cooldown_until", "created_at", "updated_at" FROM `vector_provider`;--> statement-breakpoint
DROP TABLE `vector_provider`;--> statement-breakpoint
ALTER TABLE `__new_vector_provider` RENAME TO `vector_provider`;--> statement-breakpoint
CREATE UNIQUE INDEX `vector_provider_priority_unique` ON `vector_provider` (`priority`);--> statement-breakpoint
CREATE UNIQUE INDEX `vector_provider_base_url_unique` ON `vector_provider` (`base_url`);--> statement-breakpoint
CREATE INDEX `ai_wallet_request_active` ON `ai_wallet_request` (`created_at`) WHERE "ai_wallet_request"."state" = 'reserved';--> statement-breakpoint
CREATE INDEX `ai_wallet_request_active_user` ON `ai_wallet_request` (`user_id`,`category`) WHERE "ai_wallet_request"."state" = 'reserved';--> statement-breakpoint
CREATE INDEX `ai_wallet_request_month` ON `ai_wallet_request` (`created_at`,`category`);--> statement-breakpoint
ALTER TABLE `ai_settings` DROP COLUMN `input_rate`;--> statement-breakpoint
ALTER TABLE `ai_settings` DROP COLUMN `output_rate`;