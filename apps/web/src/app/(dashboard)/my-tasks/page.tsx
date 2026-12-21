"use client";

import { useEffect } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useAuthStore } from "@/store/auth";
import { hasOwnTaskBoard } from "@/lib/projectBoard";

/** The old My Task Board address, kept for links and notifications: there is one Task Board now (/tasks) */
export default function MyTasksRedirect() {
  const task = useSearchParams()?.get("task");
  const router = useRouter();
  const role = useAuthStore((s) => s.user?.role ?? "");
  const hydrated = useAuthStore((s) => s._hasHydrated);
  useEffect(() => {
    if (!hydrated || !role) return;
    // Super Admin and Admin are never given tasks: they go to Assign Task instead
    router.replace(hasOwnTaskBoard(role) ? (task ? `/tasks?task=${encodeURIComponent(task)}` : "/tasks") : "/tasks/team");
  }, [hydrated, role, task, router]);
  return null;
}
