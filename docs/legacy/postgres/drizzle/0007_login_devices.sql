CREATE TABLE "login_device" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"credential_hash" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"last_logged_in_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "login_device_credential_hash_unique" UNIQUE("credential_hash"),
	CONSTRAINT "login_device_id_user_unique" UNIQUE("id","user_id"),
	CONSTRAINT "login_device_credential_shape" CHECK ("login_device"."credential_hash" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "login_device_time_shape" CHECK (isfinite("login_device"."created_at") AND isfinite("login_device"."last_logged_in_at") AND "login_device"."last_logged_in_at" >= "login_device"."created_at")
);
--> statement-breakpoint
ALTER TABLE "login_device" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "device_id" uuid;--> statement-breakpoint
ALTER TABLE "login_device" ADD CONSTRAINT "login_device_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "login_device_user_login_idx" ON "login_device" USING btree ("user_id","last_logged_in_at" DESC NULLS LAST,"id");--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_device_user_fk" FOREIGN KEY ("device_id","user_id") REFERENCES "public"."login_device"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "session_user_device_expiry_idx" ON "session" USING btree ("user_id","device_id","expires_at");