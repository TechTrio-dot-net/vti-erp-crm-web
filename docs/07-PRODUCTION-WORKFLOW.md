# Production Workflow — Development Report

Local development only; nothing has been deployed or committed. Date: 30 Nov 2026.

## 1. Summary

The ERP now runs production from project creation to the final deliverable, on top of the project steps and task
timing that already existed (uncommitted work in this checkout: project types, items, `task_status_periods`).
No second task system, timer or role was created.

| Area | What works |
|---|---|
| Client raw data | BDM (own projects) and Coordinator add briefs, requirements, files, links, brand guides, text and instructions. Uploader name, role, time, type and remarks are kept. Removal is a soft delete. Employees assigned on the project see it automatically. |
| Service workflows | Video production `script → shoot → video_edit`, Voice-over `script → recording → audio_edit`, Dubbing `translation → dubbing → mixing`. Coordinator skips optional, unstarted stages (script, editing). "Is editing required?" Yes = assign an editor, No = finish with the recording. No shoot task is created for voice-over or dubbing. |
| Assignment | Coordinator picks an employee from a list with today's attendance and workload (open, ongoing, in review, overdue, completed), sets priority, deadline, instructions and step details (shoot date and location, language, voice requirements, pronunciation, recording or editing instructions), for every item or one item. Several Artists can join a shoot, each with their own task. |
| Employee work | Start, live timer, submit (script text and/or documents; audio or video files or links; shoot report with footage path, external link and handover confirmation; an artist marks participation), receive feedback, resume, resubmit. Every version is kept. |
| Review | Preview (audio and video players, images, PDF) and download, approve, or request a revision with mandatory feedback. A videographer's shoot needs "footage handover confirmed". Nobody approves their own work. Only approved scripts and recordings are passed downstream. |
| Dashboards | Employee **My Tasks** dashboard, Coordinator **Production Control**, per-project **Production pipeline**, Admin **Production Overview** and **Attendance**. |
| Timeline, audit, notifications | Every action goes to the project timeline with a snapshot of actor name and role. In-app notifications are de-duplicated and link to the task. |

## 2. Workflows

```
Video:      Project → Raw data → [Script: assign → produce → review ⟲ revise → approve]
              → [Shoot: Videographer + Artist(s), each start → complete → coordinator verifies; handover confirmed]
              → [Video edit: assign → edit → upload → review ⟲ revise → approve] → Project completed
Voice-over: Project → Raw data → [Script (optional)] → [Recording: Artist → upload audio → review ⟲ → approve]
              → Is editing required? Yes: [Audio edit: Editor → upload → approve] · No: skip → Project completed
Dubbing:    Project → References → [Translation/adaptation (optional)] → [Dubbing: Artist → upload → review ⟲ → approve]
              → Editing required? Yes: [Mixing: Editor] · No: skip → Project completed
```

Task lifecycle (each employee's task is separate; the project status is kept apart):

```
Waiting (BACKLOG: earlier stage not approved) → Pending (TO_DO) → In Production (IN_PROGRESS) → In Review (REVIEW) → Completed
                                                                     ↑                              │
                                                                     └── Revision Required (REVISION) ←┘  (feedback required)
```

A stage is done when all its tasks are approved. The next stage for that item then becomes Pending. The project
completes when every task is done.

## 3. Database (migration `drizzle/0020_production_workflow.sql`, additive only)

| Change | Purpose |
|---|---|
| `tasks` + `production_role`, `assigned_at`, `assigned_by`, `revision_count`, `details jsonb` | Role, assignment time, revisions, step details |
| `tasks` status value `REVISION` (text column, no enum change) | Revision Required |
| Partial unique index `tasks_step_item_assignee_unique` | The same person can't be assigned twice to one step of one item |
| Index `tasks(assigned_to, deadline)` | Dashboards and deadlines |
| New `project_raw_data` | Client raw data, soft-deletable, with a snapshot of the uploader's name and role |
| New `task_submissions` | Versions, files (ids into the existing `files` table), links, footage path, handover, review status, reviewer, feedback |
| New `attendance` (unique user + date) | Check-in and check-out, status (Present / Absent / Leave / Half day), note, marked by |
| `notifications` + `dedupe_key` with a partial unique index | Each event notifies each user once |
| Index `activities(entity_id)` | Task activity lookups |

The project timeline reuses the existing `activities` table. Production sessions and review sessions reuse the
existing `task_status_periods` (trigger from migration 0019). Files reuse the existing `files` table and
storage (local disk in development, R2 in production). No binary data is stored in the database.

## 4. Task timer

- The timer is the existing database trigger: every status change closes the open period and opens a new one,
  in the same transaction as the change. The timer persists across browser refresh and sign-out/sign-in
  because it lives on the server.
- Production time is the sum of `IN_PROGRESS` periods. Review time is the sum of `REVIEW` periods. Waiting,
  Pending, Revision Required and time after completion count towards neither.
- `start` locks the task row (`SELECT … FOR UPDATE`). A second start (double click, second tab) gets 409, so a
  task never has two sessions running.
- Milestones are derived from the periods (`milestonesFrom` in `server/lib/taskTiming.ts`):
  - creation, assignment, production start and end
  - review start and end, every revision request, the latest revision production start
  - approval and completion
  - production, review and total time, and turnaround
- Verified with the brief's example: production 60 + 25 + 10 = **95 min**, review 30 + 15 = **45 min**,
  total **140 min**.

## 5. API (all under `/api`, all validated server-side)

| Method & path | Who |
|---|---|
| `GET /production/me/dashboard` | Employee: counts, active tasks, production time, today's attendance |
| `GET /production/tasks` (`?scope=all` for monitors) — filters: project, client, status, priority, step, role, employee, service type, deadline/assigned/completed/created date ranges, overdue, due today, search; paginated | Employee (own) / Coordinator, Admin |
| `GET /production/tasks/:id` | Assignee, Coordinator, Admin |
| `POST /production/tasks/:id/start` · `/submit` · `/notes` | Assignee (notes also Coordinator) |
| `POST /production/tasks/:id/approve` · `/request-revision` · `/reassign`, `PATCH /production/tasks/:id` | Coordinator, Super Admin, Management, Project Manager |
| `GET /production/employees?step=|roles=` | Coordinator, Admin |
| `GET /production/projects` (paginated), `GET /production/projects/:id/pipeline`, `GET /production/projects/:id/activity` | Coordinator, Admin |
| `POST /production/projects/:id/assign`, `POST /production/projects/:id/steps/:key/skip` | Coordinator, Super Admin, Management, Project Manager |
| `GET/POST /production/projects/:id/raw-data`, `DELETE /production/raw-data/:id` | Read: anyone on the project. Write: Coordinator, BDM of the project |
| `POST /production/files`, `GET /production/files/:id[?download=1]`, `GET /production/files/:id/link` | Access checked per file |
| `GET /production/overview` | Coordinator, Admin |
| `GET /attendance/me`, `POST /attendance/check-in`, `POST /attendance/check-out` | Any staff |
| `GET /attendance`, `PUT /attendance/:userId/:date` | View: Admin, HR, Project Manager, Coordinator (production staff only). Mark: Super Admin, Management, Admin, HR |

## 6. Frontend routes

| Route | For |
|---|---|
| `/production` | Script Writer, Videographer, Artist, Video Editor: My Tasks. Production roles now land here after sign-in. |
| `/production/tasks/[id]` | Task workspace, with the review panel for coordination |
| `/production/manage` | Coordinator: awaiting review, projects, team & attendance, all tasks |
| `/production/projects/[id]` and a new section on `/projects/[id]` | Pipeline, client raw data, activity timeline. BDMs see the raw-data section on the project page. |
| `/production/admin` | Admin and Super Admin overview with filters |
| `/production/attendance` | Attendance |

The existing Kanban (`/tasks`), dashboard and project grid show the new "Changes requested" (`REVISION`) status.
The sidebar has a new **Production** section, shown by role.

## 7. Permissions

- **Script Writer / Videographer / Artist / Video Editor**: only their own tasks. They see a project's raw data
  and approved work only while they hold a task on it. They are now refused on the generic `/api/files`,
  `/api/tasks` and `/api/projects` endpoints.
- **File access**:
  - Monitors may open any file.
  - Others may open raw data, their own uploads, files of their own task, and files in approved submissions.
  - A submission under review is visible only to its author and coordination.
- **Coordinator, Super Admin, Management, Project Manager**: manage production on every project. This matches
  the existing project permissions; there is no per-project coordinator assignment.
- **VTI_ADMIN / ADMIN**: view everything but can't approve. Their role has no project-management permission.
- **BDM (SALES)**: raw data on projects they created, or for clients from their leads.
- **Uploads**:
  - Only an allow-listed set of extensions is accepted, and the MIME type must match the extension.
  - Filenames are sanitized.
  - Size limit: 200 MB locally (`PRODUCTION_UPLOAD_MB`), about 4 MB on Vercel.
- **Links** in submissions and raw data must be `http(s)`.

## 8. Tests and checks (run locally)

| Check | Result |
|---|---|
| `vitest` full suite | **29 files, 219 tests passed** (212 before, plus 7 in `test/production.test.ts`) |
| New scenarios covered | 1 full video production with two revisions and the 95/45/140 timer check, 2 voice-over without editing, 3 dubbing with editing, 4 multiple employees with workload and attendance, 5 timer across refresh, new sign-in and 3 revision rounds, 6 security (401/403, own-approval, file access, bad uploads, filename sanitizing), reassignment and stage skipping |
| `tsc --noEmit` | Clean |
| `eslint` | Clean except one error in the untracked scratch file `apps/web/checkLocal.tmp.cjs`, which predates this work |
| `next build` | Succeeds; all `/production/*` routes built |
| Browser (local dev, local DB) | Writer: dashboard → start → refresh (timer kept) → submit. Coordinator: pipeline → review → request revision. Production Control, Overview and Attendance load. |

## 9. Known limitations

1. **Attendance**: there was no general attendance module, only BDM calling sessions and the BDM leave
   register. A small `attendance` table was added for everyone. The BDM leave register is read as Leave.
   BDM calling sessions are not changed and are not counted as attendance.
2. **Time per employee**: time is tracked per task. If a task is reassigned, the time already spent stays on
   the task, not with the previous person. A task taken from someone mid-session goes back to Pending, so the
   new person starts their own session.
3. **Production time is wall-clock time** while a task is In Production, as in the existing coordinator
   logic. There is no pause.
4. **Large videos on Vercel** are capped at about 4 MB per upload, because the existing storage path runs
   through the API. Editors can submit a link (Drive and similar) instead. Locally the limit is 200 MB.
5. **Coordinator scope**: coordinators see all projects, as before. There is no per-project coordinator field.
6. **Email**: only the existing emails are sent. New production events notify in-app.
7. **Upcoming and overdue reminders** are sent by the existing hourly job, which is turned off locally
   (`DISABLE_BACKGROUND_JOBS`). It runs through `/api/cron/tick`.
8. **Pre-existing**: the layout calls `/api/crm/bdms` for non-CRM roles and gets 403 (harmless console noise).

## 10. Running it locally

1. Start everything from the repository root: `pnpm dev`. This starts the local Postgres on port 5433 and
   the app on http://localhost:3000. `apps/web/.env.development.local` points the app at the **local** DB.
   `.env.local` points at the live Neon DB, so don't remove the development file.
2. Apply the migration if needed: `DATABASE_URL=postgresql://postgres:postgres@localhost:5433/voicetunes?sslmode=disable pnpm --filter @voicetunes/web db:migrate`.
   This was already applied to the local copy.
3. Test accounts in the local DB only:
   - Usernames: `prod.coordinator`, `prod.writer`, `prod.writer2`, `prod.camera`, `prod.artist`, `prod.editor`, `prod.admin`
   - Password: `LOCAL_PRODUCTION_TEST_PASSWORD` in `apps/web/.env.development.local` (gitignored)
   - Demo project: "Demo Launch Film"
4. Run the tests: `pnpm --filter @voicetunes/web test`. They use a throwaway embedded Postgres.

Before any production deployment:
- review the unique index in migration 0020 against live data (no duplicates were found locally)
- decide on per-project coordinators and the Vercel upload size
