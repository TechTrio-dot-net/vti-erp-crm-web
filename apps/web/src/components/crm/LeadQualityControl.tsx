"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/erp/api";
import { QUALITY_META, qualityMeta, type LeadQuality } from "@/lib/erp/businessReport";

interface QualityState {
  lead_id: string;
  quality: LeadQuality | null;
  can_update: boolean;
  history: { id: string; old_quality: string | null; new_quality: string | null; remarks: string | null; created_at: string; changed_by: string | null }[];
}

const fmt = (iso: string) => new Date(iso).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });

/**
 * Hot / Medium / Cold for one lead, kept apart from its stage. Those allowed to change it pick a value
 * and may add a remark; everyone who can see it gets the change history.
 */
export function LeadQualityControl({ leadId, compact = false }: { leadId: string; compact?: boolean }) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [choice, setChoice] = useState<string>("");
  const [remarks, setRemarks] = useState("");
  const [showHistory, setShowHistory] = useState(false);

  const { data, error } = useQuery({
    queryKey: ["lead-quality", leadId],
    queryFn: () => api.get<{ data: QualityState }>(`/leads/${leadId}/quality`).then((r) => r.data),
    retry: false,
  });

  const save = useMutation({
    mutationFn: () => api.put(`/leads/${leadId}/quality`, { quality: choice || null, remarks: remarks || undefined }),
    onSuccess: () => {
      toast.success("Lead quality updated");
      setEditing(false);
      setRemarks("");
      qc.invalidateQueries({ queryKey: ["lead-quality", leadId] });
      qc.invalidateQueries({ queryKey: ["crm"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  if (error || !data) return null;
  const meta = qualityMeta(data.quality);

  return (
    <div className={compact ? "text-sm" : "rounded-lg border border-border/60 px-3 py-2 text-sm"}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[11px] uppercase tracking-wide text-muted-foreground">Lead quality</span>
        <span className={`inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${meta.chip}`}>
          <span className={`size-1.5 rounded-full ${meta.dot}`} />
          {meta.label}
        </span>
        {data.can_update && !editing && (
          <button
            type="button"
            className="text-xs font-medium underline-offset-2 hover:underline"
            onClick={() => {
              setChoice(data.quality ?? "");
              setEditing(true);
            }}
          >
            Change
          </button>
        )}
        {data.history.length > 0 && (
          <button type="button" className="ml-auto text-xs text-muted-foreground hover:underline" onClick={() => setShowHistory((v) => !v)}>
            {showHistory ? "Hide history" : `History (${data.history.length})`}
          </button>
        )}
      </div>

      {editing && (
        <form
          className="mt-2 flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <div className="flex gap-1" role="radiogroup" aria-label="Lead quality">
            {(["hot", "medium", "cold", ""] as const).map((value) => {
              const m = value ? QUALITY_META[value] : QUALITY_META.unclassified;
              const active = choice === value;
              return (
                <button
                  key={value || "none"}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => setChoice(value)}
                  className={`rounded-md px-2 py-1 text-xs font-medium ring-1 ring-inset ${active ? m.chip + " ring-2" : "ring-border text-muted-foreground"}`}
                >
                  {m.label}
                </button>
              );
            })}
          </div>
          <input
            value={remarks}
            onChange={(e) => setRemarks(e.target.value)}
            placeholder="Remarks (optional)"
            maxLength={1000}
            className="h-8 min-w-40 flex-1 rounded-md border border-border bg-background px-2 text-xs"
          />
          <button type="submit" disabled={save.isPending} className="h-8 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground disabled:opacity-60">
            {save.isPending ? "Saving…" : "Save"}
          </button>
          <button type="button" onClick={() => setEditing(false)} className="h-8 px-2 text-xs text-muted-foreground">
            Cancel
          </button>
        </form>
      )}

      {showHistory && (
        <ul className="mt-2 space-y-1 border-t border-border/60 pt-2 text-xs">
          {data.history.map((h) => (
            <li key={h.id} className="flex flex-wrap gap-x-2">
              <span className="text-muted-foreground">{fmt(h.created_at)}</span>
              <span>
                {qualityMeta(h.old_quality).label} → <strong>{qualityMeta(h.new_quality).label}</strong>
              </span>
              <span className="text-muted-foreground">by {h.changed_by ?? "—"}</span>
              {h.remarks && <span className="w-full text-muted-foreground">“{h.remarks}”</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
