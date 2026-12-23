CREATE TABLE `ai_provider_usage` (
	`month` text NOT NULL,
	`provider_id` text NOT NULL,
	`name` text NOT NULL,
	`calls` integer NOT NULL,
	`tests` integer NOT NULL,
	`failed` integer NOT NULL,
	`cancelled` integer NOT NULL,
	`input_characters` integer NOT NULL,
	`output_characters` integer NOT NULL,
	`first_text_count` integer NOT NULL,
	`first_text_ms` integer NOT NULL,
	`latency_ms` integer NOT NULL,
	`cost_fen` integer,
	`revision` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`month`, `provider_id`),
	CONSTRAINT "ai_usage_provider" CHECK(typeof("ai_provider_usage"."provider_id") = 'text' and length(cast("ai_provider_usage"."provider_id" as blob)) = 36
    and substr("ai_provider_usage"."provider_id", 9, 1) = '-' and substr("ai_provider_usage"."provider_id", 14, 1) = '-'
    and substr("ai_provider_usage"."provider_id", 19, 1) = '-' and substr("ai_provider_usage"."provider_id", 24, 1) = '-'
    and length(replace("ai_provider_usage"."provider_id", '-', '')) = 32
    and replace("ai_provider_usage"."provider_id", '-', '') not glob '*[^0-9a-f]*'),
	CONSTRAINT "ai_usage_cost" CHECK("ai_provider_usage"."cost_fen" is null or (typeof("ai_provider_usage"."cost_fen")='integer' and "ai_provider_usage"."cost_fen" between 0 and 99999999999))
);
--> statement-breakpoint
CREATE INDEX `ai_request_created` ON `ai_request` (`created_at`);