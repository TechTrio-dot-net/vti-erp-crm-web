"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { AttendanceSettings as Settings } from "@/lib/attendance";
import { ErrorState, LoadingBlock } from "@/components/crm/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const FIELDS: Array<[keyof Settings, string, string, "time" | "number"]> = [
  ["officeStart", "Office start", "Punching in after this (plus the grace period) is a late arrival", "time"],
  ["officeEnd", "Office end", "Punching out before this (less the grace period) is an early departure", "time"],
  ["lateGraceMinutes", "Late grace (minutes)", "How late someone may punch in without counting as late", "number"],
  ["earlyGraceMinutes", "Early-leave grace (minutes)", "How early someone may punch out without counting as an early departure", "number"],
  ["fullDayMinutes", "Full day (minutes, after breaks)", "Working time above this is overtime", "number"],
  ["halfDayMinutes", "Half-day minimum (minutes, after breaks)", "A day with less working time is flagged as short hours", "number"],
  ["defaultBreakMinutes", "Default break (minutes)", "Taken off the working hours when no break is entered", "number"],
  ["lateMarksPerHalfDay", "Late arrivals per half-day deduction", "Every this many late arrivals in a month deduct half a day (3 → 6 lates = 1 day). 0 turns it off", "number"],
  ["punchOutReminderMinutes", "Punch-out reminder (minutes after office end)", "When to remind someone still punched in", "number"],
];

/** Office timings, grace periods and working-hour thresholds: HR, Admin and Super Admin edit them */
export function AttendanceSettings() {
  const queryClient = useQueryClient();
  const { data, isLoading, isError, error } = useQuery({ queryKey: ["attendance", "settings"], queryFn: () => api<Settings>("/attendance/settings") });
  const [form, setForm] = useState<Record<string, string> | null>(null);
  const [loaded, setLoaded] = useState<Settings | null>(null);
  if (data && data !== loaded) {
    setLoaded(data);
    setForm(Object.fromEntries(FIELDS.map(([k]) => [k, String(data[k])])));
  }
  const save = useMutation({
    mutationFn: () =>
      api<Settings>("/attendance/settings", {
        method: "PUT",
        body: JSON.stringify(Object.fromEntries(FIELDS.map(([k, , , type]) => [k, type === "number" ? Number(form![k]) : form![k]]))),
      }),
    onSuccess: () => {
      toast.success("Attendance settings saved");
      queryClient.invalidateQueries({ queryKey: ["attendance"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
  if (isError) return <ErrorState message={(error as Error).message} />;
  if (isLoading || !form || !data) return <LoadingBlock rows={4} />;

  return (
    <form
      className="card p-5 space-y-5 max-w-3xl"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <div>
        <p className="font-semibold">Attendance policy</p>
        <p className="text-sm text-muted-foreground">Times are office time ({data.timezone}). Weekly offs and holidays come from Leave Settings. Changes apply to every day straight away.</p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        {FIELDS.map(([key, label, hint, type]) => (
          <div key={key} className="space-y-1.5">
            <Label htmlFor={`att-${key}`}>{label}</Label>
            <Input
              id={`att-${key}`}
              type={type}
              min={type === "number" ? 0 : undefined}
              max={type === "number" ? 1440 : undefined}
              required
              value={form[key]}
              onChange={(e) => setForm((f) => ({ ...f!, [key]: e.target.value }))}
            />
            <p className="text-xs text-muted-foreground">{hint}</p>
          </div>
        ))}
      </div>
      <Button type="submit" disabled={save.isPending}>Save settings</Button>
    </form>
  );
}
