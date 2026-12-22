"use client";

import { Fragment, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ChevronDown, ChevronRight, Megaphone, RefreshCw, Target, Wallet } from "lucide-react";
import { api } from "@/lib/api";
import { compactInr, fmtDateTime } from "@/lib/crm";
import { Button } from "@/components/ui/button";
import { AdminOnly, DateRangeFilter, ErrorState, FilterBar, LoadingBlock, PageHeader, StatCard, lastDays } from "@/components/crm/ui";

type Row = {
  campaign: string;
  campaignId: string | null;
  spend: number; impressions: number; clicks: number; reach: number;
  metaLeads: number; currency: string | null;
  leads: number; interested: number; won: number; lost: number; revenue: number;
  hot: number; medium: number; cold: number;
};
type Day = { date: string; spend: number; impressions: number; clicks: number; leads: number; interested: number; won: number };
type Report = { range: { from: string; to: string }; rows: Row[]; daily: Day[]; spendConnected: boolean; lastSyncedAt: string | null; days: number };
type Campaign = { id: string; name: string; effective_status: string; daily_budget?: string; lifetime_budget?: string };
type AdRow = {
  adId: string; adName: string; adsetId: string | null; adsetName: string;
  spend: number; impressions: number; clicks: number; reach: number; metaLeads: number;
  leads: number; interested: number; won: number; lost: number; revenue: number;
};
type Breakdown = { campaignId: string; rows: AdRow[]; unattributedLeads: number };

/** Meta reports money in the account currency's minor units */
const budget = (v?: string) => (v ? compactInr(Number(v) / 100) : "—");
const per = (spend: number, n: number) => (spend > 0 && n > 0 ? compactInr(spend / n) : "—");
const pct = (a: number, b: number) => (b > 0 ? `${((a / b) * 100).toFixed(1)}%` : "—");
const num = (n: number) => n.toLocaleString("en-IN");
const ratio = (a: number, b: number) => (b > 0 ? (a / b).toFixed(2) : "—");
/** Cost per thousand impressions, as Ads Manager reports it */
const cpm = (spend: number, impressions: number) => (spend > 0 && impressions > 0 ? compactInr((spend / impressions) * 1000) : "—");
const dim = (n: number) => n || <span className="text-muted-foreground/40">0</span>;

export default function MetaAdsPage() {
  return <AdminOnly><MetaAds /></AdminOnly>;
}

function MetaAds() {
  const [range, setRange] = useState(lastDays(30));
  const [view, setView] = useState<"crm" | "meta">("crm");
  const [openId, setOpenId] = useState<string | null>(null);
  const qc = useQueryClient();
  const { data, isLoading, isError } = useQuery({
    queryKey: ["crm", "meta-ads", range],
    queryFn: () => api<Report>(`/crm/reports/meta-ads?from=${range.from}&to=${range.to}`),
  });
  const campaigns = useQuery({
    queryKey: ["crm", "meta-ads", "campaigns"],
    queryFn: () => api<{ connected: boolean; rows: Campaign[] }>("/crm/reports/meta-ads/campaigns"),
    enabled: !!data?.spendConnected,
  });
  const sync = useMutation({
    mutationFn: () => api(`/crm/reports/meta-ads/sync?from=${range.from}&to=${range.to}`, { method: "POST" }),
    onSuccess: () => { toast.success("Ad spend pulled from Meta"); void qc.invalidateQueries({ queryKey: ["crm", "meta-ads"] }); },
    onError: (e: Error) => toast.error(e.message),
  });

  const totals = (data?.rows ?? []).reduce(
    (s, r) => ({ spend: s.spend + r.spend, leads: s.leads + r.leads, interested: s.interested + r.interested, won: s.won + r.won, revenue: s.revenue + r.revenue }),
    { spend: 0, leads: 0, interested: 0, won: 0, revenue: 0 }
  );
  const live = (campaigns.data?.rows ?? []).filter((c) => c.effective_status === "ACTIVE");
  // The count above is of active campaigns, so those belong at the top; sort is stable, so each group keeps Meta's order
  const byStatus = [...(campaigns.data?.rows ?? [])].sort(
    (a, b) => Number(b.effective_status === "ACTIVE") - Number(a.effective_status === "ACTIVE")
  );
  const columns = view === "crm" ? 13 : 10;

  return (
    <div className="page space-y-5">
      <PageHeader title="Meta Ads" subtitle="What each campaign cost, against what it produced in the CRM" />
      <FilterBar>
        <DateRangeFilter value={range} onChange={setRange} />
        {data?.spendConnected && (
          <Button variant="outline" size="sm" onClick={() => sync.mutate()} disabled={sync.isPending}>
            <RefreshCw className={`h-4 w-4 mr-2 ${sync.isPending ? "animate-spin" : ""}`} /> Pull spend now
          </Button>
        )}
      </FilterBar>

      {isError ? <ErrorState /> : isLoading || !data ? <LoadingBlock /> : (
        <>
          {!data.spendConnected && (
            <div className="card p-5 border-amber-500/40">
              <p className="font-semibold mb-1">Ad spend is not connected yet</p>
              <p className="text-sm text-muted-foreground">
                Set <code>META_ACCESS_TOKEN</code> (with the <code>ads_read</code> permission) and <code>META_AD_ACCOUNT_ID</code> in
                the Vercel environment variables, or in <code>apps/web/.env.local</code> for local use. Lead counts below come from the
                CRM and are correct; every spend figure stays at zero until the token is in place.
              </p>
            </div>
          )}

          <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
            <StatCard label="Spend" value={compactInr(totals.spend)} tone="purple" icon={Wallet} />
            <StatCard label="Leads" value={totals.leads} icon={Megaphone} />
            <StatCard label="Cost per lead" value={per(totals.spend, totals.leads)} tone="amber" />
            <StatCard label="Cost per interested" value={per(totals.spend, totals.interested)} tone="amber" />
            <StatCard label="Revenue won" value={compactInr(totals.revenue)} tone="green" icon={Target} />
          </div>

          <TrendChart days={data.daily} />

          <div className="card overflow-x-auto">
            <div className="px-5 py-3 border-b border-border/50 flex items-center gap-3 flex-wrap">
              <p className="font-semibold">By campaign</p>
              {data.lastSyncedAt && <span className="text-xs text-muted-foreground">spend last pulled {fmtDateTime(data.lastSyncedAt)}</span>}
              <div className="ml-auto flex gap-1">
                <Button variant={view === "crm" ? "default" : "outline"} size="sm" onClick={() => setView("crm")}>CRM outcomes</Button>
                <Button variant={view === "meta" ? "default" : "outline"} size="sm" onClick={() => setView("meta")}>Meta metrics</Button>
              </div>
            </div>
            <table className="data-table">
              <thead>
                {view === "crm" ? (
                  <tr>
                    <th>Campaign</th>
                    <th className="text-right">Spend</th>
                    <th className="text-right">Leads</th><th className="text-right">Cost/lead</th>
                    <th className="text-right">Interested</th><th className="text-right">Cost/int.</th>
                    <th className="text-right">Hot</th><th className="text-right">Med</th><th className="text-right">Cold</th>
                    <th className="text-right">Won</th><th className="text-right">Lost</th>
                    <th className="text-right">Revenue</th><th className="text-right">ROAS</th>
                  </tr>
                ) : (
                  <tr>
                    <th>Campaign</th>
                    <th className="text-right">Spend</th><th className="text-right">Impr.</th>
                    <th className="text-right">Reach</th><th className="text-right">Freq.</th>
                    <th className="text-right">Clicks</th><th className="text-right">CTR</th>
                    <th className="text-right">CPC</th><th className="text-right">CPM</th>
                    <th className="text-right" title="Leads Meta counted itself, by its own attribution">Meta leads</th>
                  </tr>
                )}
              </thead>
              <tbody>
                {data.rows.length === 0 ? (
                  <tr><td colSpan={columns} className="text-center text-muted-foreground py-6">No spend or leads in this period.</td></tr>
                ) : data.rows.map((r) => {
                  const open = !!r.campaignId && openId === r.campaignId;
                  return (
                    <Fragment key={r.campaignId ?? r.campaign}>
                      <tr
                        className={r.campaignId ? "cursor-pointer hover:bg-muted/40" : undefined}
                        {...(r.campaignId && {
                          role: "button",
                          tabIndex: 0,
                          "aria-expanded": open,
                          onClick: () => setOpenId(open ? null : r.campaignId),
                          onKeyDown: (e: ReactKeyboardEvent) => {
                            if (e.key !== "Enter" && e.key !== " ") return;
                            e.preventDefault(); // Space would scroll the page
                            setOpenId(open ? null : r.campaignId);
                          },
                        })}
                      >
                        <td className="font-medium max-w-[22rem] truncate" title={r.campaign}>
                          <span className="inline-flex items-center gap-1">
                            {r.campaignId
                              ? (open ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" />)
                              : <span className="w-3.5 shrink-0" />}
                            {r.campaign}
                          </span>
                        </td>
                        <td className="text-right tabular-nums">{r.spend ? compactInr(r.spend) : "—"}</td>
                        {view === "crm" ? (
                          <>
                            <td className="text-right tabular-nums">{r.leads}</td>
                            <td className="text-right tabular-nums">{per(r.spend, r.leads)}</td>
                            <td className="text-right tabular-nums">{r.interested}</td>
                            <td className="text-right tabular-nums">{per(r.spend, r.interested)}</td>
                            <td className="text-right tabular-nums text-red-500">{dim(r.hot)}</td>
                            <td className="text-right tabular-nums text-amber-500">{dim(r.medium)}</td>
                            <td className="text-right tabular-nums text-sky-500">{dim(r.cold)}</td>
                            <td className="text-right tabular-nums text-green-600">{dim(r.won)}</td>
                            <td className="text-right tabular-nums text-red-500">{dim(r.lost)}</td>
                            <td className="text-right tabular-nums">{r.revenue ? compactInr(r.revenue) : "—"}</td>
                            <td className="text-right tabular-nums">{pct(r.revenue, r.spend)}</td>
                          </>
                        ) : (
                          <>
                            <td className="text-right tabular-nums">{num(r.impressions)}</td>
                            <td className="text-right tabular-nums">{num(r.reach)}</td>
                            <td className="text-right tabular-nums">{ratio(r.impressions, r.reach)}</td>
                            <td className="text-right tabular-nums">{num(r.clicks)}</td>
                            <td className="text-right tabular-nums">{pct(r.clicks, r.impressions)}</td>
                            <td className="text-right tabular-nums">{per(r.spend, r.clicks)}</td>
                            <td className="text-right tabular-nums">{cpm(r.spend, r.impressions)}</td>
                            <td className="text-right tabular-nums">{num(r.metaLeads)}</td>
                          </>
                        )}
                      </tr>
                      {open && r.campaignId && <AdBreakdown campaignId={r.campaignId} range={range} view={view} columns={columns} />}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
            <p className="px-5 py-2 text-xs text-muted-foreground border-t border-border/50">
              Click a campaign to see its ads. Hot / Med / Cold are the quality a BDM set on the lead — blank until leads are rated.
            </p>
          </div>

          {data.spendConnected && (
            <div className="card overflow-x-auto">
              <p className="px-5 py-3 border-b border-border/50 font-semibold">Campaigns in Meta <span className="ml-2 text-xs font-normal text-muted-foreground">{live.length} of {byStatus.length} active right now — active listed first</span></p>
              {campaigns.isLoading ? <LoadingBlock /> : (
                <table className="data-table">
                  <thead><tr><th>Campaign</th><th>Status</th><th className="text-right">Daily budget</th><th className="text-right">Lifetime budget</th></tr></thead>
                  <tbody>
                    {byStatus.map((c) => (
                      <tr key={c.id}>
                        <td className="font-medium max-w-[22rem] truncate" title={c.name}>{c.name}</td>
                        <td className={c.effective_status === "ACTIVE" ? "text-green-600" : "text-muted-foreground"}>{c.effective_status}</td>
                        <td className="text-right tabular-nums">{budget(c.daily_budget)}</td>
                        <td className="text-right tabular-nums">{budget(c.lifetime_budget)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** One campaign's ads, grouped by the adset they sit in */
function AdBreakdown({ campaignId, range, view, columns }: { campaignId: string; range: { from: string; to: string }; view: "crm" | "meta"; columns: number }) {
  const { data, isLoading, isError } = useQuery({
    queryKey: ["crm", "meta-ads", "breakdown", campaignId, range],
    queryFn: () => api<Breakdown>(`/crm/reports/meta-ads/breakdown?campaignId=${campaignId}&from=${range.from}&to=${range.to}`),
  });

  if (isLoading || isError || !data) {
    return (
      <tr><td colSpan={columns} className="bg-muted/20 text-sm text-muted-foreground px-5 py-3">
        {isError ? "Could not load this campaign's ads." : "Loading ads…"}
      </td></tr>
    );
  }

  // Adsets in the order their ads appear, which the query already sorts by spend
  const adsets = [...new Map(data.rows.map((r) => [r.adsetName, r.adsetName])).keys()];

  return (
    <tr>
      <td colSpan={columns} className="bg-muted/20 p-0">
        {data.rows.length === 0 ? (
          <p className="px-5 py-3 text-sm text-muted-foreground">No ad-level spend recorded for this campaign in this period.</p>
        ) : (
          <table className="data-table text-sm">
            <thead>
              <tr>
                <th className="pl-10">Adset / ad</th>
                <th className="text-right">Spend</th>
                {view === "crm" ? (
                  <>
                    <th className="text-right">Leads</th><th className="text-right">Cost/lead</th>
                    <th className="text-right">Interested</th><th className="text-right">Won</th>
                    <th className="text-right">Revenue</th>
                  </>
                ) : (
                  <>
                    <th className="text-right">Impr.</th><th className="text-right">Clicks</th>
                    <th className="text-right">CTR</th><th className="text-right">CPC</th>
                    <th className="text-right">Meta leads</th>
                  </>
                )}
              </tr>
            </thead>
            <tbody>
              {adsets.map((adset) => {
                const ads = data.rows.filter((r) => r.adsetName === adset);
                return (
                  <Fragment key={adset}>
                    <tr className="bg-muted/30">
                      <td className="pl-10 font-medium" colSpan={7}>{adset}</td>
                    </tr>
                    {ads.map((a) => (
                      <tr key={a.adId}>
                        <td className="pl-16 max-w-[20rem] truncate" title={a.adName}>{a.adName}</td>
                        <td className="text-right tabular-nums">{a.spend ? compactInr(a.spend) : "—"}</td>
                        {view === "crm" ? (
                          <>
                            <td className="text-right tabular-nums">{a.leads}</td>
                            <td className="text-right tabular-nums">{per(a.spend, a.leads)}</td>
                            <td className="text-right tabular-nums">{a.interested}</td>
                            <td className="text-right tabular-nums text-green-600">{dim(a.won)}</td>
                            <td className="text-right tabular-nums">{a.revenue ? compactInr(a.revenue) : "—"}</td>
                          </>
                        ) : (
                          <>
                            <td className="text-right tabular-nums">{num(a.impressions)}</td>
                            <td className="text-right tabular-nums">{num(a.clicks)}</td>
                            <td className="text-right tabular-nums">{pct(a.clicks, a.impressions)}</td>
                            <td className="text-right tabular-nums">{per(a.spend, a.clicks)}</td>
                            <td className="text-right tabular-nums">{num(a.metaLeads)}</td>
                          </>
                        )}
                      </tr>
                    ))}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        )}
        {data.unattributedLeads > 0 && (
          <p className="px-5 py-2 text-xs text-muted-foreground">
            {data.unattributedLeads} more lead(s) on this campaign carry no ad id, so they are not on any ad row above.
          </p>
        )}
      </td>
    </tr>
  );
}

/** Spend against leads, day by day. Inline SVG — the project has no chart library. */
function TrendChart({ days }: { days: Day[] }) {
  if (days.length < 2) return null;
  const W = 760;
  const H = 150;
  const PAD = { top: 10, right: 8, bottom: 18, left: 8 };
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  const maxSpend = Math.max(...days.map((d) => d.spend), 1);
  const maxLeads = Math.max(...days.map((d) => d.leads), 1);
  const step = plotW / days.length;
  const barW = Math.max(step * 0.6, 1);
  const x = (i: number) => PAD.left + i * step + (step - barW) / 2;
  const leadsY = (n: number) => PAD.top + plotH - (n / maxLeads) * plotH;
  const line = days.map((d, i) => `${x(i) + barW / 2},${leadsY(d.leads)}`).join(" ");
  // At most ~8 date labels, so they never collide
  const labelEvery = Math.ceil(days.length / 8);

  return (
    <div className="card p-5">
      <div className="flex items-center gap-4 flex-wrap mb-2">
        <p className="font-semibold">Day by day</p>
        <span className="text-xs text-muted-foreground flex items-center gap-1"><span className="inline-block w-3 h-2 rounded-sm bg-purple-500/70" /> spend</span>
        <span className="text-xs text-muted-foreground flex items-center gap-1"><span className="inline-block w-3 h-0.5 bg-sky-500" /> leads</span>
        <span className="ml-auto text-xs text-muted-foreground">peak {compactInr(maxSpend)} spend · {maxLeads} leads</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-[150px]" role="img" aria-label="Daily ad spend against leads">
        {days.map((d, i) => {
          const h = (d.spend / maxSpend) * plotH;
          return (
            <rect key={d.date} x={x(i)} y={PAD.top + plotH - h} width={barW} height={h} rx={1} className="fill-purple-500/60">
              <title>{`${d.date}: ${compactInr(d.spend)} spend, ${d.leads} leads, ${d.won} won`}</title>
            </rect>
          );
        })}
        <polyline points={line} fill="none" strokeWidth={1.5} vectorEffect="non-scaling-stroke" className="stroke-sky-500" />
        {days.map((d, i) =>
          i % labelEvery === 0 ? (
            <text key={d.date} x={x(i) + barW / 2} y={H - 4} textAnchor="middle" className="fill-muted-foreground" style={{ fontSize: 9 }}>
              {d.date.slice(5)}
            </text>
          ) : null
        )}
      </svg>
    </div>
  );
}
