CREATE TABLE `sync_notification_state` (
	`user_id` text PRIMARY KEY NOT NULL,
	`version` text NOT NULL,
	`changed_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "sync_version_positive_int64" CHECK(typeof("sync_notification_state"."version") = 'text' and length("sync_notification_state"."version") between 1 and 19 and length(cast("sync_notification_state"."version" as blob)) = length("sync_notification_state"."version") and substr("sync_notification_state"."version", 1, 1) between '1' and '9' and "sync_notification_state"."version" not glob '*[^0-9]*' and (length("sync_notification_state"."version") < 19 or "sync_notification_state"."version" <= '9223372036854775807')),
	CONSTRAINT "sync_changed_at_valid" CHECK(typeof("sync_notification_state"."changed_at") = 'integer' and "sync_notification_state"."changed_at" between -8640000000000000 and 8640000000000000 and "sync_notification_state"."changed_at" between -62167219200000 and 253402300799999)
);
