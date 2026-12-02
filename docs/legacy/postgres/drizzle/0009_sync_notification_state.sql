CREATE TABLE "sync_notification_state" (
	"user_id" text PRIMARY KEY NOT NULL,
	"version" bigint NOT NULL,
	"changed_at" timestamp (3) with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "sync_notification_version_positive" CHECK ("sync_notification_state"."version" > 0),
	CONSTRAINT "sync_notification_time_finite" CHECK (isfinite("sync_notification_state"."changed_at"))
);
--> statement-breakpoint
ALTER TABLE "sync_notification_state" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "sync_notification_state" ADD CONSTRAINT "sync_notification_state_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;