CREATE TABLE "quick_rec_cache" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"normalized_key" text NOT NULL,
	"input_title" text NOT NULL,
	"result" text NOT NULL,
	"pick_title" text,
	"pick_type" "media_type",
	"pick_year" integer,
	"why" text,
	"media_cache_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "quick_rec_cache" ADD CONSTRAINT "quick_rec_cache_media_cache_id_media_cache_id_fk" FOREIGN KEY ("media_cache_id") REFERENCES "public"."media_cache"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "quick_rec_cache_normalized_key_uniq" ON "quick_rec_cache" USING btree ("normalized_key");--> statement-breakpoint
CREATE INDEX "quick_rec_cache_created_at_idx" ON "quick_rec_cache" USING btree ("created_at");