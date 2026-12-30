CREATE TABLE "yado_hub"."app_skins" (
	"product" text PRIMARY KEY NOT NULL,
	"skin" text,
	"last_day" date,
	"updated_by" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
