CREATE TYPE "public"."membership_plan" AS ENUM('pro', 'max', 'lifetime');--> statement-breakpoint
CREATE TABLE "membership" (
	"user_id" text NOT NULL,
	"plan" "membership_plan" NOT NULL,
	"expires_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "membership_user_id_plan_pk" PRIMARY KEY("user_id","plan"),
	CONSTRAINT "membership_expiry_shape" CHECK (("membership"."plan" = 'lifetime' AND "membership"."expires_at" IS NULL) OR ("membership"."plan" IN ('pro', 'max') AND "membership"."expires_at" IS NOT NULL AND isfinite("membership"."expires_at"))),
	CONSTRAINT "membership_time_shape" CHECK (isfinite("membership"."created_at") AND isfinite("membership"."updated_at") AND "membership"."updated_at" >= "membership"."created_at")
);
--> statement-breakpoint
ALTER TABLE "membership" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "membership_point_grant" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"code_id" uuid NOT NULL,
	"points" integer NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "membership_point_grant_user_id_unique" UNIQUE("user_id"),
	CONSTRAINT "membership_point_grant_code_id_unique" UNIQUE("code_id"),
	CONSTRAINT "membership_point_grant_value" CHECK ("membership_point_grant"."points" BETWEEN 1 AND 1000000 AND isfinite("membership_point_grant"."created_at"))
);
--> statement-breakpoint
ALTER TABLE "membership_point_grant" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "redemption_code" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"batch_id" uuid NOT NULL,
	"code_hash" text NOT NULL,
	"code_suffix" text NOT NULL,
	"plan" "membership_plan" NOT NULL,
	"duration_days" integer,
	"gift_points" integer,
	"expires_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"created_by_user_id" text NOT NULL,
	"disabled_at" timestamp (3) with time zone,
	"disabled_by_user_id" text,
	"disable_reason" text,
	"redeemed_at" timestamp (3) with time zone,
	"redeemed_by_user_id" text,
	"redeemed_expires_at" timestamp (3) with time zone,
	CONSTRAINT "redemption_code_code_hash_unique" UNIQUE("code_hash"),
	CONSTRAINT "redemption_code_secret_shape" CHECK ("redemption_code"."code_hash" ~ '^[a-f0-9]{64}$' AND "redemption_code"."code_suffix" ~ '^[A-F0-9]{4}$'),
	CONSTRAINT "redemption_code_benefit_shape" CHECK (("redemption_code"."plan" IN ('pro', 'max') AND "redemption_code"."duration_days" IS NOT NULL AND "redemption_code"."duration_days" BETWEEN 1 AND 3650 AND "redemption_code"."gift_points" IS NULL) OR ("redemption_code"."plan" = 'lifetime' AND "redemption_code"."duration_days" IS NULL AND "redemption_code"."gift_points" IS NOT NULL AND "redemption_code"."gift_points" BETWEEN 1 AND 1000000)),
	CONSTRAINT "redemption_code_disable_shape" CHECK (("redemption_code"."disabled_at" IS NULL AND "redemption_code"."disabled_by_user_id" IS NULL AND "redemption_code"."disable_reason" IS NULL) OR ("redemption_code"."disabled_at" IS NOT NULL AND "redemption_code"."disabled_by_user_id" IS NOT NULL AND "redemption_code"."disable_reason" IS NOT NULL AND length(btrim("redemption_code"."disable_reason")) BETWEEN 1 AND 500 AND "redemption_code"."redeemed_at" IS NULL)),
	CONSTRAINT "redemption_code_redeem_shape" CHECK (("redemption_code"."redeemed_at" IS NULL AND "redemption_code"."redeemed_by_user_id" IS NULL AND "redemption_code"."redeemed_expires_at" IS NULL) OR ("redemption_code"."redeemed_at" IS NOT NULL AND "redemption_code"."redeemed_by_user_id" IS NOT NULL AND "redemption_code"."disabled_at" IS NULL AND (("redemption_code"."plan" = 'lifetime' AND "redemption_code"."redeemed_expires_at" IS NULL) OR ("redemption_code"."plan" IN ('pro', 'max') AND "redemption_code"."redeemed_expires_at" IS NOT NULL AND isfinite("redemption_code"."redeemed_expires_at"))))),
	CONSTRAINT "redemption_code_time_shape" CHECK (isfinite("redemption_code"."created_at") AND ("redemption_code"."expires_at" IS NULL OR isfinite("redemption_code"."expires_at")) AND ("redemption_code"."disabled_at" IS NULL OR (isfinite("redemption_code"."disabled_at") AND "redemption_code"."disabled_at" >= "redemption_code"."created_at")) AND ("redemption_code"."redeemed_at" IS NULL OR (isfinite("redemption_code"."redeemed_at") AND "redemption_code"."redeemed_at" >= "redemption_code"."created_at")))
);
--> statement-breakpoint
ALTER TABLE "redemption_code" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "membership" ADD CONSTRAINT "membership_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "membership_point_grant" ADD CONSTRAINT "membership_point_grant_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "membership_point_grant" ADD CONSTRAINT "membership_point_grant_code_id_redemption_code_id_fk" FOREIGN KEY ("code_id") REFERENCES "public"."redemption_code"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "redemption_code" ADD CONSTRAINT "redemption_code_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "redemption_code" ADD CONSTRAINT "redemption_code_disabled_by_user_id_user_id_fk" FOREIGN KEY ("disabled_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "redemption_code" ADD CONSTRAINT "redemption_code_redeemed_by_user_id_user_id_fk" FOREIGN KEY ("redeemed_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "redemption_code_created_idx" ON "redemption_code" USING btree ("created_at" DESC NULLS LAST,"id");--> statement-breakpoint
CREATE INDEX "redemption_code_batch_idx" ON "redemption_code" USING btree ("batch_id");