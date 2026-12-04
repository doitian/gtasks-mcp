import { describe, expect, test } from "bun:test";
import {
  filterListTasks,
  listTasks,
  matchTask,
  moveTask,
  parseDue,
  resolveTimeZone,
  subtreeIds,
  visibleTasks,
  type Task,
} from "../src/tasks";

const tasks: Task[] = [
  { id: "a", title: "Alpha #next @home", position: "a" },
  { id: "b", title: "Beta", notes: "proposal #waiting", position: "b" },
  { id: "a1", title: "Alpha child", parent: "a", position: "a" },
  { id: "a2", title: "Alpha done", parent: "a", status: "completed", position: "b" },
  { id: "a1x", title: "Grandchild", parent: "a1", position: "a" },
];

describe("parseDue", () => {
  test("returns undefined when the field is omitted", () => {
    expect(parseDue(undefined)).toBeUndefined();
  });

  test("clears the due date for an empty string", () => {
    expect(parseDue("")).toBeNull();
    expect(parseDue("  ")).toBeNull();
  });

  test("accepts YYYY-MM-DD and full timestamps", () => {
    expect(parseDue("2026-09-14")).toBe("2026-09-14T00:00:00.000Z");
    expect(parseDue("2026-09-14T10:00:00Z")).toBe("2026-09-14T00:00:00.000Z");
    expect(parseDue("[[2026-09-14]]")).toBe("2026-09-14T00:00:00.000Z");
  });

  test("rejects impossible dates", () => {
    expect(() => parseDue("2026-02-30")).toThrow("Invalid due date");
    expect(() => parseDue("next week")).toThrow("Invalid due date");
  });

  test("resolves today and tomorrow in the requested time zone", () => {
    const now = new Date("2026-01-01T20:00:00Z");
    expect(parseDue("today", "UTC", now)).toBe("2026-01-01T00:00:00.000Z");
    expect(parseDue("today", "Asia/Shanghai", now)).toBe("2026-01-02T00:00:00.000Z");
    expect(parseDue("tomorrow", "UTC", now)).toBe("2026-01-02T00:00:00.000Z");
    expect(parseDue("tomorrow", "Asia/Shanghai", now)).toBe("2026-01-03T00:00:00.000Z");
    expect(parseDue("TOMORROW", "UTC", now)).toBe("2026-01-02T00:00:00.000Z");
  });

  test("rolls over month and year boundaries", () => {
    expect(parseDue("tomorrow", "UTC", new Date("2026-12-31T12:00:00Z"))).toBe(
      "2027-01-01T00:00:00.000Z",
    );
  });
});

describe("resolveTimeZone", () => {
  test("defaults to UTC and ignores invalid zones", () => {
    expect(resolveTimeZone()).toBe("UTC");
    expect(resolveTimeZone("  ")).toBe("UTC");
    expect(resolveTimeZone("Not/AZone")).toBe("UTC");
    expect(resolveTimeZone("Asia/Shanghai")).toBe("Asia/Shanghai");
  });
});

describe("visibleTasks", () => {
  test("walks children in position order and hides completed tasks", () => {
    const rows = visibleTasks(tasks, null, "", false);
    expect(rows.map(row => [row.id, row.depth])).toEqual([
      ["a", 0],
      ["a1", 1],
      ["a1x", 2],
      ["b", 0],
    ]);
  });

  test("shows completed children when requested", () => {
    const rows = visibleTasks(tasks, null, "", true);
    expect(rows.map(row => row.id)).toEqual(["a", "a1", "a1x", "a2", "b"]);
  });

  test("scopes to a subtree", () => {
    expect(visibleTasks(tasks, "a", "", true).map(row => row.id)).toEqual(["a1", "a1x", "a2"]);
  });

  test("keeps ancestors of matches", () => {
    expect(visibleTasks(tasks, null, "grandchild", false).map(row => row.id)).toEqual([
      "a",
      "a1",
      "a1x",
    ]);
  });
});

describe("filterListTasks", () => {
  test("filters by status, search, and exact tokens", () => {
    expect(filterListTasks(tasks, { status: "completed" }).map(task => task.id)).toEqual(["a2"]);
    expect(filterListTasks(tasks, { search: "PROPOSAL" }).map(task => task.id)).toEqual(["b"]);
    expect(filterListTasks(tasks, { token: ["#next"] }).map(task => task.id)).toEqual(["a"]);
    expect(filterListTasks(tasks, { token: ["#next", "@home"] }).map(task => task.id)).toEqual(["a"]);
    expect(filterListTasks(tasks, { token: ["#nextish"] })).toEqual([]);
    expect(filterListTasks(tasks, { token: ["@home"] }).map(task => task.id)).toEqual(["a"]);
  });
});

describe("matchTask", () => {
  test("prefers an ID match", () => {
    expect(matchTask(tasks, "b").id).toBe("b");
  });

  test("prefers an exact title over a substring", () => {
    expect(matchTask([...tasks, { id: "c", title: "Alpha" }], "Alpha").id).toBe("c");
  });

  test("accepts a unique substring", () => {
    expect(matchTask(tasks, "grand").id).toBe("a1x");
  });

  test("reports missing and ambiguous names", () => {
    expect(() => matchTask(tasks, "nope")).toThrow("No task matches");
    expect(() => matchTask(tasks, "Alpha")).toThrow("Multiple tasks match");
  });
});

describe("subtreeIds", () => {
  test("includes descendants", () => {
    expect([...subtreeIds(tasks, ["a"])].sort()).toEqual(["a", "a1", "a1x", "a2"]);
  });
});

describe("listTasks", () => {
  const api = { list: async () => tasks };

  test("returns the CLI JSON shape without filters", async () => {
    const result = await listTasks(api, "@default");
    expect(result.listId).toBe("@default");
    expect(result.parent).toBeNull();
    expect(result.tasks).toEqual(tasks);
  });

  test("scopes to cd and then filters descendants", async () => {
    const result = await listTasks(api, "@default", { cd: "a", search: "grand" });
    expect(result.parent?.id).toBe("a");
    expect(result.tasks.map(task => task.id)).toEqual(["a1x"]);
    expect(result.tasks[0]?.parent).toBe("a1");
  });
});

describe("moveTask", () => {
  const makeApi = () => {
    const calls: Array<{ listId: string; taskId: string; options: unknown }> = [];
    return {
      calls,
      list: async () => tasks,
      move: async (listId: string, taskId: string, options: unknown) => {
        calls.push({ listId, taskId, options });
        return { ...tasks.find(task => task.id === taskId)!, parent: (options as { parent?: string }).parent };
      },
    };
  };

  test("requires exactly one destination", async () => {
    const api = makeApi();
    await expect(moveTask(api, "@default", "b", {})).rejects.toThrow("exactly one of parent or root");
    await expect(moveTask(api, "@default", "b", { parent: "a", root: true })).rejects.toThrow(
      "exactly one of parent or root",
    );
  });

  test("validates the task, parent, and previous sibling", async () => {
    const api = makeApi();
    await expect(moveTask(api, "@default", "missing", { root: true })).rejects.toThrow("No task with ID");
    await expect(moveTask(api, "@default", "b", { parent: "missing" })).rejects.toThrow("No parent");
    await expect(moveTask(api, "@default", "a", { parent: "a1" })).rejects.toThrow("under itself");
    await expect(moveTask(api, "@default", "b", { root: true, previous: "a1" })).rejects.toThrow(
      "destination's siblings",
    );
  });

  test("moves to the root and moves under a parent", async () => {
    const api = makeApi();
    await moveTask(api, "@default", "b", { root: true });
    expect(api.calls[0]).toEqual({ listId: "@default", taskId: "b", options: { parent: null, previous: null } });
    await moveTask(api, "@default", "a1x", { parent: "a", previous: "a2" });
    expect(api.calls[1]).toEqual({
      listId: "@default",
      taskId: "a1x",
      options: { parent: "a", previous: "a2" },
    });
  });
});