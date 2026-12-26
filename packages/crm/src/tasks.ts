import {
  crmNumber,
  exactOptional as valExactOptional,
  object as valObject,
  crmBoolean,
  crmPicklist,
  crmString,
  withContactParse,
} from "../../shared/src/crm-validation.js";
import { validatedStorage } from "../../shared/src/validated-storage.js";
import { CRM_ADMIN_ROLE } from "../../astro/src/crm-file-types.js";
import type { PluginContext } from "emdash/plugin";
import type { CrmTask } from "../../shared/src/crm-workspace.js";

export const TASK_REMINDERS = "crm-task-reminders";
export { CRM_ADMIN_ROLE };
const CLAIM_MS = 5 * 60_000;
const BATCH_SIZE = 8;

const taskSchema = withContactParse(
  valObject({
    contactId: crmString,
    companyId: crmString,
    title: crmString,
    notes: crmString,
    startsAt: crmString,
    endsAt: valExactOptional(crmString),
    assignee: crmString,
    showInAgenda: crmBoolean,
    status: crmPicklist(["open", "complete"]),
    reminderState: crmPicklist(["off", "queued", "sending", "sent", "uncertain", "skipped"]),
    remindAt: valExactOptional(crmString),
    claimUntil: valExactOptional(crmNumber),
  }),
);

export function tasks(ctx: PluginContext) {
  return validatedStorage(ctx.storage.tasks, taskSchema);
}

export async function ensureTaskSchedule(ctx: PluginContext) {
  if (ctx.cron && !(await ctx.cron.list()).some(({ name }) => name === TASK_REMINDERS)) {
    await ctx.cron.schedule(TASK_REMINDERS, { schedule: "* * * * *" });
  }
}

export async function sendTaskReminders(ctx: PluginContext, scheduledAt: string) {
  if (!ctx.email || !ctx.users) {
    return;
  }
  const now = Date.parse(scheduledAt);
  if (!Number.isFinite(now)) {
    return;
  }
  const collection = tasks(ctx);
  const expired = await collection.query({
    where: { reminderState: "sending", claimUntil: { lte: now } },
    limit: BATCH_SIZE,
  });
  for (const { id } of expired.items) {
    const current = await collection.getVersioned(id);
    if (
      current?.value.reminderState === "sending" &&
      (current.value.claimUntil ?? Infinity) <= now
    ) {
      // Delivery has no idempotency key. A crashed sender may have delivered already.
      await collection.compareAndSet(id, current.revision, {
        ...current.value,
        reminderState: "uncertain",
      });
    }
  }

  const due = await collection.query({
    where: {
      status: "open",
      reminderState: "queued",
      remindAt: { lte: new Date(now).toISOString() },
    },
    orderBy: { remindAt: "asc" },
    limit: BATCH_SIZE,
  });
  for (const { id } of due.items) {
    const current = await collection.getVersioned(id);
    if (!current) {
      continue;
    }
    const task = current.value;
    if (
      task.status !== "open" ||
      task.reminderState !== "queued" ||
      !task.remindAt ||
      Date.parse(task.remindAt) > now
    ) {
      continue;
    }
    const user = await ctx.users.get(task.assignee);
    if (user?.role !== CRM_ADMIN_ROLE || Date.parse(task.startsAt) <= now) {
      await collection.compareAndSet(id, current.revision, { ...task, reminderState: "skipped" });
      continue;
    }
    const claimed = await collection.compareAndSet(id, current.revision, {
      ...task,
      reminderState: "sending",
      claimUntil: now + CLAIM_MS,
    });
    if (!claimed.applied) {
      continue;
    }
    let reminderState: CrmTask["reminderState"] = "sent";
    try {
      await ctx.email.send({
        to: user.email,
        subject: "CRM task reminder",
        text: `You have an upcoming task assigned to you. Open the CRM task agenda for details.\n${ctx.url(`/_emdash/admin/plugins/${ctx.plugin.id}/tasks`)}`,
      });
    } catch {
      reminderState = "uncertain";
      ctx.log.warn("CRM task reminder delivery could not be confirmed", { taskId: id });
    }
    await collection.compareAndSet(id, claimed.revision, { ...task, reminderState });
  }
}
