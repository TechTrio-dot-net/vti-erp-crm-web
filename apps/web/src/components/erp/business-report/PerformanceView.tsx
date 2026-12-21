"use client";

import { Fragment, forwardRef, useState } from "react";
import { BarChart3, CheckCircle2, ChevronDown, ChevronRight, IndianRupee, Pencil, Percent, Plane, Target, TrendingDown, Users, Wallet } from "lucide-react";
import {
  STATUS_TONE,
  percent,
  rupees,
  type PerformanceOptions,
  type PerformanceReport,
  type PerformanceRow,
} from "@/lib/erp/salesPerformance";
import { StatCard } from "@/components/crm/ui";
import { Button } from "@/components/ui/button";
import { ClosingsDialog, ReasonDialog, RemarksDialog, ReviewReasonButton } from "./PerformanceDialogs";

const TAB_TITLES = { daily: "Today's Report", weekly: "This Week's Report", monthly: "Monthly Report", overall: "Overall Report" } as const;

/** Summary cards, the BDM table (Name · Closing · Target · Reason), the expanded figures and the charts */
export function PerformanceView({ report, options, query }: { report: PerformanceReport; options: PerformanceOptions; query: string }) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [closingsFor, setClosingsFor] = useState<{ id: string | null; name: string; edit?: boolean } | null>(null);
  const [reasonFor, setReasonFor] = useState<PerformanceRow | null>(null);
  const [remarksFor, setRemarksFor] = useState<PerformanceRow | null>(null);
  const { summary: s, period } = report;
  const own = options.scope === "own";
  // Super Admin, Admin and Coordination: closings won on WhatsApp or in a meeting are added and edited by hand
  const editClosing = options.can_manage && !own;
  const pct = Math.max(0, Math.min(100, s.achievement_pct ?? 0));

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <StatCard label="Total Business Generated" value={<span className="text-emerald-600 dark:text-emerald-400">{rupees(s.business)}</span>} sub={`${s.deals} deal${s.deals === 1 ? "" : "s"} · excl. GST`} icon={IndianRupee} tone="green" />
        <StatCard label="Total Assigned Target" value={rupees(s.target)} sub={period.tab === "overall" ? report.basis_label : undefined} icon={Target} tone="blue" />
        <StatCard label="Target Achieved" value={percent(s.achievement_pct)} sub={s.target > 0 ? undefined : "No target assigned"} icon={Percent} tone="amber" />
        <StatCard label="Remaining Target" value={<span className={s.remaining > 0 ? "text-red-500" : ""}>{rupees(s.remaining)}</span>} icon={TrendingDown} tone="red" />
        <StatCard label="Total Clients Closed" value={s.clients} icon={Users} tone="sky" />
        <StatCard label="BDMs Achieved Target" value={s.achieved} icon={CheckCircle2} tone="green" />
        <StatCard label="BDMs Below Target" value={s.below} sub={period.ended ? "Not achieved" : "Not achieved or in progress"} icon={TrendingDown} tone="red" />
        <StatCard label="BDMs on Leave" value={s.on_leave} sub={period.tab === "daily" ? "Approved full-day leave" : "With approved leave in the period"} icon={Plane} tone="purple" />
      </div>

      <section className="card p-5 space-y-2" aria-label="Overall target achievement">
        <div className="flex items-center justify-between text-sm font-semibold">
          <span>Overall target achievement</span>
          <span className="tabular-nums">{percent(s.achievement_pct)}</span>
        </div>
        <div className="h-2.5 rounded-full bg-muted overflow-hidden" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
          <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${pct}%` }} />
        </div>
        <p className="text-xs text-muted-foreground flex flex-wrap gap-x-4 gap-y-1">
          <span><Wallet className="inline size-3.5 mr-1" />Payment received {rupees(s.payment_received)}</span>
          <span>Outstanding on quotation deals {rupees(s.outstanding_quotations)} (incl. GST)</span>
          {s.crm_unconfirmed > 0 && <span>CRM deals without confirmed payment {rupees(s.crm_unconfirmed)}</span>}
          {s.unattributed > 0 && <span>Unattributed (no BDM) {rupees(s.unattributed)}</span>}
          <span>A won deal is confirmed business, not necessarily money received.</span>
        </p>
      </section>

      <section className="card overflow-hidden" aria-label="Closing and target by BDM">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-[11px] uppercase tracking-wider text-muted-foreground">
                <th className="px-4 py-3 text-left font-semibold">Name</th>
                <th className="px-4 py-3 text-right font-semibold">Closing</th>
                <th className="px-4 py-3 text-right font-semibold">Target</th>
                <th className="px-4 py-3 text-left font-semibold">Reason</th>
                <th className="px-4 py-3 text-left font-semibold hidden md:table-cell">Status</th>
                <th className="w-10" />
              </tr>
            </thead>
            <tbody>
              {report.rows.length === 0 && (
                <tr><td colSpan={6} className="px-4 py-10 text-center text-muted-foreground">No BDMs match these filters</td></tr>
              )}
              {report.rows.map((r) => {
                const tone = STATUS_TONE[r.status];
                const open = expanded === r.user_id;
                const mine = r.user_id === options.user_id;
                return (
                  <Fragment key={r.user_id}>
                    <tr className="border-b border-border/60 hover:bg-muted/30">
                      <td className="px-4 py-3 font-semibold">
                        {r.name}
                        {!r.active && <span className="ml-1 text-xs font-normal text-muted-foreground">(inactive)</span>}
                      </td>
                      <td className="px-4 py-3 text-right tabular-nums">
                        <button
                          type="button"
                          className={`hover:underline underline-offset-2 ${r.closing > 0 ? "text-emerald-600 dark:text-emerald-400" : ""}`}
                          onClick={() => setClosingsFor({ id: r.user_id, name: r.name })}
                          title={`Deals behind ${r.name}'s total`}
                        >
                          {rupees(r.closing)}
                        </button>
                        {editClosing && (
                          <button
                            type="button"
                            className="ml-1.5 inline-flex p-1 rounded align-middle text-muted-foreground hover:bg-muted hover:text-foreground"
                            onClick={() => setClosingsFor({ id: r.user_id, name: r.name, edit: true })}
                            aria-label={`Edit ${r.name}'s closing`}
                            title="Add or edit closings (WhatsApp, offline meeting)"
                          >
                            <Pencil className="size-3.5" />
                          </button>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right tabular-nums">
                        {rupees(r.target)}
                        {r.status === "leave" && r.assigned_target ? <span className="block text-[11px] text-muted-foreground">assigned {rupees(r.assigned_target)}</span> : null}
                      </td>
                      <td className={`px-4 py-3 text-xs ${r.status === "achieved" || r.status === "exceeded" ? tone.text : r.reason === "Reason Not Submitted" ? "text-red-500 font-medium" : ""}`}>
                        {r.reason || (r.status === "in_progress" ? <span className="text-muted-foreground">In progress</span> : "—")}
                        {r.reason_reviewed && <span className="ml-1 badge badge-gray">Reviewed</span>}
                      </td>
                      <td className="px-4 py-3 hidden md:table-cell"><span className={`badge ${tone.badge}`}>{r.status_label}</span></td>
                      <td className="px-2 py-3">
                        <button type="button" className="p-1 rounded hover:bg-muted" onClick={() => setExpanded(open ? null : r.user_id)} aria-expanded={open} aria-label={`Details for ${r.name}`}>
                          {open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
                        </button>
                      </td>
                    </tr>
                    {open && (
                      <tr className="border-b border-border/60 bg-muted/20">
                        <td colSpan={6} className="px-4 py-4">
                          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3 text-sm">
                            <Figure label="Target achievement" value={percent(r.achievement_pct)} className={tone.text} />
                            <Figure label="Remaining target" value={rupees(r.remaining)} />
                            <Figure label="Clients closed" value={r.clients} />
                            <Figure label="Quotation closings" value={r.quotation_deals} />
                            <Figure label="Non-quotation closings" value={r.crm_deals} />
                            <Figure label="Average deal value" value={rupees(r.avg_deal_value)} />
                            <Figure label="Target status" value={<span className={`badge ${tone.badge}`}>{r.status_label}</span>} />
                          </div>
                          {(r.assigned_target !== null && r.assigned_target !== r.target) || r.leave.days > 0 ? (
                            <p className="mt-2 text-xs text-muted-foreground">
                              {r.assigned_target !== null && r.assigned_target !== r.target && <>Assigned target {rupees(r.assigned_target)}; effective {rupees(r.target)} because of approved full-day leave. </>}
                              {r.leave.days > 0 && period.tab !== "daily" && <>Approved leave in the period: {r.leave.days} day{r.leave.days === 1 ? "" : "s"} (the target is not reduced). </>}
                              {r.leave.half_day && <>Half-day leave: the target stays as assigned. </>}
                            </p>
                          ) : null}
                          <div className="mt-3 flex flex-wrap gap-2">
                            <Button size="sm" variant="outline" onClick={() => setClosingsFor({ id: r.user_id, name: r.name })}>View closings</Button>
                            {period.tab !== "overall" && (mine || (options.can_manage && !own)) && r.status !== "achieved" && r.status !== "exceeded" && (
                              <Button size="sm" variant="outline" onClick={() => setReasonFor(r)}>{r.reason_code ? "Change reason" : "Submit reason"}</Button>
                            )}
                            {(period.tab === "weekly" || period.tab === "monthly") && (
                              <Button size="sm" variant="outline" onClick={() => setRemarksFor(r)}>Daily remarks</Button>
                            )}
                            {options.can_manage && !own && r.reason_id && !r.reason_reviewed && <ReviewReasonButton reasonId={r.reason_id} name={r.name} />}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
            {report.rows.length > 0 && (
              <tfoot>
                <tr className="font-bold">
                  <td className="px-4 py-3">Total</td>
                  <td className="px-4 py-3 text-right tabular-nums">
                    <button type="button" className="hover:underline underline-offset-2" onClick={() => setClosingsFor({ id: null, name: "All BDMs" })}>{rupees(report.totals.closing)}</button>
                  </td>
                  <td className="px-4 py-3 text-right tabular-nums">{rupees(report.totals.target)}</td>
                  <td colSpan={3} />
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </section>

      <div className="grid gap-5 lg:grid-cols-2">
        <EmployeeChart rows={report.rows} />
        <ServiceChart services={report.services} />
      </div>

      <ClosingsDialog target={closingsFor} query={query} canManage={editClosing} options={options} period={period} onClose={() => setClosingsFor(null)} />
      <ReasonDialog row={reasonFor} period={period} options={options} onClose={() => setReasonFor(null)} />
      <RemarksDialog row={remarksFor} query={query} onClose={() => setRemarksFor(null)} />
    </div>
  );
}

function Figure({ label, value, className }: { label: string; value: React.ReactNode; className?: string }) {
  return (
    <div className="rounded-lg border border-border bg-background px-3 py-2">
      <p className="text-[11px] text-muted-foreground">{label}</p>
      <p className={`font-semibold tabular-nums ${className ?? ""}`}>{value}</p>
    </div>
  );
}

/** Closing against target per BDM, coloured by status */
function EmployeeChart({ rows }: { rows: PerformanceRow[] }) {
  const max = Math.max(1, ...rows.map((r) => Math.max(r.closing, r.target)));
  return (
    <section className="card p-5" aria-label="Employee-wise performance">
      <p className="font-semibold flex items-center gap-2 mb-4"><BarChart3 className="size-4" />Employee-wise performance</p>
      {rows.length === 0 ? <p className="text-sm text-muted-foreground">Nothing to show</p> : (
        <ul className="space-y-3">
          {rows.map((r) => (
            <li key={r.user_id}>
              <div className="flex justify-between text-xs mb-1">
                <span className="font-medium">{r.name}</span>
                <span className="tabular-nums text-muted-foreground">{rupees(r.closing)} / {rupees(r.target)}</span>
              </div>
              <div className="relative h-2.5 rounded-full bg-muted overflow-hidden">
                <div className={`absolute inset-y-0 left-0 rounded-full ${STATUS_TONE[r.status].bar}`} style={{ width: `${(r.closing / max) * 100}%` }} />
                {r.target > 0 && <div className="absolute inset-y-0 w-0.5 bg-foreground/70" style={{ left: `${Math.min(99.5, (r.target / max) * 100)}%` }} title="Target" />}
              </div>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-3 text-[11px] text-muted-foreground">Bar: closing · line: target · green achieved, amber in progress, red not achieved, grey no target / leave</p>
    </section>
  );
}

function ServiceChart({ services }: { services: PerformanceReport["services"] }) {
  const total = services.reduce((n, s) => n + s.amount, 0) || 1;
  return (
    <section className="card p-5" aria-label="Service-wise business">
      <p className="font-semibold flex items-center gap-2 mb-4"><BarChart3 className="size-4" />Service-wise business</p>
      {services.length === 0 ? <p className="text-sm text-muted-foreground">No business in this period</p> : (
        <ul className="space-y-3">
          {services.map((s) => (
            <li key={s.service}>
              <div className="flex justify-between text-xs mb-1">
                <span className="font-medium">{s.service}</span>
                <span className="tabular-nums text-muted-foreground">{rupees(s.amount)} · {s.deals} deal{s.deals === 1 ? "" : "s"}</span>
              </div>
              <div className="h-2.5 rounded-full bg-muted overflow-hidden">
                <div className="h-full rounded-full bg-primary" style={{ width: `${(s.amount / total) * 100}%` }} />
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// ─── Print and PDF ──────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The report as printed and saved as PDF: Voice Tunes India branding, the period, the summary and the table with
 * its grand total, in plain black on white. Kept off screen; Print copies it into a window of its own.
 */
export const PrintableReport = forwardRef<HTMLDivElement, { report: PerformanceReport }>(function PrintableReport({ report }, ref) {
  const s = report.summary;
  const cell: React.CSSProperties = { padding: "6px 8px", borderBottom: "1px solid #ddd", fontSize: 11 };
  const right: React.CSSProperties = { ...cell, textAlign: "right" };
  return (
    <div aria-hidden style={{ position: "fixed", left: -10000, top: 0, width: 794 }}>
      <div ref={ref} style={{ background: "#fff", color: "#111", padding: 28, fontFamily: "Arial, Helvetica, sans-serif", width: 794 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", borderBottom: "3px solid #FFCC00", paddingBottom: 10, marginBottom: 14 }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/brand/logo.png" alt="Voice Tunes India" style={{ height: 40 }} />
          <div style={{ textAlign: "right" }}>
            <div style={{ fontSize: 16, fontWeight: 700 }}>Business Report — {TAB_TITLES[report.period.tab]}</div>
            <div style={{ fontSize: 11 }}>{report.period.label}{report.period.tab === "overall" ? ` · Target basis: ${report.basis_label}` : ""}</div>
            <div style={{ fontSize: 10, color: "#555" }}>Generated {new Date(report.generated_at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} (Asia/Kolkata)</div>
          </div>
        </div>
        <table style={{ width: "100%", borderCollapse: "collapse", marginBottom: 14 }}>
          <tbody>
            <tr>
              {[["Total Closing", rupees(s.business)], ["Total Target", rupees(s.target)], ["Target Achieved", percent(s.achievement_pct)], ["Remaining Target", rupees(s.remaining)], ["Clients Closed", String(s.clients)]].map(([l, v]) => (
                <td key={l} style={{ border: "1px solid #ddd", padding: 8, width: "20%" }}>
                  <div style={{ fontSize: 10, color: "#555" }}>{l}</div>
                  <div style={{ fontSize: 15, fontWeight: 700 }}>{v}</div>
                </td>
              ))}
            </tr>
          </tbody>
        </table>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead>
            <tr style={{ background: "#111", color: "#fff" }}>
              <th style={{ ...cell, textAlign: "left" }}>Name</th>
              <th style={right}>Closing</th>
              <th style={right}>Target</th>
              <th style={right}>Achieved</th>
              <th style={{ ...cell, textAlign: "left" }}>Status</th>
              <th style={{ ...cell, textAlign: "left" }}>Reason</th>
            </tr>
          </thead>
          <tbody>
            {report.rows.map((r) => (
              <tr key={r.user_id}>
                <td style={{ ...cell, fontWeight: 700 }}>{r.name}</td>
                <td style={right}>{rupees(r.closing)}</td>
                <td style={right}>{rupees(r.target)}</td>
                <td style={right}>{percent(r.achievement_pct)}</td>
                <td style={cell}>{r.status_label}</td>
                <td style={cell}>{r.reason}</td>
              </tr>
            ))}
            <tr style={{ fontWeight: 700, background: "#FFF6CC" }}>
              <td style={cell}>Grand Total</td>
              <td style={right}>{rupees(report.totals.closing)}</td>
              <td style={right}>{rupees(report.totals.target)}</td>
              <td style={right}>{percent(report.totals.target > 0 ? (report.totals.closing / report.totals.target) * 100 : null)}</td>
              <td style={cell} colSpan={2} />
            </tr>
          </tbody>
        </table>
        {report.services.length > 0 && (
          <>
            <div style={{ fontSize: 12, fontWeight: 700, margin: "14px 0 6px" }}>Service-wise business</div>
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <tbody>
                {report.services.map((x) => (
                  <tr key={x.service}><td style={cell}>{x.service}</td><td style={right}>{rupees(x.amount)}</td><td style={right}>{x.deals} deals</td></tr>
                ))}
              </tbody>
            </table>
          </>
        )}
        <div style={{ fontSize: 9, color: "#777", marginTop: 14 }}>
          Business = won quotations (accepted value excl. GST) and CRM deals won without a quotation, each deal counted once. Payment received {rupees(s.payment_received)}.
        </div>
      </div>
    </div>
  );
});

/** Prints the element on its own (no sidebar or controls) */
export function printElement(element: HTMLElement, title: string) {
  const win = window.open("", "_blank", "width=900,height=1000");
  if (!win) return;
  win.document.write(`<!doctype html><html><head><title>${title}</title><base href="${window.location.origin}/"><style>@page{size:A4;margin:10mm}body{margin:0}</style></head><body>${element.outerHTML}</body></html>`);
  win.document.close();
  win.onload = () => {
    win.focus();
    win.print();
  };
}

export async function downloadPdf(element: HTMLElement, filename: string) {
  const html2pdf = (await import("html2pdf.js")).default;
  await html2pdf()
    .set({ margin: 8, filename, image: { type: "jpeg", quality: 0.95 }, html2canvas: { scale: 2, useCORS: true }, jsPDF: { unit: "mm", format: "a4", orientation: "portrait" }, pagebreak: { mode: ["css", "legacy"] } })
    .from(element)
    .save();
}
