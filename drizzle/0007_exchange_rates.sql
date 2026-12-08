CREATE TABLE "yado_hub"."exchange_rate_snapshots" (
	"base" text NOT NULL,
	"date" date NOT NULL,
	"rates" jsonb NOT NULL,
	"source" text NOT NULL,
	"fetched_at" timestamp with time zone NOT NULL,
	CONSTRAINT "exchange_rate_snapshots_base_date_pk" PRIMARY KEY("base","date"),
	CONSTRAINT "exchange_rate_snapshots_source_check" CHECK ("yado_hub"."exchange_rate_snapshots"."source" in ('frankfurter', 'mirror'))
);
