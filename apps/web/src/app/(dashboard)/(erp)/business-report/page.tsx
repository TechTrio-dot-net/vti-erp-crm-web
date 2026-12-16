"use client";

import { Suspense } from "react";
import { RequirePermission } from "@/components/erp/RequirePermission";
import { BusinessReports } from "@/components/erp/business-report/BusinessReports";

/** Business Reports (Today / This Week / Monthly / Overall + Analytics): company-wide for admins, own figures for BDMs. The API enforces the same rule. */
export default function BusinessReportPage() {
  return (
    <RequirePermission permission={["business_report.view_all", "business_report.view_own"]}>
      <Suspense>
        <BusinessReports />
      </Suspense>
    </RequirePermission>
  );
}
