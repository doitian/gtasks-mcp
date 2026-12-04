import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { isValidTaskToken, listTasks, moveTask, parseDue, type Task, type TaskList } from "./tasks";

export interface GtasksApi {
  lists(): Promise<TaskList[]>;
  list(listId?: string): Promise<Task[]>;
  add(
    listId: string,
    title: string,
    parent?: string | null,
    notes?: string,
    previous?: string | null,
    due?: string | null,
  ): Promise<Task>;
  edit(listId: string, taskId: string, fields: Record<string, unknown>): Promise<Task>;
  setDone(listId: string, taskId: string, done: boolean): Promise<Task>;
  move(listId: string, taskId: string, options: { parent?: string | null; previous?: string | null }): Promise<Task>;
}

const LIST_ID = z.string().min(1).optional().describe("Task list ID. Defaults to @default.");
const TASK_ID = z.string().min(1).describe("Google task ID.");
const DUE = z
  .string()
  .optional()
  .describe("Due date: YYYY-MM-DD, today, tomorrow, or an empty string to clear the date.");
const NOTES = z.string().optional().describe("Task description. An empty string clears it.");

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function taskResult(task: Task): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(task, null, 2) }],
    structuredContent: task,
  };
}

function dataResult(data: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

function listsResult(lists: Array<{ id: string; name: string }>): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(lists, null, 2) }],
    structuredContent: { lists },
  };
}

function toolError(error: unknown): CallToolResult {
  return { isError: true, content: [{ type: "text", text: errorMessage(error) }] };
}

function checkFilters(options: { search?: string; token?: string[] }): void {
  if (options.search !== undefined && !options.search.trim()) throw new Error("search cannot be empty.");
  for (const token of options.token ?? []) {
    if (!isValidTaskToken(token)) {
      throw new Error("token requires a #tag or @context containing letters, numbers, underscores or hyphens.");
    }
  }
}

export function createGtasksServer(api: GtasksApi, options: { timeZone?: string } = {}): McpServer {
  const timeZone = options.timeZone ?? "UTC";
  const server = new McpServer(
    { name: "gtasks", version: "0.1.0" },
    {
      instructions:
        "Google Tasks with the same commands as the gtasks CLI. Tools map to CLI commands: lists, list, add, edit, move, done, undone. " +
        "Lists default to @default; use gtasks_lists to discover list IDs. Google task objects are returned as JSON. " +
        "Due dates accept YYYY-MM-DD, today, or tomorrow.",
    },
  );

  server.registerTool(
    "gtasks_lists",
    {
      title: "List task lists",
      description: "List every Google Tasks list with its ID and name. Equivalent to `gtasks lists --json`.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const lists = (await api.lists()).map(list => ({ id: list.id, name: list.title ?? "" }));
        return listsResult(lists);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "gtasks_list",
    {
      title: "Read tasks",
      description:
        "Read a list as a flat array of Google task objects, matching `gtasks list --json`. Optional `cd` selects a task subtree by ID or unique title. " +
        "Filters combine with AND and apply after cd; only matching tasks are returned, without ancestors.",
      inputSchema: z.object({
        list: LIST_ID,
        cd: z.string().min(1).optional().describe("Task ID or unique task title whose subtree to read."),
        status: z.enum(["needsAction", "completed"]).optional().describe("Filter by completion status."),
        search: z.string().optional().describe("Case-insensitive substring in title or notes."),
        token: z.array(z.string()).optional().describe("Exact #tag or @context tokens; repeat for AND."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ list, cd, status, search, token }) => {
      try {
        checkFilters({ search, token });
        const data = await listTasks(api, list ?? "@default", { cd, status, search, token });
        return dataResult({ ...data });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "gtasks_add",
    {
      title: "Add a task",
      description:
        "Create a task, matching `gtasks add`. Omit `parent` to add at the root of the list. Returns the created Google task object.",
      inputSchema: z.object({
        title: z.string().describe("Task title (required, non-empty)."),
        notes: NOTES,
        due: DUE,
        parent: z.string().min(1).optional().describe("Parent task ID. Omit to add at the list root."),
        list: LIST_ID,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ title, notes, due, parent, list }) => {
      try {
        if (!title.trim()) throw new Error("Task title cannot be empty.");
        const timestamp = parseDue(due, timeZone);
        const task = await api.add(list ?? "@default", title, parent ?? null, notes ?? "", undefined, timestamp);
        return taskResult(task);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "gtasks_edit",
    {
      title: "Edit a task",
      description:
        "Change supplied fields of a task, matching `gtasks edit`. Omitted fields stay unchanged; `notes: \"\"` and `due: \"\"` clear them. Returns the updated task.",
      inputSchema: z.object({
        task_id: TASK_ID,
        title: z.string().optional().describe("New title. Must be non-empty when supplied."),
        notes: NOTES,
        due: DUE,
        list: LIST_ID,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ task_id, title, notes, due, list }) => {
      try {
        if (title === undefined && notes === undefined && due === undefined) {
          throw new Error("edit requires at least one of title, notes, or due.");
        }
        if (title !== undefined && !title.trim()) throw new Error("Task title cannot be empty.");
        const fields: Record<string, unknown> = {};
        if (title !== undefined) fields.title = title;
        if (notes !== undefined) fields.notes = notes;
        if (due !== undefined) fields.due = parseDue(due, timeZone);
        const task = await api.edit(list ?? "@default", task_id, fields);
        return taskResult(task);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "gtasks_move",
    {
      title: "Move a task",
      description:
        "Move a task within its list, matching `gtasks move`. Supply exactly one of `parent` or `root: true`. `previous` places it after that sibling; omit to place first.",
      inputSchema: z.object({
        task_id: TASK_ID,
        parent: z.string().min(1).optional().describe("Destination parent task ID."),
        root: z.boolean().optional().describe("Set true to move the task to the list root."),
        previous: z.string().min(1).optional().describe("Place after this sibling task ID."),
        list: LIST_ID,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ task_id, parent, root, previous, list }) => {
      try {
        if ((parent !== undefined) === (root === true)) {
          throw new Error("move requires exactly one of parent or root.");
        }
        const task = await moveTask(api, list ?? "@default", task_id, { parent, root, previous });
        return taskResult(task);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  const completionTool = (name: string, title: string, done: boolean, description: string) => {
    server.registerTool(
      name,
      {
        title,
        description,
        inputSchema: z.object({ task_id: TASK_ID, list: LIST_ID }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      },
      async ({ task_id, list }) => {
        try {
          const task = await api.setDone(list ?? "@default", task_id, done);
          return taskResult(task);
        } catch (error) {
          return toolError(error);
        }
      },
    );
  };

  completionTool("gtasks_done", "Complete a task", true, "Mark a task completed, matching `gtasks done`. Returns the updated task.");
  completionTool("gtasks_undone", "Reopen a task", false, "Mark a task needsAction, matching `gtasks undone`. Returns the updated task.");

  return server;
}