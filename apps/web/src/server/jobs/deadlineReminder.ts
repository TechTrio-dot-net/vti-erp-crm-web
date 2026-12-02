import { and, eq, gte, inArray, isNotNull, lt, lte, ne } from 'drizzle-orm';
import { db } from '../db/index';
import { projects, tasks, users } from '../db/schema';
import { sendEmail, deadlineReminderTemplate } from '../services/emailService';
import { notifyUsers } from '../services/activityService';
import { COORDINATOR_ROLES, STEP_RULES } from '../../lib/production';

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
    .where(and(gte(tasks.deadline, now), lte(tasks.deadline, in24h), ne(tasks.status, 'COMPLETED')));

  const tz = process.env.APP_TIMEZONE || 'Asia/Kolkata';
  const when = (d: Date | null) => d?.toLocaleString('en-IN', { timeZone: tz }) || '';
  const link = (t: { id: string; step: string | null }) => (t.step && STEP_RULES[t.step] ? `/production/tasks/${t.id}` : '/tasks');

  for (const t of due) {
    if (!t.assignedTo || !t.deadline) continue;
    await notifyUsers([t.assignedTo], {
      title: 'Upcoming deadline',
      body: `"${t.title}" in ${t.projectName || 'a project'} is due ${when(t.deadline)}`,
      type: 'task-deadline',
      link: link(t),
      dedupeKey: `deadline-soon:${t.id}:${t.deadline.toISOString()}`,
    });
  }

  // Overdue: the assignee and coordination hear once per task and deadline
  const overdue = await db
    .select({ id: tasks.id, title: tasks.title, deadline: tasks.deadline, assignedTo: tasks.assignedTo, projectName: projects.projectName, step: tasks.workflowStep })
    .from(tasks)
    .leftJoin(projects, eq(projects.id, tasks.projectId))
    .where(and(lt(tasks.deadline, now), ne(tasks.status, 'COMPLETED'), isNotNull(tasks.assignedTo), gte(tasks.deadline, new Date(now.getTime() - 30 * 86_400_000))));
  if (overdue.length) {
    const coordinators = (
      await db.select({ id: users.id }).from(users).where(and(inArray(users.role, COORDINATOR_ROLES as never[]), eq(users.isActive, true)))
    ).map((u) => u.id);
    for (const t of overdue) {
      const isProduction = !!t.step && !!STEP_RULES[t.step];
      await notifyUsers([t.assignedTo!, ...(isProduction ? coordinators : [])], {
        title: 'Overdue task',
        body: `"${t.title}" in ${t.projectName || 'a project'} was due ${when(t.deadline)}`,
        type: 'task-overdue',
        link: link(t),
        dedupeKey: `overdue:${t.id}:${t.deadline!.toISOString()}`,
      });
    }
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
