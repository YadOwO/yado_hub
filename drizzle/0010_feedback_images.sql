CREATE TABLE "yado_hub"."feedback_images" (
	"id" uuid PRIMARY KEY NOT NULL,
	"product" text NOT NULL,
	"user_id" text NOT NULL,
	"message_id" uuid,
	"position" integer DEFAULT 0 NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"data" "bytea",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "yado_hub"."feedback_images" ADD CONSTRAINT "feedback_images_message_id_feedback_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "yado_hub"."feedback_messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "feedback_images_message_idx" ON "yado_hub"."feedback_images" USING btree ("message_id","position");--> statement-breakpoint
CREATE INDEX "feedback_images_user_idx" ON "yado_hub"."feedback_images" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "feedback_images_created_idx" ON "yado_hub"."feedback_images" USING btree ("created_at");