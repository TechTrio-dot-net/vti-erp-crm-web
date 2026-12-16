"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight, Download, FileSpreadsheet, FileText, Printer, Target } from "lucide-react";
import { api, apiDownload } from "@/lib/api";
import {
  mondayOf,
  shiftDay,
  shiftMonth,
  type PerformanceOptions,
  type PerformanceReport,
  type ReportTab,
} from "@/lib/erp/salesPerformance";
import { ErrorState, LoadingBlock, selectCls } from "@/components/crm/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { BusinessReport } from "./BusinessReport";
import { PerformanceView, PrintableReport, downloadPdf, printElement } from "./PerformanceView";
import { TargetManager } from "./TargetManager";

type View = ReportTab | "analytics";
const VIEWS: Array<[View, string]> = [["daily", "Today"], ["weekly", "This Week"], ["monthly", "Monthly"], ["overall", "Overall"], ["analytics", "Detailed Analytics"]];
const FILTER_KEYS = ["bdm", "department", "category", "service", "source", "status"] as const;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/**
 * Business Reports: Today / This Week / Monthly / Overall from the CRM's actual closings (won quotations and CRM
 * deals, deduplicated), each BDM's target, status and reason, plus the earlier detailed analytics. Every choice
 * lives in the URL, so a link or a reload shows the same report.
 */
export function BusinessReports() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname() ?? "/business-report";
  const [targetsOpen, setTargetsOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  // The download menu closes on a click elsewhere or Escape
  useEffect(() => {
    if (!menuOpen) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [menuOpen]);
  const [busy, setBusy] = useState<string | null>(null);
  const printRef = useRef<HTMLDivElement>(null);

  const get = (key: string) => params?.get(key) ?? "";
  const view = (VIEWS.some(([v]) => v === get("tab")) ? get("tab") : "daily") as View;
  const options = useQuery({ queryKey: ["sales-performance", "options"], queryFn: () => api<{ data: PerformanceOptions }>("/v1/sales-performance/options").then((r) => r.data), staleTime: 5 * 60_000 });
  const o = options.data;
  const today = o?.today ?? new Date().toISOString().slice(0, 10);
  const own = o?.scope === "own";

  const set = (patch: Record<string, string | null>) => {
    const q = new URLSearchParams(params?.toString() ?? "");
    for (const [k, v] of Object.entries(patch)) {
      if (v) q.set(k, v);
      else q.delete(k);
    }
    router.replace(`${pathname}?${q}`, { scroll: false });
  };

  // The query the report and every download use: the period of the tab, then the filters
  const query = new URLSearchParams({ tab: view === "analytics" ? "daily" : view });
  if (view === "daily" || view === "weekly") query.set("date", get("date") || today);
  if (view === "monthly") query.set("month", get("month") || today.slice(0, 7));
  if (view === "overall") {
    if (get("from")) query.set("from", get("from"));
    if (get("to")) query.set("to", get("to"));
    query.set("basis", get("basis") || "monthly");
  }
  for (const k of FILTER_KEYS) if (get(k)) query.set(k, get(k));
  const qs = query.toString();

  const report = useQuery({
    queryKey: ["sales-performance", "report", qs],
    queryFn: () => api<{ data: PerformanceReport }>(`/v1/sales-performance?${qs}`).then((r) => r.data),
    enabled: view !== "analytics",
    refetchInterval: 60_000,
  });

  async function download(kind: "summary" | "closings", format: "csv" | "xlsx") {
    if (busy) return; // one export at a time
    setBusy(`${kind}-${format}`);
    setMenuOpen(false);
    try {
      await apiDownload(`/v1/sales-performance/export?${qs}&kind=${kind}&format=${format}`, `business-report.${format}`);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function pdf() {
    if (busy || !printRef.current || !report.data) return;
    setBusy("pdf");
    setMenuOpen(false);
    try {
      await downloadPdf(printRef.current, `business-report-${report.data.period.tab}-${report.data.period.fileKey}.pdf`);
    } catch {
      toast.error("The PDF could not be created. Try Print Report and save as PDF.");
    } finally {
      setBusy(null);
    }
  }

  const periodControls = () => {
    if (view === "daily") {
      const date = get("date") || today;
      return (
        <div className="flex items-center gap-1">
          <Button variant="outline" size="icon" className="size-9" onClick={() => set({ date: shiftDay(date, -1) })} aria-label="Previous day"><ChevronLeft /></Button>
          <Input type="date" className="h-9 w-40" value={date} max={today} onChange={(e) => e.target.value && set({ date: e.target.value })} aria-label="Report date" />
          <Button variant="outline" size="icon" className="size-9" disabled={date >= today} onClick={() => set({ date: shiftDay(date, 1) })} aria-label="Next day"><ChevronRight /></Button>
          {date !== today && <Button variant="ghost" size="sm" onClick={() => set({ date: null })}>Today</Button>}
        </div>
      );
    }
    if (view === "weekly") {
      const start = mondayOf(get("date") || today);
      return (
        <div className="flex items-center gap-1">
          <Button variant="outline" size="icon" className="size-9" onClick={() => set({ date: shiftDay(start, -7) })} aria-label="Previous week"><ChevronLeft /></Button>
          <Input type="date" className="h-9 w-40" value={start} onChange={(e) => e.target.value && set({ date: mondayOf(e.target.value) })} aria-label="Any day of the week" />
          <Button variant="outline" size="icon" className="size-9" disabled={shiftDay(start, 7) > today} onClick={() => set({ date: shiftDay(start, 7) })} aria-label="Next week"><ChevronRight /></Button>
          {start !== mondayOf(today) && <Button variant="ghost" size="sm" onClick={() => set({ date: null })}>This week</Button>}
          <span className="text-xs text-muted-foreground ml-1">Monday – Sunday</span>
        </div>
      );
    }
    if (view === "monthly") {
      const month = get("month") || today.slice(0, 7);
      const years = Array.from({ length: 6 }, (_, i) => Number(today.slice(0, 4)) - i);
      return (
        <div className="flex items-center gap-1">
          <Button variant="outline" size="icon" className="size-9" onClick={() => set({ month: shiftMonth(month, -1) })} aria-label="Previous month"><ChevronLeft /></Button>
          <select className={selectCls} value={month.slice(5, 7)} onChange={(e) => set({ month: `${month.slice(0, 4)}-${e.target.value}` })} aria-label="Month">
            {MONTHS.map((m, i) => <option key={m} value={String(i + 1).padStart(2, "0")}>{m}</option>)}
          </select>
          <select className={selectCls} value={month.slice(0, 4)} onChange={(e) => set({ month: `${e.target.value}-${month.slice(5, 7)}` })} aria-label="Year">
            {years.map((y) => <option key={y} value={y}>{y}</option>)}
          </select>
          <Button variant="outline" size="icon" className="size-9" disabled={shiftMonth(month, 1) > today.slice(0, 7)} onClick={() => set({ month: shiftMonth(month, 1) })} aria-label="Next month"><ChevronRight /></Button>
        </div>
      );
    }
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Input type="date" className="h-9 w-40" value={get("from")} max={get("to") || today} onChange={(e) => set({ from: e.target.value || null })} aria-label="From date" />
        <span className="text-sm text-muted-foreground">to</span>
        <Input type="date" className="h-9 w-40" value={get("to")} min={get("from") || undefined} onChange={(e) => set({ to: e.target.value || null })} aria-label="To date" />
        {(get("from") || get("to")) && <Button variant="ghost" size="sm" onClick={() => set({ from: null, to: null })}>All time</Button>}
        <label className="text-sm text-muted-foreground flex items-center gap-2">
          Target basis
          <select className={selectCls} value={get("basis") || "monthly"} onChange={(e) => set({ basis: e.target.value })} aria-label="Target basis">
            <option value="monthly">Monthly targets</option>
            <option value="weekly">Weekly targets</option>
            <option value="daily">Daily targets</option>
          </select>
        </label>
      </div>
    );
  };

  const services = (o?.services ?? []).filter((s) => !get("category") || s.category_id === get("category"));

  return (
    <div className="page space-y-5">
      <div className="card p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Business Reports</h1>
            <p className="text-sm text-muted-foreground">Sales performance &amp; target management{own ? " · your figures only" : ""}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2 no-print">
            {view !== "analytics" && (
              <div className="relative" ref={menuRef}>
                <Button variant="outline" onClick={() => setMenuOpen((v) => !v)} disabled={!!busy} aria-haspopup="menu" aria-expanded={menuOpen}>
                  {busy ? <span className="size-4 animate-spin rounded-full border-2 border-current border-t-transparent" /> : <Download />}
                  {busy ? "Preparing…" : "Download Report"}
                  <ChevronDown className="size-3.5" />
                </Button>
                {menuOpen && (
                  <div role="menu" className="absolute right-0 z-30 mt-1 w-64 rounded-lg border border-border bg-popover p-1 shadow-lg">
                    <MenuItem icon={FileText} label="Download CSV (.csv)" sub="Name, closing, target, reason" onClick={() => download("summary", "csv")} />
                    <MenuItem icon={FileText} label="Detailed closings CSV" sub="Every deal behind the totals" onClick={() => download("closings", "csv")} />
                    <MenuItem icon={FileSpreadsheet} label="Download Excel (.xlsx)" onClick={() => download("summary", "xlsx")} />
                    <MenuItem icon={FileText} label="Download PDF (.pdf)" onClick={pdf} />
                    <MenuItem icon={Printer} label="Print Report" onClick={() => { setMenuOpen(false); if (printRef.current) printElement(printRef.current, "Business Report"); }} />
                  </div>
                )}
              </div>
            )}
            {o?.can_manage && (
              <Button onClick={() => setTargetsOpen(true)}><Target />Assign Target</Button>
            )}
          </div>
        </div>

        <div className="flex flex-wrap gap-1 no-print" role="tablist" aria-label="Report period">
          {VIEWS.map(([v, label]) => (
            <button
              key={v}
              role="tab"
              aria-selected={view === v}
              onClick={() => set({ tab: v, date: null, month: null })}
              className={`px-3.5 py-1.5 rounded-lg text-sm font-semibold transition-colors ${view === v ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground"}`}
            >
              {label}
            </button>
          ))}
        </div>

        {view !== "analytics" && (
          <div className="flex flex-wrap items-center gap-2 no-print">
            {periodControls()}
            {!own && (
              <>
                <select className={selectCls} value={get("bdm")} onChange={(e) => set({ bdm: e.target.value || null })} aria-label="BDM">
                  <option value="">All BDMs</option>
                  {o?.employees.map((u) => <option key={u.id} value={u.id}>{u.name}{u.active ? "" : " (inactive)"}</option>)}
                </select>
                <select className={selectCls} value={get("department")} onChange={(e) => set({ department: e.target.value || null })} aria-label="Department">
                  <option value="">All departments</option>
                  {o?.departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                </select>
              </>
            )}
            <select className={selectCls} value={get("category")} onChange={(e) => set({ category: e.target.value || null, service: null })} aria-label="Service category">
              <option value="">All service categories</option>
              {o?.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <select className={selectCls} value={get("service")} onChange={(e) => set({ service: e.target.value || null })} aria-label="Service">
              <option value="">All services</option>
              {services.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
            <select className={selectCls} value={get("source")} onChange={(e) => set({ source: e.target.value || null })} aria-label="Closing source">
              <option value="">All closing sources</option>
              {o?.sources.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
            </select>
            {!own && (
              <select className={selectCls} value={get("status")} onChange={(e) => set({ status: e.target.value || null })} aria-label="Target status">
                <option value="">All target statuses</option>
                {o?.statuses.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
              </select>
            )}
            {FILTER_KEYS.some((k) => get(k)) && (
              <Button variant="ghost" size="sm" onClick={() => set(Object.fromEntries(FILTER_KEYS.map((k) => [k, null])))}>Clear filters</Button>
            )}
          </div>
        )}

        {view !== "analytics" && report.data && (
          <p className="text-sm text-muted-foreground flex items-center gap-1.5">
            <CalendarDays className="size-4" />
            {report.data.period.label}
            {view === "overall" && <> · Target basis: <b className="text-foreground">{report.data.basis_label}</b> (one basis, never added together)</>}
            {!report.data.period.ended && view !== "overall" && <span className="badge badge-amber ml-1">In progress</span>}
          </p>
        )}
      </div>

      {view === "analytics" ? (
        <BusinessReport />
      ) : options.isError || report.isError ? (
        <ErrorState message={((report.error ?? options.error) as Error)?.message ?? "Could not load the report"} />
      ) : !report.data || !o ? (
        <LoadingBlock rows={8} />
      ) : (
        <>
          <PerformanceView report={report.data} options={o} query={qs} />
          <PrintableReport ref={printRef} report={report.data} />
        </>
      )}

      {o?.can_manage && <TargetManager open={targetsOpen} onClose={() => setTargetsOpen(false)} options={o} />}
    </div>
  );
}

function MenuItem({ icon: Icon, label, sub, onClick }: { icon: React.ComponentType<{ className?: string }>; label: string; sub?: string; onClick: () => void }) {
  return (
    <button type="button" role="menuitem" onClick={onClick} className="w-full flex items-start gap-2 rounded-md px-2.5 py-2 text-left text-sm hover:bg-muted">
      <Icon className="size-4 mt-0.5 shrink-0" />
      <span>
        <span className="font-medium">{label}</span>
        {sub && <span className="block text-xs text-muted-foreground">{sub}</span>}
      </span>
    </button>
  );
}
