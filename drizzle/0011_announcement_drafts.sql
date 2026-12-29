CREATE TABLE "yado_hub"."announcement_drafts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"product" text NOT NULL,
	"content" jsonb NOT NULL,
	"created_by" text NOT NULL,
	"updated_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "announcement_drafts_product_updated_idx" ON "yado_hub"."announcement_drafts" USING btree ("product","updated_at");