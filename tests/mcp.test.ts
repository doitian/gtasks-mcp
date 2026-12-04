import { describe, expect, test } from "bun:test";
import { createMcpHandler, type McpHttpHandler } from "@modelcontextprotocol/server";
import { createGtasksServer, type GtasksApi } from "../src/mcp";
import type { Task, TaskList } from "../src/tasks";

interface Call {
  listId?: string;
  args: unknown[];
}

function createApi(): GtasksApi & { calls: Record<string, Call[]> } {
  const calls: Record<string, Call[]> = { lists: [], list: [], add: [], edit: [], done: [], move: [] };
  const tasks: Task[] = [
    { id: "a", title: "Alpha #next @home" },
    { id: "b", title: "Beta", status: "completed" },
    { id: "a1", title: "Child", parent: "a" },
    { id: "a2", title: "Second child", parent: "a" },
  ];
  return {
    calls,
    lists: async (): Promise<TaskList[]> => {
      calls.lists.push({ args: [] });
      return [{ id: "list-1", title: "Work" }];
    },
    list: async (listId?: string) => {
      calls.list.push({ listId, args: [] });
      return tasks;
    },
    add: async (listId, title, parent, notes, previous, due) => {
      calls.add.push({ listId, args: [title, parent, notes, previous, due] });
      return { id: "new", title, parent: parent ?? undefined, due: due ?? undefined };
    },
    edit: async (listId, taskId, fields) => {
      calls.edit.push({ listId, args: [taskId, fields] });
      return { id: taskId, ...fields };
    },
    setDone: async (listId, taskId, done) => {
      calls.done.push({ listId, args: [taskId, done] });
      return { id: taskId, status: done ? "completed" : "needsAction" };
    },
    move: async (listId, taskId, options) => {
      calls.move.push({ listId, args: [taskId, options] });
      return { id: taskId, parent: options.parent ?? undefined };
    },
  };
}

function parseSse(text: string): Array<Record<string, any>> {
  const messages: Array<Record<string, any>> = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter(line => line.startsWith("data:"))
      .map(line => line.slice(5).trimStart())
      .join("\n");
    if (data) messages.push(JSON.parse(data));
  }
  return messages;
}

function createTestHandler(api: GtasksApi): McpHttpHandler {
  return createMcpHandler(() => createGtasksServer(api, { timeZone: "UTC" }));
}

async function rpc(
  handler: McpHttpHandler,
  body: Record<string, unknown>,
): Promise<Record<string, any>> {
  const response = await handler.fetch(
    new Request("https://tasks.example.com/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(body),
    }),
  );
  const text = await response.text();
  const messages = parseSse(text);
  expect(response.status).toBe(200);
  const message = messages.find(item => item.id === body.id);
  if (!message) throw new Error(`No response for ${String(body.id)} in ${text}`);
  return message;
}

async function initialize(handler: McpHttpHandler): Promise<void> {
  const message = await rpc(handler, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "gtasks-test", version: "1.0.0" },
    },
  });
  expect(message.result.serverInfo.name).toBe("gtasks");
}

let nextId = 10;
async function callTool(
  handler: McpHttpHandler,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Record<string, any>> {
  const message = await rpc(handler, {
    jsonrpc: "2.0",
    id: nextId++,
    method: "tools/call",
    params: { name, arguments: args },
  });
  return message.result;
}

describe("gtasks MCP tools", () => {
  test("lists the CLI-equivalent tools", async () => {
    const handler = createTestHandler(createApi());
    await initialize(handler);
    const message = await rpc(handler, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    expect(message.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      "gtasks_lists",
      "gtasks_list",
      "gtasks_add",
      "gtasks_edit",
      "gtasks_move",
      "gtasks_done",
      "gtasks_undone",
    ]);
  });

  test("lists task lists", async () => {
    const handler = createTestHandler(createApi());
    const result = await callTool(handler, "gtasks_lists");
    expect(result.structuredContent).toEqual({ lists: [{ id: "list-1", name: "Work" }] });
    expect(JSON.parse(result.content[0].text)).toEqual([{ id: "list-1", name: "Work" }]);
  });

  test("reads a list with cd and filters", async () => {
    const api = createApi();
    const handler = createTestHandler(api);
    const result = await callTool(handler, "gtasks_list", {
      list: "list-1",
      cd: "a",
      status: "needsAction",
      search: "child",
      token: ["#next"],
    });
    expect(api.calls.list[0]?.listId).toBe("list-1");
    expect(result.structuredContent.listId).toBe("list-1");
    expect(result.structuredContent.parent.id).toBe("a");
    expect(result.structuredContent.tasks).toEqual([]);
  });

  test("adds a task and resolves due dates", async () => {
    const api = createApi();
    const handler = createTestHandler(api);
    const result = await callTool(handler, "gtasks_add", {
      title: "New task",
      notes: "Details",
      due: "2026-09-14",
      parent: "a",
      list: "list-1",
    });
    expect(api.calls.add[0]).toEqual({
      listId: "list-1",
      args: ["New task", "a", "Details", undefined, "2026-09-14T00:00:00.000Z"],
    });
    expect(result.structuredContent).toEqual({
      id: "new",
      title: "New task",
      parent: "a",
      due: "2026-09-14T00:00:00.000Z",
    });
  });

  test("edits only supplied fields", async () => {
    const api = createApi();
    const handler = createTestHandler(api);
    const result = await callTool(handler, "gtasks_edit", {
      task_id: "a",
      notes: "",
      due: "",
    });
    expect(api.calls.edit[0]?.args).toEqual(["a", { notes: "", due: null }]);
    expect(result.structuredContent).toEqual({ id: "a", notes: "", due: null });
  });

  test("rejects an edit with no fields", async () => {
    const handler = createTestHandler(createApi());
    const result = await callTool(handler, "gtasks_edit", { task_id: "a" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("at least one");
  });

  test("moves a task and validates the destination", async () => {
    const api = createApi();
    const handler = createTestHandler(api);
    const moved = await callTool(handler, "gtasks_move", { task_id: "a2", parent: "a", previous: "a1" });
    expect(moved.structuredContent).toEqual({ id: "a2", parent: "a" });
    expect(api.calls.move[0]?.args).toEqual(["a2", { parent: "a", previous: "a1" }]);

    const invalid = await callTool(handler, "gtasks_move", { task_id: "a1" });
    expect(invalid.isError).toBe(true);
    expect(invalid.content[0].text).toContain("exactly one of parent or root");
  });

  test("completes and reopens tasks", async () => {
    const api = createApi();
    const handler = createTestHandler(api);
    const done = await callTool(handler, "gtasks_done", { task_id: "a" });
    const undone = await callTool(handler, "gtasks_undone", { task_id: "b", list: "list-2" });
    expect(done.structuredContent.status).toBe("completed");
    expect(undone.structuredContent.status).toBe("needsAction");
    expect(api.calls.done).toEqual([
      { listId: "@default", args: ["a", true] },
      { listId: "list-2", args: ["b", false] },
    ]);
  });

  test("turns API failures into tool errors", async () => {
    const api = createApi();
    api.list = async () => {
      throw new Error("Google Tasks (500): boom");
    };
    const handler = createTestHandler(api);
    const result = await callTool(handler, "gtasks_list", {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("Google Tasks (500): boom");
  });

  test("rejects malformed token filters", async () => {
    const handler = createTestHandler(createApi());
    const result = await callTool(handler, "gtasks_list", { token: ["next"] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("#tag or @context");
  });
});