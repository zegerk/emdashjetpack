import { parse as valParse, safeParseCrm } from "../../../shared/src/crm-validation.js";
import { blocks, elements, buttonRow } from "./block-kit.js";
import type { BlockResponse } from "@emdash-cms/blocks/server";
import type { PluginContext } from "emdash/plugin";

import {
  crmAgendaFilter,
  crmSelection,
  crmTaskEditor,
  crmTaskScope,
} from "../../../shared/src/crm-workspace.js";
import type { CrmAgendaFilter, CrmTask, CrmTaskScope } from "../../../shared/src/crm-workspace.js";
import { CrmContactRecordSchema } from "../../../shared/src/crm-contacts.js";
import type { CrmAdminAction } from "../../../shared/src/crm-contacts.js";
import { generateRandomToken } from "../../../shared/src/crypto.js";
import { contacts } from "../contacts.js";
import { CRM_ADMIN_ROLE, ensureTaskSchedule, tasks } from "../tasks.js";
import { companies } from "./companies.js";
import { feedback, recordEdit } from "./records.js";

const PAGE_SIZE = 12;
const DAY_MS = 86_400_000;
const agenda = valParse(crmAgendaFilter, {});

async function taskLocation(ctx: PluginContext, scope: CrmTaskScope) {
  const [person, company] = await Promise.all([
    scope.contactId ? contacts(ctx).get(scope.contactId) : null,
    scope.companyId ? companies(ctx).get(scope.companyId) : null,
  ]);
  const contact = person ? CrmContactRecordSchema.parse(person) : null;
  return {
    valid: (!scope.contactId || Boolean(contact)) && (!scope.companyId || Boolean(company)),
    labels: [
      ...(contact ? [{ label: "Contact", value: contact.name || contact.email }] : []),
      ...(company ? [{ label: "Company", value: company.name }] : []),
    ],
  };
}

const taskList = (scope: CrmTaskScope) =>
  buttonRow("task-list", scope.contactId || scope.companyId ? "Related tasks" : "Task agenda", {
    value: scope,
  });

async function listTasks(
  ctx: PluginContext,
  filter: CrmAgendaFilter = agenda,
): Promise<BlockResponse> {
  const scope = { contactId: filter.contactId, companyId: filter.companyId };
  const location = await taskLocation(ctx, scope);
  if (!location.valid) {
    return {
      blocks: [taskList(agenda), blocks.context("The linked contact or company is unavailable.")],
    };
  }
  const from = filter.day ? `${filter.day}T00:00:00.000Z` : undefined;
  const to = from ? new Date(Date.parse(from) + DAY_MS).toISOString() : undefined;
  const related = Boolean(scope.contactId || scope.companyId);
  const { items, cursor } = await tasks(ctx).query({
    where: {
      ...(scope.contactId && { contactId: scope.contactId }),
      ...(scope.companyId && { companyId: scope.companyId }),
      ...(!related && filter.visibility === "agenda" && { showInAgenda: true }),
      ...(filter.status !== "all" && { status: filter.status }),
      ...(from && to && { startsAt: { gte: from, lt: to } }),
    },
    orderBy: { startsAt: "asc" },
    limit: PAGE_SIZE,
    ...(filter.cursor && { cursor: filter.cursor }),
  });
  const filterAction = `task-filter:${scope.contactId}:${scope.companyId}`;
  return {
    blocks: [
      ...(related
        ? [
            blocks.actions([
              scope.contactId
                ? elements.button("open", "Back to contact", { value: { id: scope.contactId } })
                : elements.button("company-open", "Back to company", {
                    value: { id: scope.companyId },
                  }),
            ]),
          ]
        : []),
      blocks.header(related ? "Related tasks" : "CRM task agenda"),
      ...(location.labels.length ? [blocks.fields(location.labels)] : []),
      buttonRow("task-new", "Add task", { value: scope, style: "primary" }),
      blocks.form({
        blockId: filterAction,
        fields: [
          elements.dateInput("day", "Starting on (UTC)", { initialValue: filter.day }),
          ...(!related
            ? [
                elements.select(
                  "visibility",
                  "Show",
                  [
                    { value: "agenda", label: "Agenda" },
                    { value: "all", label: "All tasks" },
                  ],
                  { initialValue: filter.visibility },
                ),
              ]
            : []),
          elements.select(
            "status",
            "Status",
            [
              { value: "open", label: "Open" },
              { value: "complete", label: "Completed" },
              { value: "all", label: "All statuses" },
            ],
            { initialValue: filter.status },
          ),
        ],
        submit: { actionId: filterAction, label: "Filter tasks" },
      }),
      ...items.map(({ id, data }) =>
        blocks.section(
          `${data.title} · ${data.startsAt.slice(0, 16).replace("T", " ")} UTC · ${data.status === "open" ? "Open" : "Completed"}`,
          { accessory: elements.button("task-open", "View task", { value: { id } }) },
        ),
      ),
      ...(items.length ? [] : [blocks.context("No tasks match this view.")]),
      ...(cursor ? [buttonRow("task-list", "Next page", { value: { ...filter, cursor } })] : []),
    ],
  };
}

function taskForm(actionId: string, assigneeEmail: string, task?: CrmTask) {
  const day = task?.startsAt.slice(0, 10) ?? new Date().toISOString().slice(0, 10);
  return blocks.form({
    blockId: actionId,
    fields: [
      elements.textInput("title", "Task name", { initialValue: task?.title ?? "" }),
      elements.textInput("notes", "Notes", { initialValue: task?.notes ?? "", multiline: true }),
      elements.dateInput("day", "Start date (UTC)", { initialValue: day }),
      elements.textInput("time", "Start time (UTC, HH:mm)", {
        initialValue: task?.startsAt.slice(11, 16) ?? "09:00",
      }),
      elements.dateInput("endDay", "End date (optional, UTC)", {
        initialValue: task?.endsAt?.slice(0, 10) ?? "",
      }),
      elements.textInput("endTime", "End time (optional, UTC, HH:mm)", {
        initialValue: task?.endsAt?.slice(11, 16) ?? "",
      }),
      elements.textInput("assignee", "Administrator email", { initialValue: assigneeEmail }),
      elements.toggle("showInAgenda", "Show in task agenda", {
        initialValue: task?.showInAgenda ?? true,
      }),
      elements.toggle("reminder", "Email the assignee 24 hours before", {
        initialValue: Boolean(task && task.reminderState !== "off"),
      }),
    ],
    submit: { actionId, label: task ? "Save task" : "Create task" },
  });
}

async function newTask(
  ctx: PluginContext,
  scope: CrmTaskScope,
  email: string,
): Promise<BlockResponse> {
  const location = await taskLocation(ctx, scope);
  if (!location.valid) {
    return { blocks: [taskList(agenda), blocks.context("Invalid task link.")] };
  }
  return {
    blocks: [
      taskList(scope),
      blocks.header("Add task"),
      ...(location.labels.length ? [blocks.fields(location.labels)] : []),
      taskForm(`task-create:${scope.contactId}:${scope.companyId}`, email),
    ],
  };
}

async function showTask(ctx: PluginContext, id: string): Promise<BlockResponse> {
  const saved = await tasks(ctx).getVersioned(id);
  if (!saved) {
    return feedback(await listTasks(ctx), "error", "Task unavailable.");
  }
  const task = saved.value;
  const [location, user] = await Promise.all([
    taskLocation(ctx, task),
    ctx.users?.get(task.assignee),
  ]);
  const scope = { contactId: task.contactId, companyId: task.companyId };
  return {
    blocks: [
      taskList(scope),
      blocks.header(task.title),
      blocks.fields([
        ...location.labels,
        { label: "Status", value: task.status === "open" ? "Open" : "Completed" },
        { label: "Reminder", value: task.reminderState },
      ]),
      taskForm(`task-save:${id}:${saved.revision}`, user?.email ?? "", task),
      buttonRow("task-status", task.status === "open" ? "Mark complete" : "Reopen task", {
        value: `task-status:${id}:${saved.revision}`,
      }),
    ],
  };
}

function scopeFromAction(actionId: string) {
  const [, contactId, companyId] = actionId.split(":");
  return safeParseCrm(crmTaskScope, { contactId, companyId });
}

async function saveTask(
  ctx: PluginContext,
  action: Extract<CrmAdminAction, { type: "form_submit" }>,
  email: string,
) {
  const edit = recordEdit(action.action_id, "task-save");
  const scope = scopeFromAction(action.action_id);
  if (!edit && (!action.action_id.startsWith("task-create:") || !scope.success)) {
    return;
  }
  const collection = tasks(ctx);
  const id = edit?.id ?? generateRandomToken(16);
  const stored = edit ? await collection.getVersioned(id) : null;
  const task = stored?.value;
  const linked = task ?? (scope.success ? scope.data : agenda);
  const response = () => (edit ? showTask(ctx, id) : newTask(ctx, linked, email));
  if (edit && (stored?.revision !== edit.revision || task?.reminderState === "sending")) {
    return feedback(
      await response(),
      "error",
      "The task changed or a reminder is being sent. Try again.",
    );
  }
  const parsed = safeParseCrm(crmTaskEditor, action.values);
  if (!parsed.success || !(await taskLocation(ctx, linked)).valid) {
    return feedback(
      await response(),
      "error",
      "Check the task name, dates, times, and linked record.",
    );
  }
  const fields = parsed.data;
  const user = await ctx.users?.getByEmail(fields.assignee.toLowerCase());
  if (user?.role !== CRM_ADMIN_ROLE) {
    return feedback(await response(), "error", "Choose an EmDash administrator as the assignee.");
  }
  const startsAt = `${fields.day}T${fields.time}:00.000Z`;
  const endsAt = fields.endDay ? `${fields.endDay}T${fields.endTime}:00.000Z` : undefined;
  const sameReminder =
    task?.startsAt === startsAt && task.assignee === user.id && task.reminderState !== "off";
  const remindAt = fields.reminder
    ? new Date(Date.parse(startsAt) - DAY_MS).toISOString()
    : undefined;
  if (remindAt && !sameReminder && Date.parse(remindAt) < Date.now()) {
    return feedback(
      await response(),
      "error",
      "Schedule the task at least 24 hours ahead to enable a reminder.",
    );
  }
  // Register before persisting a reminder so an activation or scheduling failure leaves no queued task.
  if (fields.reminder) {
    await ensureTaskSchedule(ctx);
  }
  const record: CrmTask = {
    title: fields.title,
    notes: fields.notes,
    assignee: user.id,
    startsAt,
    showInAgenda: fields.showInAgenda,
    contactId: linked.contactId,
    companyId: linked.companyId,
    status: task?.status ?? "open",
    ...(endsAt && { endsAt }),
    ...(remindAt && { remindAt }),
    reminderState: !remindAt ? "off" : sameReminder ? task.reminderState : "queued",
  };
  const saved = await collection.compareAndSet(id, edit?.revision ?? null, record);
  return feedback(
    await showTask(ctx, id),
    saved.applied ? "success" : "error",
    saved.applied ? "Task saved." : "The task changed. Review it and try again.",
  );
}

export async function taskAction(
  ctx: PluginContext,
  action: CrmAdminAction,
  email = "",
): Promise<BlockResponse | undefined> {
  if (action.type === "page_load") {
    if (action.page === "/tasks") {
      return listTasks(ctx);
    }
    return;
  }
  if (!action.action_id.startsWith("task-")) {
    return;
  }
  if (action.type === "form_submit") {
    if (action.action_id.startsWith("task-filter:")) {
      const scope = scopeFromAction(action.action_id);
      const filter = safeParseCrm(crmAgendaFilter, {
        ...action.values,
        ...(scope.success && scope.data),
      });
      if (filter.success) {
        return listTasks(ctx, { ...filter.data, cursor: undefined });
      }
      return feedback(await listTasks(ctx), "error", "Choose a valid date and task status.");
    }
    return saveTask(ctx, action, email);
  }
  if (action.action_id === "task-new") {
    const scope = safeParseCrm(crmTaskScope, action.value);
    return newTask(ctx, scope.success ? scope.data : agenda, email);
  }
  if (action.action_id === "task-open") {
    const selected = safeParseCrm(crmSelection, action.value);
    if (selected.success) {
      return showTask(ctx, selected.data.id);
    }
  }
  if (action.action_id === "task-status" && typeof action.value === "string") {
    const edit = recordEdit(action.value, "task-status");
    if (edit) {
      const collection = tasks(ctx);
      const saved = await collection.getVersioned(edit.id);
      if (saved?.revision === edit.revision && saved.value.reminderState !== "sending") {
        const changed = await collection.compareAndSet(edit.id, edit.revision, {
          ...saved.value,
          status: saved.value.status === "open" ? "complete" : "open",
        });
        if (changed.applied) {
          return showTask(ctx, edit.id);
        }
      }
      return feedback(await showTask(ctx, edit.id), "error", "The task changed. Try again.");
    }
  }
  const filter = safeParseCrm(crmAgendaFilter, action.value);
  return listTasks(ctx, filter.success ? filter.data : agenda);
}
