import { and, eq, gte, inArray, isNotNull, isNull, lt, lte, ne, sql } from 'drizzle-orm';
import { db } from '../db/index';
import { projects, tasks, users } from '../db/schema';
import { sendEmail, deadlineReminderTemplate } from '../services/emailService';
import { notifyMany } from '../services/activityService';
import { COORDINATOR_ROLES, STEP_RULES } from '../../lib/production';
import { taskNotificationLink } from '../lib/notificationLinks';

/**
 * Hourly: emails assignees of unfinished tasks due within the next 24 hours, and sends the in-app "upcoming deadline"
 * and "overdue" notifications. Each notification is keyed by task and deadline, so an hourly run never repeats one
 * and a moved deadline gets a fresh reminder.
 */
export async function runDeadlineReminders(): Promise<void> {
  const now = new Date();
  const in24h = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const due = await db
    .select({ id: tasks.id, title: tasks.title, deadline: tasks.deadline, assignedTo: tasks.assignedTo, email: users.email, projectName: projects.projectName, step: tasks.workflowStep })
    .from(tasks)
    .innerJoin(users, eq(users.id, tasks.assignedTo))
    .leftJoin(projects, eq(projects.id, tasks.projectId))
    .where(and(gte(tasks.deadline, now), lte(tasks.deadline, in24h), ne(tasks.status, 'COMPLETED'), isNull(tasks.archivedAt)));

  const tz = process.env.APP_TIMEZONE || 'Asia/Kolkata';
  const when = (d: Date | null) => d?.toLocaleString('en-IN', { timeZone: tz }) || '';
  // Every reminder opens its task (production workspace, project board or the employee's task board)
  const link = (t: { id: string; step: string | null; assignedTo: string | null }) => taskNotificationLink(t, t.assignedTo);

  // One INSERT for every reminder (duplicates skipped by dedupeKey) instead of one per task
  await notifyMany(
    due.flatMap((t) =>
      t.assignedTo && t.deadline
        ? [
            {
              userIds: [t.assignedTo],
              notification: {
                title: 'Upcoming deadline',
                body: `"${t.title}" in ${t.projectName || 'a project'} is due ${when(t.deadline)}`,
                type: 'task-deadline',
                link: link(t),
                dedupeKey: `deadline-soon:${t.id}:${t.deadline.toISOString()}`,
              },
            },
          ]
        : []
    )
  );

  // Overdue: the assignee and coordination hear once per task and deadline. On an employee board task (no
  // production step) the assignee is asked for the reason, and whoever gave the task hears it was missed.
  const overdue = await db
    .select({
      id: tasks.id, title: tasks.title, deadline: tasks.deadline, assignedTo: tasks.assignedTo, projectName: projects.projectName, step: tasks.workflowStep,
      giver: sql<string | null>`coalesce(${tasks.assignedBy}, ${tasks.createdBy})`,
      reasonGiven: sql<boolean>`EXISTS (SELECT 1 FROM task_overdue_reasons r WHERE r.task_id = ${tasks.id} AND r.missed_deadline = ${tasks.deadline})`,
    })
    .from(tasks)
    .leftJoin(projects, eq(projects.id, tasks.projectId))
    .where(and(lt(tasks.deadline, now), ne(tasks.status, 'COMPLETED'), isNotNull(tasks.assignedTo), isNull(tasks.archivedAt), gte(tasks.deadline, new Date(now.getTime() - 30 * 86_400_000))));
  if (overdue.length) {
    const coordinators = (
      await db.select({ id: users.id }).from(users).where(and(inArray(users.role, COORDINATOR_ROLES as never[]), eq(users.isActive, true)))
    ).map((u) => u.id);
    await notifyMany(
      overdue.flatMap((t) => {
        const isProduction = !!t.step && !!STEP_RULES[t.step];
        const key = `${t.id}:${t.deadline!.toISOString()}`;
        if (!t.step) {
          const where = t.projectName ? ` (${t.projectName})` : '';
          return [
            ...(t.reasonGiven
              ? []
              : [{
                  userIds: [t.assignedTo!],
                  notification: {
                    title: 'Deadline missed: reason required',
                    body: `"${t.title}"${where} was due ${when(t.deadline)}. Tell us why it isn't done yet.`,
                    type: 'task-reason-required',
                    link: link(t),
                    dedupeKey: `overdue:${key}`,
                  },
                }]),
            ...(t.giver && t.giver !== t.assignedTo
              ? [{
                  userIds: [t.giver],
                  notification: {
                    title: 'Task deadline missed',
                    body: `"${t.title}"${where} was due ${when(t.deadline)} and is still open`,
                    type: 'task-overdue',
                    link: taskNotificationLink(t, t.giver),
                    dedupeKey: `overdue-giver:${key}`,
                  },
                }]
              : []),
          ];
        }
        return [{
          userIds: [t.assignedTo!, ...(isProduction ? coordinators : [])],
          notification: {
            title: 'Overdue task',
            body: `"${t.title}" in ${t.projectName || 'a project'} was due ${when(t.deadline)}`,
            type: 'task-overdue',
            link: link(t),
            dedupeKey: `overdue:${key}`,
          },
        }];
      })
    );
  }

  await Promise.all(
    // Staff who sign in by employee ID may have no email address
    due.flatMap((t) => (t.email ? [{ ...t, email: t.email }] : [])).map((t) =>
      sendEmail(
        t.email,
        'Task Deadline Reminder',
        deadlineReminderTemplate({
          taskName: t.title,
          projectName: t.projectName || 'Unknown',
          deadline: when(t.deadline),
        }),
        'deadline-reminder'
      )
    )
  );
}
