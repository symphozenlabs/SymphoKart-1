CREATE TABLE "whatsapp_drafts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"store_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"status" text DEFAULT 'collecting' NOT NULL,
	"language" text DEFAULT 'en' NOT NULL,
	"fields" jsonb NOT NULL,
	"photos" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"product_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "whatsapp_drafts_store_id_key" UNIQUE("store_id","id"),
	CONSTRAINT "whatsapp_drafts_status_check" CHECK ("whatsapp_drafts"."status" in ('collecting', 'asking', 'review', 'owner', 'published', 'declined', 'cancelled')),
	CONSTRAINT "whatsapp_drafts_language_check" CHECK ("whatsapp_drafts"."language" in ('en', 'ta', 'tanglish'))
);
--> statement-breakpoint
CREATE TABLE "whatsapp_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"store_id" uuid NOT NULL,
	"merchant_user_id" uuid NOT NULL,
	"direction" text NOT NULL,
	"kind" text DEFAULT 'text' NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"media_key" text,
	"duration_sec" integer,
	"draft_id" uuid,
	"buttons" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "whatsapp_messages_direction_check" CHECK ("whatsapp_messages"."direction" in ('in', 'out')),
	CONSTRAINT "whatsapp_messages_kind_check" CHECK ("whatsapp_messages"."kind" in ('text', 'image', 'audio'))
);
--> statement-breakpoint
ALTER TABLE "ai_usage" ADD COLUMN "chat_messages" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "whatsapp_drafts" ADD CONSTRAINT "whatsapp_drafts_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_drafts" ADD CONSTRAINT "whatsapp_drafts_user_fk" FOREIGN KEY ("store_id","created_by") REFERENCES "public"."merchant_users"("store_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_messages" ADD CONSTRAINT "whatsapp_messages_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_messages" ADD CONSTRAINT "whatsapp_messages_user_fk" FOREIGN KEY ("store_id","merchant_user_id") REFERENCES "public"."merchant_users"("store_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_drafts_one_open_key" ON "whatsapp_drafts" USING btree ("store_id","created_by") WHERE "whatsapp_drafts"."status" in ('collecting', 'asking', 'review');--> statement-breakpoint
CREATE INDEX "whatsapp_drafts_store_status_idx" ON "whatsapp_drafts" USING btree ("store_id","status");--> statement-breakpoint
CREATE INDEX "whatsapp_messages_chat_idx" ON "whatsapp_messages" USING btree ("store_id","merchant_user_id","created_at");--> statement-breakpoint
ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_chat_messages_check" CHECK ("ai_usage"."chat_messages" >= 0);