"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useAuthStore } from "@/store/auth";
import { ErrorState, LoadingBlock, PageHeader } from "@/components/crm/ui";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AttendanceCard, useAttendanceMe } from "@/components/attendance/AttendanceCard";
import { MyAttendance } from "@/components/attendance/MyAttendance";
import { ManageAttendance } from "@/components/attendance/ManageAttendance";
import { AttendanceSettings } from "@/components/attendance/AttendanceSettings";
import { LateDeductions } from "@/components/attendance/LateDeductions";

/**
 * Attendance: My Attendance for everyone who punches, Daily Attendance for HR, Admin, Super Admin (who enter and
 * correct it), managers and coordination (who see it), and the attendance settings for HR.
 */
export default function AttendancePage() {
  const router = useRouter();
  const pathname = usePathname() ?? "/attendance";
  const params = useSearchParams()!;
  const userId = useAuthStore((s) => s.user?.id);
  const { data, isLoading, isError, error } = useAttendanceMe();

  if (isError) return <div className="page"><ErrorState message={(error as Error).message} /></div>;
  if (isLoading || !data || !userId) return <div className="page"><LoadingBlock rows={6} /></div>;

  const tabs = [
    ...(data.canPunch ? [["mine", "My Attendance"]] : []),
    ...(data.canViewTeam ? [["manage", data.canManage ? "Manage Attendance" : "Team Attendance"]] : []),
    ...(data.canManage ? [["late", "Late Deductions"], ["settings", "Settings"]] : []),
  ] as Array<[string, string]>;
  if (!tabs.length) return <div className="page"><ErrorState message="Attendance isn't part of your role" /></div>;
  const requested = params.get("tab") ?? (params.get("date") && !data.canViewTeam ? "mine" : null);
  const tab = tabs.some(([k]) => k === requested) ? requested! : tabs[0][0];
  const setTab = (next: string) => {
    const q = new URLSearchParams(params.toString());
    q.set("tab", next);
    router.replace(`${pathname}?${q}`, { scroll: false });
  };
  const day = params.get("date");

  return (
    <div className="page space-y-6">
      <PageHeader
        title="Attendance"
        subtitle={data.canManage ? "Punches, biometric machine entries and corrections. Task timers never mark anyone present." : "Your punches, working hours and attendance history."}
      />
      {tab === "mine" && <AttendanceCard />}
      <Tabs value={tab} onValueChange={setTab}>
        {tabs.length > 1 && (
          <TabsList>
            {tabs.map(([k, label]) => <TabsTrigger key={k} value={k}>{label}</TabsTrigger>)}
          </TabsList>
        )}
        {data.canPunch && <TabsContent value="mine" className="mt-4"><MyAttendance userId={userId} /></TabsContent>}
        {data.canViewTeam && (
          <TabsContent value="manage" className="mt-4">
            <ManageAttendance
              onReviewLate={() => setTab("late")}
              key={`${day}-${params.get("userId")}-${params.get("issues")}`}
              initialFilters={{
                ...(day && { from: day, to: day }),
                ...(params.get("userId") && { userId: params.get("userId")! }),
                ...(params.get("issues") && { issues: "1" }),
              }}
            />
          </TabsContent>
        )}
        {data.canManage && <TabsContent value="late" className="mt-4"><LateDeductions initialMonth={params.get("month")} /></TabsContent>}
        {data.canManage && <TabsContent value="settings" className="mt-4"><AttendanceSettings /></TabsContent>}
      </Tabs>
    </div>
  );
}
