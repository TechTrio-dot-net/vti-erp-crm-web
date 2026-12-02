"use client";

import { useParams, useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { ArrowLeft, ExternalLink } from "lucide-react";
import { api } from "@/lib/api";
import { useAuthStore } from "@/store/auth";
import { canManageProduction } from "@/lib/production";
import { PROJECT_TYPES } from "@/lib/projectWorkflow";
import { Button } from "@/components/ui/button";
import { ErrorState } from "@/components/crm/ui";
import { ProductionPanel } from "@/components/production/ProductionPanel";

/** One project's production, for coordination and the admins who monitor it (pipeline, raw data, activity) */
export default function ProductionProjectPage() {
  const id = useParams()!.id as string;
  const router = useRouter();
  const role = useAuthStore((s) => s.user?.role ?? "");
  const { data, isError, error } = useQuery({
    queryKey: ["production", "pipeline", id],
    queryFn: () => api<{ project: { projectName: string; projectType: string | null; clientName: string } }>(`/production/projects/${id}/pipeline`),
  });
  if (isError) return <div className="page"><ErrorState message={(error as Error).message} /></div>;
  return (
    <div className="page space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="ghost" size="icon" onClick={() => router.back()} aria-label="Back"><ArrowLeft className="size-4" /></Button>
        <div className="flex-1 min-w-0">
          <h1 className="page-title">{data?.project.projectName ?? "Project"}</h1>
          <p className="page-subtitle">
            {data?.project.clientName}{data?.project.projectType ? ` · ${PROJECT_TYPES.find((t) => t.key === data.project.projectType)?.label ?? data.project.projectType}` : ""}
          </p>
        </div>
        {canManageProduction(role) && (
          <Button asChild variant="outline"><Link href={`/projects/${id}`}><ExternalLink className="size-4" />Project settings</Link></Button>
        )}
      </div>
      <ProductionPanel projectId={id} />
    </div>
  );
}
