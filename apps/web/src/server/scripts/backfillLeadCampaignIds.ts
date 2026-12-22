/**
 * Fills leads.meta_campaign_id and leads.meta_ad_id for leads imported before those columns existed,
 * from the ids already stored on each lead's own lead_imports row (the Meta sheet writes them
 * prefixed, as "c:1202518…" and "ag:1202518…"). Exact, not guessed: a lead with no import row, or
 * whose row has no id, is left null.
 *
 * Run once per database: `pnpm tsx src/server/scripts/backfillLeadCampaignIds.ts [--apply]`
 * Without --apply it only reports what it would change.
 */
import '../env';
import { sql } from 'drizzle-orm';
import { db, pool } from '../db/index';

const apply = process.argv.includes('--apply');

/** The sheet prefixes ids ("c:120…"); strip it and keep only a bare Meta id */
const bare = (key: string) => sql`nullif(regexp_replace(i.raw->>${key}, '^[a-z]{1,2}:', ''), '')`;
const isId = (key: string) => sql`regexp_replace(i.raw->>${key}, '^[a-z]{1,2}:', '') ~ '^[0-9]+$'`;

/** Each lead missing its ids, with the ids from its earliest import row that has them */
const candidates = sql`
  SELECT l.id,
    (SELECT ${bare('campaign_id')} FROM lead_imports i WHERE i.lead_id = l.id AND ${isId('campaign_id')} ORDER BY i.received_at LIMIT 1) AS campaign_id,
    (SELECT ${bare('ad_id')} FROM lead_imports i WHERE i.lead_id = l.id AND ${isId('ad_id')} ORDER BY i.received_at LIMIT 1) AS ad_id
  FROM leads l WHERE l.meta_campaign_id IS NULL OR l.meta_ad_id IS NULL`;

async function main() {
  const { rows: counts } = await db.execute<{ campaigns: number; ads: number; distinctCampaigns: number }>(sql`
    SELECT count(*) FILTER (WHERE c.campaign_id IS NOT NULL)::int AS campaigns,
      count(*) FILTER (WHERE c.ad_id IS NOT NULL)::int AS ads,
      count(DISTINCT c.campaign_id)::int AS "distinctCampaigns"
    FROM (${candidates}) c`);
  const { campaigns, ads, distinctCampaigns } = counts[0];
  console.log(`${campaigns} lead(s) can get a campaign id (${distinctCampaigns} campaigns); ${ads} can get an ad id.`);
  if (!apply) {
    console.log('Dry run — pass --apply to write.');
    return;
  }

  const result = await db.execute(sql`
    UPDATE leads l
    SET meta_campaign_id = coalesce(l.meta_campaign_id, c.campaign_id), meta_ad_id = coalesce(l.meta_ad_id, c.ad_id)
    FROM (${candidates}) c
    WHERE c.id = l.id AND (c.campaign_id IS NOT NULL OR c.ad_id IS NOT NULL)`);
  console.log(`Updated ${result.rowCount ?? 0} lead(s).`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
