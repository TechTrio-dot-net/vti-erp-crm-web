"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { CalendarCheck, CheckCircle2, Coffee, LogIn, LogOut } from "lucide-react";
import { api } from "@/lib/api";
import { DAY_STATUS, FLAG_LABEL, clockText, hoursText, timeLabel, type AttendanceMe } from "@/lib/attendance";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";

export const useAttendanceMe = (query = "") =>
  useQuery({
    queryKey: ["attendance", "me", query],
    queryFn: () => api<AttendanceMe>(`/attendance/me${query ? `?${query}` : ""}`),
    refetchInterval: 5 * 60_000,
  });

/**
 * The server's clock, ticking every second while `on`: the timer counts from the recorded punch, whatever the
 * device's clock says
 */
function useServerNow(serverNow: string | undefined, on: boolean) {
  const offset = useRef(0);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (serverNow) offset.current = new Date(serverNow).getTime() - Date.now();
  }, [serverNow]);
  useEffect(() => {
    if (!on) return;
    const tick = () => setNow(Date.now() + offset.current);
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

/**
 * Today's Attendance on the employee's dashboard: Punch In / Punch Out with server times and a live working-hours
 * timer. Shown only to roles that punch (never Super Admin or Admin). The shift lives on the server, so a reload,
 * a closed browser or signing in again picks it up where it was.
 */
export function AttendanceCard() {
  const queryClient = useQueryClient();
  const { data, isLoading } = useAttendanceMe();
  const now = useServerNow(data?.serverNow, !!data?.canPunch);
  const punch = useMutation({
    mutationFn: (action: "punch-in" | "punch-out") => api(`/attendance/${action}`, { method: "POST" }),
    onSuccess: (_d, action) => {
      toast.success(action === "punch-in" ? "Punched in" : "Punched out");
      queryClient.invalidateQueries({ queryKey: ["attendance"] });
      queryClient.invalidateQueries({ queryKey: ["notifications"] });
    },
    onError: (err: Error) => {
      toast.error(err.message);
      queryClient.invalidateQueries({ queryKey: ["attendance"] });
    },
  });

  if (isLoading) return <div className="card p-5"><Skeleton className="h-28" /></div>;
  if (!data?.canPunch) return null;
  const c = data.current;
  const tz = data.policy.timezone;
  const punchedIn = !!c.checkInAt && !c.checkOutAt && c.open;
  const done = !!c.checkInAt && !!c.checkOutAt;
  const [statusLabel, statusBadge] = DAY_STATUS[c.dayStatus] ?? ["—", "badge-gray"];
  const workedMs = c.checkInAt ? (c.checkOutAt ? new Date(c.checkOutAt).getTime() : now) - new Date(c.checkInAt).getTime() : 0;
  const breakMs = (c.breakMinutes ?? 0) * 60_000;
  const netMs = Math.max(0, workedMs - (done ? breakMs : 0));
  const dateText = new Intl.DateTimeFormat("en-IN", { timeZone: tz, weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(new Date(now));
  const clock = new Intl.DateTimeFormat("en-IN", { timeZone: tz, hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(now)).toUpperCase();
  const flags = c.flags.filter((f) => f === "LATE" || f === "EARLY_DEPARTURE" || f === "OVERTIME" || f === "PUNCH_ON_LEAVE");

  return (
    <section className="card p-5" aria-label="Today's attendance">
      <div className="flex flex-wrap items-start gap-3">
        <div className="icon-chip size-10 icon-chip-amber"><CalendarCheck className="size-5" /></div>
        <div className="min-w-[12rem] flex-1">
          <p className="font-semibold text-[15px]">Today&apos;s Attendance</p>
          <p className="text-sm text-muted-foreground">{dateText} · <span className="tabular-nums">{clock}</span></p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 basis-full sm:basis-auto">
          {flags.map((f) => <span key={f} className={`badge ${FLAG_LABEL[f][1]}`}>{FLAG_LABEL[f][0]}</span>)}
          <span className={`badge ${statusBadge}`}>{done ? "Punched Out" : statusLabel}</span>
        </div>
      </div>

      <div className="mt-4 pt-4 border-t border-border/60 grid grid-cols-2 sm:grid-cols-4 gap-4">
        <div>
          <p className="text-xs text-muted-foreground">Punch In</p>
          <p className={`text-lg font-bold tabular-nums ${c.checkInAt ? "text-emerald-600 dark:text-emerald-400" : ""}`}>{timeLabel(c.checkInAt, tz)}</p>
        </div>
        <div>
          <p className="text-xs text-muted-foreground">Punch Out</p>
          <p className="text-lg font-bold tabular-nums">{timeLabel(c.checkOutAt, tz)}</p>
        </div>
        <div>
          <p className="text-xs text-muted-foreground">Working Hours</p>
          <p className="text-lg font-bold tabular-nums text-primary-text" aria-live="off">{c.checkInAt ? clockText(netMs) : "00:00:00"}</p>
        </div>
        <div>
          <p className="text-xs text-muted-foreground flex items-center gap-1"><Coffee className="size-3" />Break</p>
          <p className="text-lg font-bold tabular-nums">{c.breakMinutes ? hoursText(c.breakMinutes) : "—"}</p>
        </div>
      </div>

      <div className="mt-4 grid grid-cols-1 sm:grid-cols-2 gap-3">
        <Button
          variant="secondary"
          className="h-11"
          disabled={!!c.checkInAt || punch.isPending}
          onClick={() => punch.mutate("punch-in")}
        >
          {c.checkInAt ? <><CheckCircle2 />Punched In</> : <><LogIn />Punch In</>}
        </Button>
        <Button className="h-11" disabled={!punchedIn || punch.isPending} onClick={() => punch.mutate("punch-out")}>
          <LogOut />{done ? "Punched Out" : "Punch Out"}
        </Button>
      </div>
      <p className="mt-3 text-xs text-muted-foreground">
        {done
          ? `Worked ${hoursText(c.netMinutes)} today${c.overtimeMinutes ? ` · ${hoursText(c.overtimeMinutes)} overtime` : ""}.`
          : punchedIn
            ? "Your shift keeps running if you close the browser or sign out."
            : `Office hours ${data.policy.officeStart}–${data.policy.officeEnd}.`}{" "}
        <Link href="/attendance" className="font-medium text-foreground hover:underline">My attendance</Link>
      </p>
    </section>
  );
}
