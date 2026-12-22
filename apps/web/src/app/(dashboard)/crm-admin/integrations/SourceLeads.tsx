"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { api } from "@/lib/api";
import { downloadCsv, fmtDateTime, stageMeta, statusBadge } from "@/lib/crm";
import { useCrmUi } from "@/store/crm";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ErrorState, LoadingBlock } from "@/components/crm/ui";

export type SourceRowStatus = "imported" | "duplicate" | "error";
/** `owner`: a BDM's id, "none" for leads nobody holds, or "" for everyone */
export type SourcePick = { sourceId: string; sourceName: string; status: SourceRowStatus; owner: string };

type Row = {
  id: string; name: string; phone: string | null; error: string | null; receivedAt: string;
  leadId: string | null; stage: string | null; statusLabel: string | null; firstContactAt: string | null;
  ownerId: string | null; ownerName: string | null;
};

const STATUSES: Array<{ key: SourceRowStatus; label: string }> = [
  { key: "imported", label: "Leads created" },
  { key: "duplicate", label: "Repeat enquiries" },
  { key: "error", label: "Failed rows" },
];

const PAGE = 200;

const holder = (r: Row) => r.ownerName ?? (r.leadId ? "Unassigned" : "Lead deleted");
const statusText = (r: Row) => (!r.stage ? "" : r.firstContactAt ? r.statusLabel ?? stageMeta(r.stage).label : "Not contacted");

/** The leads behind a source card, with who holds each one */
export function SourceLeads({ pick, onChange }: { pick: SourcePick | null; onChange: (pick: SourcePick | null) => void }) {
  const openLead = useCrmUi((s) => s.openLead);
  const { data, isError } = useQuery({
    queryKey: ["crm", "source-leads", pick?.sourceId, pick?.status],
    queryFn: () => api<{ rows: Row[] }>(`/integrations/sources/${pick!.sourceId}/leads?status=${pick!.status}`),
    enabled: !!pick,
  });

  // Big sources hold thousands of leads, so the list is drawn a page at a time; another choice starts over
  const view = `${pick?.sourceId}/${pick?.status}/${pick?.owner}`;
  const [more, setMore] = useState({ view: "", limit: PAGE });
  const limit = more.view === view ? more.limit : PAGE;

  const failed = pick?.status === "error";
  const owners = new Map<string, { name: string; count: number }>();
  for (const r of data?.rows ?? []) {
    const key = r.ownerId ?? "none";
    owners.set(key, { name: r.ownerName ?? "Unassigned", count: (owners.get(key)?.count ?? 0) + 1 });
  }
  const rows = (data?.rows ?? []).filter((r) => failed || !pick?.owner || (r.ownerId ?? "none") === pick.owner);
  const chip = (active: boolean) => `px-2.5 py-1 rounded-md text-xs font-medium border ${active ? "bg-primary text-primary-foreground border-primary" : "bg-background hover:bg-muted"}`;

  // Every row of the list on screen, including those not drawn yet
  const download = () => {
    const who = pick!.owner && !failed ? owners.get(pick!.owner)?.name : "";
    const name = [pick!.sourceName, STATUSES.find((s) => s.key === pick!.status)!.label, who].filter(Boolean).join(" - ").replace(/[\\/:*?"<>|]+/g, " ");
    downloadCsv(
      `${name}.csv`,
      ["Name", "Mobile", ...(failed ? ["Error"] : ["Held by", "Status"]), "Received"],
      rows.map((r) => [r.name, r.phone, ...(failed ? [r.error] : [holder(r), statusText(r)]), fmtDateTime(r.receivedAt)]),
    );
  };

  return (
    <Dialog open={!!pick} onOpenChange={(o) => !o && onChange(null)}>
      <DialogContent className="max-w-[min(48rem,calc(100vw-2rem))] max-h-[85vh] overflow-y-auto">
        {pick && (
          <>
            <DialogHeader><DialogTitle>{pick.sourceName}</DialogTitle></DialogHeader>
            <div className="flex flex-wrap items-center gap-1.5">
              {STATUSES.map((s) => (
                <button key={s.key} type="button" className={chip(pick.status === s.key)} onClick={() => onChange({ ...pick, status: s.key })}>{s.label}</button>
              ))}
              <Button size="sm" variant="outline" className="h-7 ml-auto" disabled={!data || rows.length === 0} onClick={download}>
                <Download className="size-3.5" />Download{data && rows.length > 0 ? ` ${rows.length}` : ""}
              </Button>
            </div>
            {!failed && data && data.rows.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs text-muted-foreground">Held by</span>
                <button type="button" className={chip(!pick.owner)} onClick={() => onChange({ ...pick, owner: "" })}>Everyone · {data.rows.length}</button>
                {[...owners].sort((a, b) => b[1].count - a[1].count).map(([id, o]) => (
                  <button key={id} type="button" className={chip(pick.owner === id)} onClick={() => onChange({ ...pick, owner: id })}>{o.name} · {o.count}</button>
                ))}
              </div>
            )}
            {isError ? <ErrorState message="Could not load these leads — try again" /> : !data ? <LoadingBlock rows={4} /> : rows.length === 0 ? (
              <p className="text-sm text-muted-foreground text-center py-8">{failed ? "No failed rows." : "No leads."}</p>
            ) : (
              <div className="divide-y divide-border/50">
                {/* The list stays open behind the lead, so the drawer's Back comes straight back to it */}
                {rows.slice(0, limit).map((r) => {
                  const label = r.stage ? r.statusLabel ?? stageMeta(r.stage).label : null;
                  return (
                    <button
                      key={r.id}
                      type="button"
                      disabled={!r.leadId}
                      onClick={() => openLead(r.leadId!, pick.sourceName)}
                      className="w-full text-left py-2.5 px-1 enabled:hover:bg-muted/30 flex items-center gap-3"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-semibold truncate">{r.name}</p>
                        <p className={`text-xs truncate ${failed ? "text-red-600" : "text-muted-foreground"}`}>
                          {[r.phone, failed ? r.error : holder(r)].filter(Boolean).join(" · ")}
                        </p>
                      </div>
                      {label && (r.firstContactAt
                        ? <span className={`badge ${statusBadge(label)}`}>{label}</span>
                        : <span className="badge badge-orange">Not contacted</span>)}
                      <span className="text-xs tabular-nums w-32 text-right text-muted-foreground">{fmtDateTime(r.receivedAt)}</span>
                    </button>
                  );
                })}
                {rows.length > limit && (
                  <button type="button" className="w-full py-2.5 text-sm font-semibold text-primary-text hover:underline" onClick={() => setMore({ view, limit: limit + PAGE })}>
                    Show more ({rows.length - limit} left)
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
