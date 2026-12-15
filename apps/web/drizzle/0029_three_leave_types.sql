-- Three leave types: Privilege Leave 15, Casual Leave 7, Sick Leave 7 a year. Leave someone takes without an
-- approved application counts as unpaid (worked out from attendance, nothing stored), so the Unpaid, Emergency
-- and Other types go. Safe to run more than once.

-- Paid Leave becomes Privilege Leave (keeping any history that points at it)
UPDATE "leave_types" SET "code" = 'PRIVILEGE', "name" = 'Privilege Leave', "updated_at" = now()
WHERE "code" = 'PAID' AND NOT EXISTS (SELECT 1 FROM "leave_types" WHERE "code" = 'PRIVILEGE');--> statement-breakpoint
INSERT INTO "leave_types" ("code", "name", "is_paid", "annual_quota", "allow_half_day", "sort_order")
VALUES ('PRIVILEGE', 'Privilege Leave', true, 15, true, 1)
ON CONFLICT ("code") DO NOTHING;--> statement-breakpoint

UPDATE "leave_types" SET "name" = 'Privilege Leave', "is_paid" = true, "annual_quota" = 15, "active" = true, "sort_order" = 1, "updated_at" = now() WHERE "code" = 'PRIVILEGE';--> statement-breakpoint
UPDATE "leave_types" SET "name" = 'Casual Leave', "is_paid" = true, "annual_quota" = 7, "active" = true, "sort_order" = 2, "updated_at" = now() WHERE "code" = 'CASUAL';--> statement-breakpoint
UPDATE "leave_types" SET "name" = 'Sick Leave', "is_paid" = true, "annual_quota" = 7, "active" = true, "sort_order" = 3, "updated_at" = now() WHERE "code" = 'SICK';--> statement-breakpoint

-- The other types: removed when nothing refers to them, otherwise switched off so old applications still read right
DELETE FROM "leave_balances" b USING "leave_types" t
WHERE b."leave_type_id" = t."id" AND t."code" IN ('PAID', 'UNPAID', 'EMERGENCY', 'OTHER')
  AND NOT EXISTS (SELECT 1 FROM "leave_applications" a WHERE a."leave_type_id" = t."id");--> statement-breakpoint
DELETE FROM "leave_types" t
WHERE t."code" IN ('PAID', 'UNPAID', 'EMERGENCY', 'OTHER')
  AND NOT EXISTS (SELECT 1 FROM "leave_applications" a WHERE a."leave_type_id" = t."id")
  AND NOT EXISTS (SELECT 1 FROM "leave_balances" b WHERE b."leave_type_id" = t."id");--> statement-breakpoint
UPDATE "leave_types" SET "active" = false, "updated_at" = now() WHERE "code" IN ('PAID', 'UNPAID', 'EMERGENCY', 'OTHER');
