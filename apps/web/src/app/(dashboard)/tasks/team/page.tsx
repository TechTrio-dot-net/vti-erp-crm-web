"use client";

import { useActingRole } from "@/lib/useRoles";
import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { api } from "@/lib/api";
import { useAuthStore } from "@/store/auth";
import { canManageTaskBoards } from "@/lib/projectBoard";
import { Skeleton } from "@/components/ui/skeleton";
import { ChevronRight, Clock, Users } from "lucide-react";
import { EmployeeTaskBoard } from "@/components/tasks/EmployeeTaskBoard";
import { TaskBoardTabs, formatDay } from "@/components/tasks/TaskBoardTabs";
import { useStaffLeave } from "@/lib/leave";
import { OnLeaveBadge } from "@/components/leave/StaffLeaveHints";

type RoleOption = { slug: string; name: string; employees: number };
type Employee = { id: string; name: string; initials: string | null; role: string; pending: number; overdue: number };
type ExtensionRequest = { id: string; taskId: string; description: string; proposedDeadline: string | null; reason: string; employeeId: string; employeeName: string };

/**
 * Assign Task: Select Role → Select Employee → their task board → Add Task. Admins and coordination only; the
 * roles come from the database, so a new role shows here as soon as someone holds it.
 */
export default function AssignTaskPage() {
  const router = useRouter();
  const pathname = usePathname() ?? "/tasks/team";
  const searchParams = useSearchParams()!;
  const role = useActingRole("work");
  const hydrated = useAuthStore((s) => s._hasHydrated);
  const manager = canManageTaskBoards(role);
  const selectedRole = searchParams.get("role") ?? "";
  const selectedUser = searchParams.get("user") ?? "";

  // Everyone else has just their own board
  useEffect(() => {
    if (hydrated && role && !manager) router.replace("/tasks");
  }, [hydrated, role, manager, router]);

  const go = (params: Record<string, string>) => {
    const next = new URLSearchParams(params).toString();
    router.replace(next ? `${pathname}?${next}` : pathname, { scroll: false });
  };

  const { data: roles, isLoading: rolesLoading, isError: rolesError } = useQuery({
    queryKey: ["employee-tasks", "roles"],
    queryFn: () => api<RoleOption[]>("/employee-tasks/roles"),
    enabled: manager,
  });
  const { data: employees, isLoading: employeesLoading } = useQuery({
    queryKey: ["employee-tasks", "employees", selectedRole],
    queryFn: () => api<Employee[]>(`/employee-tasks/employees?role=${encodeURIComponent(selectedRole)}`),
    enabled: manager && !!selectedRole,
  });
  const { data: requests } = useQuery({
    queryKey: ["employee-tasks", "extension-requests"],
    queryFn: () => api<ExtensionRequest[]>("/employee-tasks/extension-requests"),
    enabled: manager,
  });

  const { data: staffLeave } = useStaffLeave();

  if (!manager) return null;
  const roleName = roles?.find((r) => r.slug === selectedRole)?.name ?? selectedRole;
  const person = employees?.find((e) => e.id === selectedUser);

  return (
    <div className="page space-y-4">
      <div className="page-header flex-wrap gap-3">
        <div>
          <h1 className="page-title">Assign Task</h1>
          <p className="page-subtitle">Choose a role, then an employee, then add tasks to their board.</p>
        </div>
        <TaskBoardTabs />
      </div>

      {!!requests?.length && (
        <section className="card space-y-2 p-4" aria-label="Deadline extension requests">
          <h2 className="flex items-center gap-2 text-sm font-semibold"><Clock className="size-4 text-amber-600" />Deadline extension requests ({requests.length})</h2>
          <ul className="space-y-1 text-sm">
            {requests.slice(0, 8).map((r) => (
              <li key={r.id}>
                <Link href={`${pathname}?user=${r.employeeId}&task=${r.taskId}`} className="hover:underline">
                  <b>{r.employeeName}</b> · {r.description}
                  {r.proposedDeadline && <span className="text-muted-foreground"> · asks for {formatDay(r.proposedDeadline)}</span>}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Breadcrumb of the three steps */}
      <nav className="flex flex-wrap items-center gap-1 text-sm" aria-label="Steps">
        <button type="button" onClick={() => go({})} className={selectedRole || selectedUser ? "text-muted-foreground hover:text-foreground hover:underline" : "font-semibold"}>
          1. Select role
        </button>
        <ChevronRight className="size-4 text-muted-foreground" />
        {selectedRole ? (
          <button type="button" onClick={() => go({ role: selectedRole })} className={selectedUser ? "text-muted-foreground hover:text-foreground hover:underline" : "font-semibold"}>
            2. {roleName}
          </button>
        ) : (
          <span className="text-muted-foreground">2. Select employee</span>
        )}
        <ChevronRight className="size-4 text-muted-foreground" />
        <span className={selectedUser ? "font-semibold" : "text-muted-foreground"}>3. {person?.name ?? (selectedUser ? "Task board" : "Task board")}</span>
      </nav>

      {!selectedUser && !selectedRole && (
        <section aria-label="Roles">
          {rolesError && <p className="text-sm text-destructive">Could not load roles.</p>}
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
            {rolesLoading && [0, 1, 2, 3, 4, 5].map((i) => <Skeleton key={i} className="h-16 rounded-xl" />)}
            {roles?.map((r) => (
              <button key={r.slug} type="button" onClick={() => go({ role: r.slug })} className="card card-lift flex flex-col items-start gap-1 p-3 text-left">
                <span className="font-semibold">{r.name}</span>
                <span className="inline-flex items-center gap-1 text-xs text-muted-foreground"><Users className="size-3.5" />{r.employees} active</span>
              </button>
            ))}
          </div>
          {roles && roles.length === 0 && <p className="text-sm text-muted-foreground">No roles with active employees.</p>}
        </section>
      )}

      {selectedRole && !selectedUser && (
        <section aria-label={`Employees in ${roleName}`}>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {employeesLoading && [0, 1, 2].map((i) => <Skeleton key={i} className="h-16 rounded-xl" />)}
            {employees?.map((e) => (
              <button key={e.id} type="button" onClick={() => go({ role: selectedRole, user: e.id })} className="card card-lift flex items-center gap-3 p-3 text-left">
                <span className="avatar avatar-sm shrink-0">{(e.initials || e.name.slice(0, 2)).toUpperCase()}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-semibold">{e.name}</span>
                  <span className="text-xs text-muted-foreground">
                    {e.pending} pending{e.overdue > 0 && <span className="font-semibold text-red-600"> · {e.overdue} overdue</span>}
                  </span>
                  <span className="mt-1 block empty:hidden"><OnLeaveBadge leaves={staffLeave?.leaves} userId={e.id} today={staffLeave?.today} /></span>
                </span>
              </button>
            ))}
          </div>
          {employees && employees.length === 0 && <p className="text-sm text-muted-foreground">No active employees in this role.</p>}
        </section>
      )}

      {selectedUser && (
        <EmployeeTaskBoard
          key={selectedUser}
          userId={selectedUser}
          initialTaskId={searchParams.get("task")}
        />
      )}
    </div>
  );
}
