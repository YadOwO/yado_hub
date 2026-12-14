CREATE TABLE "yado_hub"."content_moderation_records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"product" text NOT NULL,
	"kind" text NOT NULL,
	"is_allowed" boolean NOT NULL,
	"risk_level" text NOT NULL,
	"labels" jsonb NOT NULL,
	"request_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "content_moderation_records_kind_check" CHECK ("yado_hub"."content_moderation_records"."kind" in ('avatar', 'name'))
);
--> statement-breakpoint
CREATE INDEX "content_moderation_records_user_idx" ON "yado_hub"."content_moderation_records" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "content_moderation_records_created_idx" ON "yado_hub"."content_moderation_records" USING btree ("created_at");