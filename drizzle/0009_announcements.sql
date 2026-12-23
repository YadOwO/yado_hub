CREATE TABLE "yado_hub"."announcement_receipts" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "yado_hub"."announcement_receipts_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"announcement_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"shown_at" timestamp with time zone DEFAULT now() NOT NULL,
	"action" text,
	"action_at" timestamp with time zone,
	"claimed_at" timestamp with time zone,
	"app_version" text NOT NULL,
	CONSTRAINT "announcement_receipts_announcement_id_user_id_pk" PRIMARY KEY("announcement_id","user_id"),
	CONSTRAINT "announcement_receipts_action_check" CHECK ("yado_hub"."announcement_receipts"."action" is null or "yado_hub"."announcement_receipts"."action" in ('primary', 'dismiss'))
);
--> statement-breakpoint
CREATE TABLE "yado_hub"."announcement_recipients" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "yado_hub"."announcement_recipients_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"announcement_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	CONSTRAINT "announcement_recipients_announcement_id_user_id_pk" PRIMARY KEY("announcement_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "yado_hub"."announcements" (
	"id" uuid PRIMARY KEY NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "yado_hub"."announcements_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"product" text NOT NULL,
	"type" text NOT NULL,
	"texts" jsonb NOT NULL,
	"media" jsonb,
	"action" jsonb,
	"gift" jsonb,
	"min_version" text,
	"audience" text NOT NULL,
	"ends_at" timestamp with time zone,
	"guest_shown_count" integer DEFAULT 0 NOT NULL,
	"guest_primary_count" integer DEFAULT 0 NOT NULL,
	"guest_dismiss_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text NOT NULL,
	"stopped_at" timestamp with time zone,
	"stopped_by" text,
	CONSTRAINT "announcements_type_check" CHECK ("yado_hub"."announcements"."type" in ('feature', 'notice', 'greeting', 'gift')),
	CONSTRAINT "announcements_audience_check" CHECK ("yado_hub"."announcements"."audience" in ('all', 'users')),
	CONSTRAINT "announcements_gift_check" CHECK ("yado_hub"."announcements"."type" <> 'gift' or "yado_hub"."announcements"."gift" is not null)
);
--> statement-breakpoint
ALTER TABLE "yado_hub"."announcement_receipts" ADD CONSTRAINT "announcement_receipts_announcement_id_announcements_id_fk" FOREIGN KEY ("announcement_id") REFERENCES "yado_hub"."announcements"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "yado_hub"."announcement_recipients" ADD CONSTRAINT "announcement_recipients_announcement_id_announcements_id_fk" FOREIGN KEY ("announcement_id") REFERENCES "yado_hub"."announcements"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "announcement_receipts_user_idx" ON "yado_hub"."announcement_receipts" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "announcement_receipts_page_idx" ON "yado_hub"."announcement_receipts" USING btree ("announcement_id","seq");--> statement-breakpoint
CREATE INDEX "announcement_recipients_user_idx" ON "yado_hub"."announcement_recipients" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "announcements_seq_uniq" ON "yado_hub"."announcements" USING btree ("seq");--> statement-breakpoint
CREATE INDEX "announcements_product_created_idx" ON "yado_hub"."announcements" USING btree ("product","created_at");