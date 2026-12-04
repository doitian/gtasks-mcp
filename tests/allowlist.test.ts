import { describe, expect, test } from "bun:test";
import { isEmailAllowed, parseAllowedEmails } from "../src/allowlist";

describe("parseAllowedEmails", () => {
  test("splits on commas, semicolons, and whitespace", () => {
    expect(parseAllowedEmails(" A@Example.com, b@example.com;\n c@example.com ")).toEqual([
      "a@example.com",
      "b@example.com",
      "c@example.com",
    ]);
  });

  test("returns an empty list for missing values", () => {
    expect(parseAllowedEmails(undefined)).toEqual([]);
    expect(parseAllowedEmails("")).toEqual([]);
  });
});

describe("isEmailAllowed", () => {
  test("matches exact emails case-insensitively", () => {
    expect(isEmailAllowed("Me@Example.com", "me@example.com")).toBe(true);
    expect(isEmailAllowed("me@example.com", "other@example.com")).toBe(false);
  });

  test("matches only the exact domain for wildcards", () => {
    expect(isEmailAllowed("*@example.com", "a@example.com")).toBe(true);
    expect(isEmailAllowed("*@example.com", "a@sub.example.com")).toBe(false);
    expect(isEmailAllowed("*@example.com", "a@notexample.com")).toBe(false);
  });

  test("accepts @domain shorthand", () => {
    expect(isEmailAllowed("@example.com", "a@example.com")).toBe(true);
  });

  test("a bare wildcard allows every valid address", () => {
    expect(isEmailAllowed("*", "anyone@example.com")).toBe(true);
  });

  test("fails closed when the allow list is empty", () => {
    expect(isEmailAllowed(undefined, "me@example.com")).toBe(false);
    expect(isEmailAllowed("", "me@example.com")).toBe(false);
  });

  test("rejects malformed addresses", () => {
    expect(isEmailAllowed("*", "no-at-sign")).toBe(false);
    expect(isEmailAllowed("*", "trailing@")).toBe(false);
    expect(isEmailAllowed("*", "@example.com")).toBe(false);
  });

  test("does not perform suffix matches", () => {
    expect(isEmailAllowed("evil@example.com", "notevil@example.com")).toBe(false);
    expect(isEmailAllowed("@example.com", "a@badexample.com")).toBe(false);
  });
});