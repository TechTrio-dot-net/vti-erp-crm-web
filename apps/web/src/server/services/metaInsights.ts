/**
 * What Meta Ads delivered and charged, pulled from the Insights API into ad_insights.
 *
 * Meta keeps revising the last few days as attribution settles, so every run re-pulls a window
 * (META_INSIGHTS_LOOKBACK_DAYS, 7 by default) and overwrites rows by (date, adId) rather than
 * appending. That makes the job safe to run as often as you like.
 *
 * Needs META_ACCESS_TOKEN (with ads_read) and META_AD_ACCOUNT_ID (act_…).
 */
import { sql } from 'drizzle-orm';
import { db } from '../db/index';
import { adInsights } from '../db/schema';
import { graphGet } from './leadSources';
import { APP_TIMEZONE } from '../lib/crm';

const LOOKBACK_DAYS = Number(process.env.META_INSIGHTS_LOOKBACK_DAYS) || 7;
/** Meta counts a lead under either action type depending on how the form is wired */
const LEAD_ACTIONS = new Set(['lead', 'onsite_conversion.lead_grouped', 'offsite_conversion.fb_pixel_lead']);
const FIELDS = [
  'campaign_id', 'campaign_name', 'adset_id', 'adset_name', 'ad_id', 'ad_name',
  'spend', 'impressions', 'reach', 'clicks', 'actions', 'account_currency',
].join(',');

export const metaAdsConfigured = () => !!(process.env.META_ACCESS_TOKEN && process.env.META_AD_ACCOUNT_ID);

/** act_123… — Meta rejects the bare number, so add the prefix when it is missing */
function accountId(): string {
  const raw = (process.env.META_AD_ACCOUNT_ID ?? '').trim();
  return raw.startsWith('act_') ? raw : `act_${raw}`;
}

const localDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: APP_TIMEZONE }).format(d);

type InsightRow = {
  date_start: string;
  campaign_id?: string;
  campaign_name?: string;
  adset_id?: string;
  adset_name?: string;
  ad_id?: string;
  ad_name?: string;
  spend?: string;
  impressions?: string;
  reach?: string;
  clicks?: string;
  account_currency?: string;
  actions?: Array<{ action_type: string; value: string }>;
};

const num = (v: string | undefined) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** Meta reports several overlapping lead action types; take the largest rather than summing them */
function leadCount(row: InsightRow): number {
  const counts = (row.actions ?? []).filter((a) => LEAD_ACTIONS.has(a.action_type)).map((a) => num(a.value));
  return counts.length ? Math.max(...counts) : 0;
}

export async function syncMetaInsights(opts: { from?: string; to?: string } = {}) {
  if (!metaAdsConfigured()) {
    return { skipped: 'META_ACCESS_TOKEN and META_AD_ACCOUNT_ID are not both set' as const, rows: 0 };
  }
  const until = opts.to ?? localDay(new Date());
  const since = opts.from ?? localDay(new Date(Date.now() - LOOKBACK_DAYS * 86_400_000));
  const account = accountId();
  const timeRange = encodeURIComponent(JSON.stringify({ since, until }));

  const rows: InsightRow[] = [];
  let next: string | undefined =
    `${account}/insights?level=ad&time_increment=1&time_range=${timeRange}&fields=${FIELDS}&limit=500`;
  // Bounded so a runaway paging cursor can never loop forever
  for (let page = 0; next && page < 100; page++) {
    const data: { data: InsightRow[]; paging?: { next?: string } } = await graphGet(next);
    rows.push(...data.data);
    next = data.paging?.next;
  }

  const values = rows
    .filter((r) => r.ad_id && r.date_start)
    .map((r) => ({
      date: r.date_start,
      accountId: account,
      campaignId: r.campaign_id ?? '',
      campaignName: r.campaign_name ?? '(no campaign)',
      adsetId: r.adset_id ?? null,
      adsetName: r.adset_name ?? null,
      adId: r.ad_id!,
      adName: r.ad_name ?? null,
      spend: num(r.spend),
      impressions: num(r.impressions),
      reach: num(r.reach),
      clicks: num(r.clicks),
      leads: leadCount(r),
      currency: r.account_currency ?? null,
      syncedAt: new Date(),
    }));

  // One statement per chunk; the unique (date, adId) index turns a re-pull into an overwrite
  for (let i = 0; i < values.length; i += 500) {
    await db
      .insert(adInsights)
      .values(values.slice(i, i + 500))
      .onConflictDoUpdate({
        target: [adInsights.date, adInsights.adId],
        set: {
          campaignId: sql`excluded.campaign_id`,
          campaignName: sql`excluded.campaign_name`,
          adsetId: sql`excluded.adset_id`,
          adsetName: sql`excluded.adset_name`,
          adName: sql`excluded.ad_name`,
          spend: sql`excluded.spend`,
          impressions: sql`excluded.impressions`,
          reach: sql`excluded.reach`,
          clicks: sql`excluded.clicks`,
          leads: sql`excluded.leads`,
          currency: sql`excluded.currency`,
          syncedAt: sql`excluded.synced_at`,
        },
      });
  }
  return { range: { from: since, to: until }, rows: values.length };
}

export type MetaCampaign = {
  id: string;
  name: string;
  status: string;
  effective_status: string;
  daily_budget?: string;
  lifetime_budget?: string;
  start_time?: string;
  stop_time?: string;
};

/** Campaigns as they stand right now (status and budget), straight from Meta — not stored */
export async function fetchMetaCampaigns(): Promise<MetaCampaign[]> {
  if (!metaAdsConfigured()) return [];
  const fields = 'id,name,status,effective_status,daily_budget,lifetime_budget,start_time,stop_time';
  const data = await graphGet<{ data: MetaCampaign[] }>(`${accountId()}/campaigns?fields=${fields}&limit=200`);
  return data.data ?? [];
}
