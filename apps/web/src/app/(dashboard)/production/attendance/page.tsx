import { redirect } from "next/navigation";

/** Attendance moved to its own page (/attendance); old links and bookmarks land on its team view */
export default function OldAttendancePage() {
  redirect("/attendance?tab=manage");
}
