"use client";

import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { useAuthStore } from "@/store/auth";

export type AppNotification = {
  id: string;
  title: string;
  body?: string | null;
  type?: string | null;
  link?: string | null;
  read?: boolean;
  createdAt: string;
};

/** The signed-in user's notifications: cached per user, so one person's list is never shown to another */
export function useNotificationsKey() {
  const userId = useAuthStore((s) => s.user?.id ?? null);
  return ["notifications", userId] as const;
}

/** Only in-app paths are followed; anything else (old imported data, a full URL) is not a link */
export function notificationHref(link: string | null | undefined): string | null {
  if (!link) return null;
  const href = link.trim();
  return href.startsWith("/") && !href.startsWith("//") ? href : null;
}

/** Opening a notification marks it read and goes to the page it is about (the task, lead or project) */
export function useOpenNotification() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const key = useNotificationsKey();
  return (n: AppNotification) => {
    if (!n.read) {
      queryClient.setQueryData<AppNotification[]>(key, (old) => old?.map((x) => (x.id === n.id ? { ...x, read: true } : x)));
      api(`/notifications/${n.id}/read`, { method: "PATCH" })
        .catch(() => {})
        .finally(() => {
          queryClient.invalidateQueries({ queryKey: ["notifications"] });
          queryClient.invalidateQueries({ queryKey: ["dashboard-me"] });
        });
    }
    const href = notificationHref(n.link);
    if (href) router.push(href);
  };
}
