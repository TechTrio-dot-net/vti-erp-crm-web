"use client";

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { ChevronDown, Download, FileText } from "lucide-react";
import { apiDownload } from "@/lib/api";
import { Button } from "@/components/ui/button";

export type DownloadOption = { key: string; label: string; sub?: string; query: Record<string, string | undefined> };

/**
 * "Download CSV" with a menu of files (detailed, summary, punch log, overall). The server builds each file from
 * every record (no paging) and checks who may download what; one download runs at a time.
 */
export function AttendanceDownload({ options, label = "Download CSV" }: { options: DownloadOption[]; label?: string }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);

  async function download(o: DownloadOption) {
    if (busy) return;
    setOpen(false);
    setBusy(o.key);
    try {
      const q = new URLSearchParams(Object.entries(o.query).filter((e): e is [string, string] => !!e[1])).toString();
      await apiDownload(`/attendance/export?${q}`, "attendance.csv");
      toast.success("Download ready");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="relative" ref={ref}>
      <Button variant="outline" onClick={() => setOpen((v) => !v)} disabled={!!busy} aria-haspopup="menu" aria-expanded={open}>
        {busy ? <span className="size-4 animate-spin rounded-full border-2 border-current border-t-transparent" /> : <Download />}
        {busy ? "Preparing…" : label}
        <ChevronDown className="size-3.5" />
      </Button>
      {open && (
        <div role="menu" className="absolute right-0 z-30 mt-1 w-72 rounded-lg border border-border bg-popover p-1 shadow-lg">
          {options.map((o) => (
            <button key={o.key} type="button" role="menuitem" onClick={() => download(o)} className="w-full flex items-start gap-2 rounded-md px-2.5 py-2 text-left text-sm hover:bg-muted">
              <FileText className="size-4 mt-0.5 shrink-0" />
              <span>
                <span className="font-medium">{o.label}</span>
                {o.sub && <span className="block text-xs text-muted-foreground">{o.sub}</span>}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
