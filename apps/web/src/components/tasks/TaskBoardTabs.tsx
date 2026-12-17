"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useAuthStore } from "@/store/auth";
import { canManageTaskBoards, hasOwnTaskBoard } from "@/lib/projectBoard";
import { FolderKanban, StickyNote, UserCheck } from "lucide-react";

/** Switches between the Project Task Board, Assign Task (admins and coordination) and your own task board */
export function TaskBoardTabs() {
  const pathname = usePathname() ?? "";
  const role = useAuthStore((s) => s.user?.role ?? "");
  const tabs = [
    { href: "/tasks", label: "Project Board", icon: FolderKanban, show: role !== "CLIENT" },
    { href: "/tasks/team", label: "Assign Task", icon: UserCheck, show: canManageTaskBoards(role) },
    { href: "/my-tasks", label: "My Task Board", icon: StickyNote, show: hasOwnTaskBoard(role) },
  ].filter((t) => t.show);
  return (
    <nav className="inline-flex flex-wrap gap-1 rounded-xl border border-border bg-card p-1" aria-label="Task boards">
      {tabs.map(({ href, label, icon: Icon }) => {
        const active = pathname === href;
        return (
          <Link
            key={href}
            href={href}
            aria-current={active ? "page" : undefined}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors ${
              active ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground"
            }`}
          >
            <Icon className="size-4" />
            {label}
          </Link>
        );
      })}
    </nav>
  );
}

/** Dates and times in the business timezone, the one deadlines are entered in */
export const BUSINESS_TZ = "Asia/Kolkata";

export function ymdIn(date: string | Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: BUSINESS_TZ }).format(new Date(date));
}

export function hmIn(date: string | Date): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: BUSINESS_TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(date));
}

export function formatDay(date: string | Date, withYear = false): string {
  return new Date(date).toLocaleDateString("en-IN", { timeZone: BUSINESS_TZ, day: "numeric", month: "short", ...(withYear && { year: "numeric" }) });
}

export function formatDateTime(date: string | Date): string {
  return new Date(date).toLocaleString("en-IN", { timeZone: BUSINESS_TZ, day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
}

/** "Today", "Tomorrow", "Yesterday" or "13 Dec", plus the time when one was set */
export function deadlineLabel(deadline: string, hasTime: boolean): string {
  const day = ymdIn(deadline);
  const today = ymdIn(new Date());
  const shift = (n: number) => ymdIn(new Date(Date.now() + n * 86_400_000));
  const name = day === today ? "Today" : day === shift(1) ? "Tomorrow" : day === shift(-1) ? "Yesterday" : formatDay(deadline, day.slice(0, 4) !== today.slice(0, 4));
  if (!hasTime) return name;
  return `${name}, ${new Date(deadline).toLocaleTimeString("en-IN", { timeZone: BUSINESS_TZ, hour: "numeric", minute: "2-digit" })}`;
}
