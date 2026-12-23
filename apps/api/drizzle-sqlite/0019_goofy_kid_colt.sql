CREATE TABLE `ai_purchase_code` (
	`id` text PRIMARY KEY NOT NULL,
	`digest` text NOT NULL,
	`suffix` text NOT NULL,
	`units` integer NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`expires_at` integer,
	`disabled_at` integer,
	CONSTRAINT "ai_purchase_code_id" CHECK(typeof("ai_purchase_code"."id") = 'text' and length(cast("ai_purchase_code"."id" as blob)) = 36
    and substr("ai_purchase_code"."id", 9, 1) = '-' and substr("ai_purchase_code"."id", 14, 1) = '-'
    and substr("ai_purchase_code"."id", 19, 1) = '-' and substr("ai_purchase_code"."id", 24, 1) = '-'
    and length(replace("ai_purchase_code"."id", '-', '')) = 32
    and replace("ai_purchase_code"."id", '-', '') not glob '*[^0-9a-f]*'),
	CONSTRAINT "ai_purchase_code_units" CHECK(typeof("ai_purchase_code"."units") = 'integer' and "ai_purchase_code"."units" between 500 and 500000000 and "ai_purchase_code"."units" % 500 = 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ai_purchase_code_digest_unique` ON `ai_purchase_code` (`digest`);