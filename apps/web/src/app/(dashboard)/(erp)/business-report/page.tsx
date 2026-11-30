"use client";

import { Suspense } from "react";
import { RequirePermission } from "@/components/erp/RequirePermission";
import { BusinessReport } from "@/components/erp/business-report/BusinessReport";

/** Daily Business Report: company-wide for admins, own figures for BDMs. The API enforces the same rule. */
export default function BusinessReportPage() {
  return (
    <RequirePermission permission={["business_report.view_all", "business_report.view_own"]}>
      <Suspense>
        <BusinessReport />
      </Suspense>
    </RequirePermission>
  );
}
