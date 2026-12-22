"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Megaphone, RefreshCw, Target, Wallet } from "lucide-react";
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
};
type Report = { range: { from: string; to: string }; rows: Row[]; spendConnected: boolean; lastSyncedAt: string | null; days: number };
type Campaign = { id: string; name: string; effective_status: string; daily_budget?: string; lifetime_budget?: string };

/** Meta reports money in the account currency's minor units */
const budget = (v?: string) => (v ? compactInr(Number(v) / 100) : "—");
const per = (spend: number, n: number) => (spend > 0 && n > 0 ? compactInr(spend / n) : "—");
const pct = (a: number, b: number) => (b > 0 ? `${((a / b) * 100).toFixed(1)}%` : "—");

export default function MetaAdsPage() {
  return <AdminOnly><MetaAds /></AdminOnly>;
}

function MetaAds() {
  const [range, setRange] = useState(lastDays(30));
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

          <div className="card overflow-x-auto">
            <p className="px-5 py-3 border-b border-border/50 font-semibold">
              By campaign
              {data.lastSyncedAt && <span className="ml-2 text-xs font-normal text-muted-foreground">spend last pulled {fmtDateTime(data.lastSyncedAt)}</span>}
            </p>
            <table className="data-table">
              <thead>
                <tr>
                  <th>Campaign</th>
                  <th className="text-right">Spend</th><th className="text-right">Impr.</th><th className="text-right">Clicks</th>
                  <th className="text-right">Leads</th><th className="text-right">Cost/lead</th>
                  <th className="text-right">Interested</th><th className="text-right">Cost/int.</th>
                  <th className="text-right">Won</th><th className="text-right">Lost</th>
                  <th className="text-right">Revenue</th><th className="text-right">ROAS</th>
                </tr>
              </thead>
              <tbody>
                {data.rows.length === 0 ? (
                  <tr><td colSpan={12} className="text-center text-muted-foreground py-6">No spend or leads in this period.</td></tr>
                ) : data.rows.map((r) => (
                  <tr key={r.campaign}>
                    <td className="font-medium max-w-[22rem] truncate" title={r.campaign}>{r.campaign}</td>
                    <td className="text-right tabular-nums">{r.spend ? compactInr(r.spend) : "—"}</td>
                    <td className="text-right tabular-nums">{r.impressions.toLocaleString("en-IN")}</td>
                    <td className="text-right tabular-nums">{r.clicks.toLocaleString("en-IN")}</td>
                    <td className="text-right tabular-nums">{r.leads}</td>
                    <td className="text-right tabular-nums">{per(r.spend, r.leads)}</td>
                    <td className="text-right tabular-nums">{r.interested}</td>
                    <td className="text-right tabular-nums">{per(r.spend, r.interested)}</td>
                    <td className="text-right tabular-nums text-green-600">{r.won || <span className="text-muted-foreground/40">0</span>}</td>
                    <td className="text-right tabular-nums text-red-500">{r.lost || <span className="text-muted-foreground/40">0</span>}</td>
                    <td className="text-right tabular-nums">{r.revenue ? compactInr(r.revenue) : "—"}</td>
                    <td className="text-right tabular-nums">{pct(r.revenue, r.spend)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {data.spendConnected && (
            <div className="card overflow-x-auto">
              <p className="px-5 py-3 border-b border-border/50 font-semibold">Running campaigns <span className="ml-2 text-xs font-normal text-muted-foreground">{live.length} active in Meta right now</span></p>
              {campaigns.isLoading ? <LoadingBlock /> : (
                <table className="data-table">
                  <thead><tr><th>Campaign</th><th>Status</th><th className="text-right">Daily budget</th><th className="text-right">Lifetime budget</th></tr></thead>
                  <tbody>
                    {(campaigns.data?.rows ?? []).map((c) => (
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
