-- Store mobile numbers in international format (+919864176066) instead of 919864176066 / 09864176066 / 9864176066.
-- Only plain numbers are touched (digits with optional spaces, brackets, dots or dashes); anything else is left as it is.
UPDATE "leads" SET "phone" = CASE
    WHEN btrim("phone") LIKE '+%' THEN '+' || regexp_replace("phone", '[^0-9]', '', 'g')
    WHEN regexp_replace("phone", '[^0-9]', '', 'g') ~ '^0?[0-9]{10}$' THEN '+91' || right(regexp_replace("phone", '[^0-9]', '', 'g'), 10)
    ELSE '+' || regexp_replace("phone", '[^0-9]', '', 'g')
  END
WHERE "phone" ~ '^\s*\+?[0-9][0-9\s().-]*$'
  AND "phone" <> '+' || regexp_replace("phone", '[^0-9]', '', 'g')
  AND (
    (btrim("phone") LIKE '+%' AND length(regexp_replace("phone", '[^0-9]', '', 'g')) BETWEEN 10 AND 15)
    OR regexp_replace("phone", '[^0-9]', '', 'g') ~ '^(0?[0-9]{10}|91[0-9]{10})$'
  );
--> statement-breakpoint
UPDATE "clients" SET "phone" = CASE
    WHEN btrim("phone") LIKE '+%' THEN '+' || regexp_replace("phone", '[^0-9]', '', 'g')
    WHEN regexp_replace("phone", '[^0-9]', '', 'g') ~ '^0?[0-9]{10}$' THEN '+91' || right(regexp_replace("phone", '[^0-9]', '', 'g'), 10)
    ELSE '+' || regexp_replace("phone", '[^0-9]', '', 'g')
  END
WHERE "phone" ~ '^\s*\+?[0-9][0-9\s().-]*$'
  AND "phone" <> '+' || regexp_replace("phone", '[^0-9]', '', 'g')
  AND (
    (btrim("phone") LIKE '+%' AND length(regexp_replace("phone", '[^0-9]', '', 'g')) BETWEEN 10 AND 15)
    OR regexp_replace("phone", '[^0-9]', '', 'g') ~ '^(0?[0-9]{10}|91[0-9]{10})$'
  );
