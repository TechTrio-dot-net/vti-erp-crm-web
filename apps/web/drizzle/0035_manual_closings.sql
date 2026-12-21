-- Business Reports: closings recorded by hand (WhatsApp chats, offline meetings). Additive only.
CREATE TABLE "manual_closings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"amount" numeric(14, 2) NOT NULL,
	"closed_at" timestamp with time zone NOT NULL,
	"channel" text DEFAULT 'other' NOT NULL,
	"client_name" text NOT NULL,
	"company_name" text,
	"contact_number" text,
	"service_id" uuid,
	"remarks" text,
	"payment_status" text,
	"status" text DEFAULT 'active' NOT NULL,
	"cancelled_at" timestamp with time zone,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "manual_closings" ADD CONSTRAINT "manual_closings_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manual_closings" ADD CONSTRAINT "manual_closings_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manual_closings" ADD CONSTRAINT "manual_closings_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manual_closings" ADD CONSTRAINT "manual_closings_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "manual_closings_owner_id_closed_at_index" ON "manual_closings" USING btree ("owner_id","closed_at");--> statement-breakpoint
CREATE INDEX "manual_closings_closed_at_index" ON "manual_closings" USING btree ("closed_at");