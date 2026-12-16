"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { useAuthStore } from "@/store/auth";
import { ErrorState, LoadingBlock } from "@/components/crm/ui";
import { useAttendanceMe } from "@/components/attendance/AttendanceCard";
import { ManageAttendance } from "@/components/attendance/ManageAttendance";

/**
 * One employee's attendance (opened from the Attendance overview, or a direct link): "Back to Attendance" returns to
 * the overview with its date, filters, search and scroll as they were. The API limits it to whom the viewer may see.
 */
export default function EmployeeAttendancePage() {
  const userId = useParams<{ userId: string }>()?.userId ?? "";
  const me = useAuthStore((s) => s.user?.id);
  const { data, isLoading, isError, error } = useAttendanceMe();
  const valid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId ?? "");

  if (isError) return <div className="page"><ErrorState message={(error as Error).message} /></div>;
  if (isLoading || !data || !me) return <div className="page"><LoadingBlock rows={6} /></div>;
  if (!valid || !data.canViewTeam) {
    return (
      <div className="page space-y-4">
        <Link href="/attendance" className="inline-flex items-center gap-1.5 text-sm font-medium text-muted-foreground hover:text-foreground"><ArrowLeft className="size-4" />Back to Attendance</Link>
        <ErrorState message={!valid ? "Employee not found" : "You can see only your own attendance"} />
      </div>
    );
  }
  return (
    <div className="page space-y-6">
      <ManageAttendance key={userId} employeeId={userId} />
    </div>
  );
}
