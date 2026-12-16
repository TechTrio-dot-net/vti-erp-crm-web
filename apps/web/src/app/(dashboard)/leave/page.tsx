"use client";

import { useEffect, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { CalendarCheck, CalendarClock, CalendarDays, CalendarOff, CalendarX, Hourglass, Plane, Wallet } from "lucide-react";
import { api } from "@/lib/api";
import { fmtDate } from "@/lib/crm";
import { UNPAID_REASON, UNPAID_RULE, approverRemarks, daysLabel, decidedBy, durationText, shortDay, takesPersonalLeave, useLeaveMe, type LeaveApplication } from "@/lib/leave";
import { useAuthStore } from "@/store/auth";
import { ErrorState, LoadingBlock, PageHeader, StatCard } from "@/components/crm/ui";
import { ApplyLeaveButton } from "@/components/leave/ApplyLeaveDialog";
import { LeaveActionDialog, type LeaveAction } from "@/components/leave/LeaveActionDialog";
import { LeaveActionButtons, LeaveApplicationDialog, LeaveStatusBadge } from "@/components/leave/LeaveApplicationDialog";
import { LeaveHistory } from "@/components/leave/LeaveHistory";

/**
 * My Leaves for everyone who takes leave. Super Admin and Admin don't: the page (also a direct link or a notification
 * link with ?application=) goes to Leave Management instead.
 */
export default function MyLeavesPage() {
  const role = useAuthStore((s) => s.user?.role);
  const router = useRouter();
  const params = useSearchParams();
  const personal = takesPersonalLeave(role);
  useEffect(() => {
    if (!role || personal) return;
    const application = params?.get("application");
    router.replace(application ? `/leave/manage?application=${encodeURIComponent(application)}` : "/leave/manage");
  }, [role, personal, params, router]);
  if (!role || !personal) return <div className="page"><LoadingBlock rows={4} /></div>;
  return <MyLeaves />;
}

function MyLeaves() {
  const router = useRouter();
  const pathname = usePathname() ?? "/leave";
  const params = useSearchParams()!;
  const openId = params.get("application");
  const [action, setAction] = useState<{ app: LeaveApplication; action: LeaveAction } | null>(null);
  const me = useLeaveMe();
  const apps = useQuery({ queryKey: ["leave", "mine"], queryFn: () => api<LeaveApplication[]>("/leave/my-applications") });
  const setOpen = (id: string | null) => router.replace(id ? `${pathname}?application=${id}` : pathname, { scroll: false });

  if (me.isError) return <div className="page"><ErrorState message={(me.error as Error).message} /></div>;
  const s = me.data?.stats;
  return (
    <div className="page space-y-6">
      <PageHeader title="My Leaves" subtitle={me.data ? `${me.data.profile.name} · ${me.data.profile.department ?? "No department"} · ${me.data.profile.designation}` : "Your leave balance and applications"}>
        <ApplyLeaveButton />
      </PageHeader>

      {!s ? <LoadingBlock rows={2} /> : (
        <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-8 gap-3 stagger">
          <StatCard label="Total Leaves" value={s.total} sub={`Entitlement ${me.data!.year}`} icon={CalendarDays} tone="blue" />
          <StatCard label="Available" value={s.available} sub="After pending" icon={Wallet} tone="green" />
          <StatCard label="Leaves Taken" value={s.taken} sub="Approved days" icon={Plane} tone="purple" />
          <StatCard label="Pending" value={s.pending} sub="Applications" icon={Hourglass} tone="amber" />
          <StatCard label="Approved" value={s.approved} icon={CalendarCheck} tone="green" />
          <StatCard label="Rejected" value={s.rejected} icon={CalendarX} tone="red" />
          <StatCard label="Upcoming" value={s.upcoming} icon={CalendarClock} tone="sky" />
          <StatCard label="Unpaid Leave" value={s.unpaid ?? 0} sub="Not approved" icon={CalendarOff} tone="red" />
        </div>
      )}

      {me.data && (me.data.unpaid ?? []).length > 0 && (
        <section className="card border-red-200 dark:border-red-500/30" aria-label="Unpaid leave">
          <div className="px-5 py-3 border-b border-border/50">
            <p className="text-[15px] font-semibold">Unpaid leave · {me.data.year} · {daysLabel(me.data.stats.unpaid)}</p>
            <p className="text-xs text-muted-foreground">{UNPAID_RULE} If one of these days was a mistake, ask HR to correct your attendance or apply for the leave.</p>
          </div>
          <ul className="divide-y divide-border/60">
            {me.data.unpaid.map((d) => (
              <li key={d.date} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-5 py-2.5 text-sm">
                <span className="w-24 font-medium tabular-nums">{fmtDate(d.date)}</span>
                <span className="badge badge-red">{d.days === 0.5 ? "Half day" : "Full day"}</span>
                <span className="text-muted-foreground">{UNPAID_REASON[d.reason]}</span>
                {d.applicationId && (
                  <button type="button" className="ml-auto text-xs underline underline-offset-2 hover:text-foreground text-muted-foreground" onClick={() => setOpen(d.applicationId)}>
                    View application
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {me.data && (
        <section className="card" aria-label="Leave balance by type">
          <div className="px-5 py-3 border-b border-border/50"><p className="text-[15px] font-semibold">Leave balance · {me.data.year}</p></div>
          <div className="grid gap-px bg-border/50 sm:grid-cols-2 lg:grid-cols-3">
            {me.data.balances.map((b) => (
              <div key={b.leaveTypeId} className="bg-card p-4 flex items-center gap-3">
                <div className="min-w-0 flex-1">
                  <p className="font-semibold truncate">{b.name} {!b.isPaid && <span className="badge badge-gray ml-1">Unpaid</span>}</p>
                  <p className="text-xs text-muted-foreground">
                    {b.tracked ? `${b.allocated} a year · ${b.used} taken · ${b.pending} pending` : `No limit · ${b.used} taken · ${b.pending} pending`}
                  </p>
                </div>
                <div className="text-right">
                  <p className="text-2xl font-bold tabular-nums">{b.tracked ? b.available : "—"}</p>
                  <p className="text-[11px] text-muted-foreground">available</p>
                </div>
              </div>
            ))}
          </div>
          {me.data.holidays.length > 0 && (
            <p className="px-5 py-3 text-xs text-muted-foreground border-t border-border/50">
              Upcoming holidays: {me.data.holidays.slice(0, 5).map((h) => `${h.name} (${shortDay(h.date)})`).join(" · ")}
            </p>
          )}
        </section>
      )}

      {apps.isError ? <ErrorState message={(apps.error as Error).message} /> : apps.isLoading ? <LoadingBlock rows={4} /> : (
        <LeaveHistory
          title="Leave history"
          rows={apps.data ?? []}
          empty="You haven't applied for leave yet. Use Apply for Leave to send your first application."
          onOpen={(a) => setOpen(a.id)}
          columns={[
            { key: "code", label: "Application ID", render: (a) => <span className="font-mono text-xs">{a.code}</span> },
            { key: "type", label: "Leave Type", render: (a) => a.leaveTypeName },
            { key: "applied", label: "Applied On", render: (a) => fmtDate(a.createdAt) },
            { key: "from", label: "From", render: (a) => shortDay(a.fromDate) },
            { key: "to", label: "To", render: (a) => shortDay(a.toDate) },
            { key: "days", label: "Total Days", render: (a) => durationText(a) },
            { key: "reason", label: "Reason", render: (a) => <span className="line-clamp-2">{a.reason}</span>, wide: true },
            { key: "status", label: "Status", render: (a) => <LeaveStatusBadge status={a.status} cancelRequested={!!a.cancelRequestedAt} /> },
            { key: "by", label: "Approved/Rejected By", render: (a) => decidedBy(a) ?? "—" },
            { key: "remarks", label: "Approver Remarks", render: (a) => <span className="line-clamp-2">{approverRemarks(a) ?? "—"}</span>, wide: true },
            { key: "actions", label: "Actions", render: (a) => <LeaveActionButtons application={a} onAction={(act) => setAction({ app: a, action: act })} /> },
          ]}
        />
      )}

      <LeaveApplicationDialog applicationId={openId} onClose={() => setOpen(null)} />
      <LeaveActionDialog application={action?.app ?? null} action={action?.action ?? null} onClose={() => setAction(null)} />
    </div>
  );
}
