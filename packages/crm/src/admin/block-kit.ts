import type { blocks as blockSdk, elements as elementSdk } from "@emdash-cms/blocks/server";

// Emit the Block Kit shapes used by CRM without bundling the unused builders.
// EmDash validates the returned blocks at the sandbox boundary.
export const blocks = {
  header: (text) => ({ type: "header", text }),
  context: (text) => ({ type: "context", text }),
  section: (text, options) => ({
    type: "section",
    text,
    ...(options?.accessory !== undefined && { accessory: options.accessory }),
  }),
  fields: (fields) => ({ type: "fields", fields }),
  actions: (elements) => ({ type: "actions", elements }),
  form: ({ fields, submit, blockId }) => ({
    type: "form",
    fields,
    submit: { action_id: submit.actionId, label: submit.label },
    ...(blockId !== undefined && { block_id: blockId }),
  }),
  table: ({ columns, rows, pageActionId, nextCursor, emptyText }) => ({
    type: "table",
    columns,
    rows,
    page_action_id: pageActionId,
    ...(nextCursor !== undefined && { next_cursor: nextCursor }),
    ...(emptyText !== undefined && { empty_text: emptyText }),
  }),
  banner: ({ blockId, ...message }) => ({
    type: "banner",
    ...message,
    ...(blockId !== undefined && { block_id: blockId }),
  }),
  code: ({ blockId, ...content }) => ({
    type: "code",
    ...content,
    ...(blockId !== undefined && { block_id: blockId }),
  }),
} satisfies Pick<
  typeof blockSdk,
  "header" | "context" | "section" | "fields" | "actions" | "form" | "table" | "banner" | "code"
>;

type CrmElements = Pick<
  typeof elementSdk,
  "button" | "link" | "textInput" | "select" | "toggle" | "dateInput"
>;

export const elements: CrmElements = {
  button: (actionId, label, options) => ({
    type: "button",
    action_id: actionId,
    label,
    ...options,
  }),
  link: (label, target, options) => ({
    type: "link",
    label,
    target,
    ...(options?.appearance !== undefined && { appearance: options.appearance }),
  }),
  textInput: (actionId, label, options) => ({
    type: "text_input",
    action_id: actionId,
    label,
    ...(options?.initialValue !== undefined && { initial_value: options.initialValue }),
    ...(options?.placeholder !== undefined && { placeholder: options.placeholder }),
    ...(options?.multiline !== undefined && { multiline: options.multiline }),
  }),
  select: (actionId, label, options, initial) => ({
    type: "select",
    action_id: actionId,
    label,
    options,
    ...(initial?.initialValue !== undefined && { initial_value: initial.initialValue }),
  }),
  toggle: (actionId, label, options) => ({
    type: "toggle",
    action_id: actionId,
    label,
    ...(options?.description !== undefined && { description: options.description }),
    ...(options?.initialValue !== undefined && { initial_value: options.initialValue }),
  }),
  dateInput: (actionId, label, options) => ({
    type: "date_input",
    action_id: actionId,
    label,
    ...(options?.initialValue !== undefined && { initial_value: options.initialValue }),
    ...(options?.placeholder !== undefined && { placeholder: options.placeholder }),
  }),
};

export function buttonRow(...args: Parameters<CrmElements["button"]>) {
  return blocks.actions([elements.button(...args)]);
}

export function contextResponse(text: string) {
  return { blocks: [blocks.context(text)] };
}
