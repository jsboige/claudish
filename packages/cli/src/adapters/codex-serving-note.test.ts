/**
 * Finish-the-mandate note (user decision 16/12). CLAUDISH_CODEX_SERVING_NOTE
 * appends a text to the `instructions` of every Responses-API payload, that is,
 * every serve by a GPT model, the nominal included. Unset means inert and the
 * payload is byte-identical to before.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  CODEX_SERVING_NOTE_PREFIX,
  CodexAPIFormat,
  resetCodexServingNoteTransitionForTest,
  resolveCodexServingNote,
  setCodexServingNoteEmitForTest,
  withCodexServingNote,
} from "./codex-api-format.js";

const ENV = "CLAUDISH_CODEX_SERVING_NOTE";
const saved = process.env[ENV];
const NOTE =
  "Operator instruction (user mandate 16/12): do not end your turn while the task you were given is unfinished.";

let lines: string[] = [];

beforeEach(() => {
  lines = [];
  resetCodexServingNoteTransitionForTest();
  setCodexServingNoteEmitForTest((line) => lines.push(line));
});

afterEach(() => {
  setCodexServingNoteEmitForTest(null);
  resetCodexServingNoteTransitionForTest();
  if (saved === undefined) delete process.env[ENV];
  else process.env[ENV] = saved;
});

function payloadFor(model: string, system: unknown): any {
  const request: any = { messages: [{ role: "user", content: "hi" }] };
  if (system !== undefined) request.system = system;
  return new CodexAPIFormat(model).buildPayload(request, [{ role: "user", content: "hi" }], []);
}

describe("resolveCodexServingNote", () => {
  test("unset, empty or blank is inert", () => {
    expect(resolveCodexServingNote(undefined)).toBeNull();
    expect(resolveCodexServingNote("")).toBeNull();
    expect(resolveCodexServingNote("   \n ")).toBeNull();
  });

  test("a value is trimmed and returned verbatim otherwise", () => {
    expect(resolveCodexServingNote(`  ${NOTE}  `)).toBe(NOTE);
  });
});

describe("withCodexServingNote", () => {
  test("no note leaves the instructions exactly as they were", () => {
    expect(withCodexServingNote("sys", null)).toBe("sys");
    expect(withCodexServingNote(undefined, null)).toBeUndefined();
    expect(withCodexServingNote("", null)).toBe("");
  });

  test("the note goes last, after a blank line", () => {
    expect(withCodexServingNote("sys", NOTE)).toBe(`sys\n\n${NOTE}`);
  });

  test("no instructions at all: the note becomes the instructions", () => {
    expect(withCodexServingNote(undefined, NOTE)).toBe(NOTE);
    expect(withCodexServingNote("", NOTE)).toBe(NOTE);
  });

  test("the note is never doubled when the instructions already carry it", () => {
    // A cascade _NOTE set to the same words lands in `system` before this.
    const withCascadeNote = `sys\n\n[failover notice] ${NOTE}`;
    expect(withCodexServingNote(withCascadeNote, NOTE)).toBe(withCascadeNote);
  });

  test("a non-string shape passes through untouched, never throws", () => {
    const odd = { weird: true };
    expect(withCodexServingNote(odd, NOTE)).toBe(odd);
  });
});

describe("CodexAPIFormat payload", () => {
  test("unset: the payload is unchanged, with or without a system prompt", () => {
    delete process.env[ENV];
    expect(payloadFor("cx@gpt-6.1-terra", "You are Claude Code.").instructions).toBe("You are Claude Code.");
    expect("instructions" in payloadFor("cx@gpt-6.1-terra", undefined)).toBe(false);
    expect(lines).toEqual([]);
  });

  test("set: a Claude Code system array gets the note after its last block", () => {
    process.env[ENV] = NOTE;
    const payload = payloadFor("cx@gpt-6.1-terra", [
      { type: "text", text: "billing header" },
      { type: "text", text: "You are Claude Code." },
    ]);
    expect(payload.instructions).toBe(`billing header\n\nYou are Claude Code.\n\n${NOTE}`);
  });

  test("set: every GPT model gets it, whatever the reason it serves (the adapter cannot tell)", () => {
    process.env[ENV] = NOTE;
    for (const model of ["cx@gpt-6.1-terra", "cx@gpt-6.2-sol", "cx@gpt-6.3-astra", "cx@gpt-6-luna", "gpt-6.1-terra"]) {
      expect(payloadFor(model, "sys").instructions).toBe(`sys\n\n${NOTE}`);
    }
  });

  test("set without any system prompt: the note alone is sent as instructions", () => {
    process.env[ENV] = NOTE;
    expect(payloadFor("cx@gpt-6-luna", undefined).instructions).toBe(NOTE);
  });

  test("the knob is re-read per request: a flip back to empty disarms the next payload", () => {
    process.env[ENV] = NOTE;
    expect(payloadFor("cx@gpt-6.1-terra", "sys").instructions).toBe(`sys\n\n${NOTE}`);
    process.env[ENV] = "";
    expect(payloadFor("cx@gpt-6.1-terra", "sys").instructions).toBe("sys");
  });

  test("the request body is not mutated: a retry rebuilds the same payload, never a doubled note", () => {
    process.env[ENV] = NOTE;
    const request: any = { system: "sys", messages: [{ role: "user", content: "hi" }] };
    const adapter = new CodexAPIFormat("cx@gpt-6.1-terra");
    const first = adapter.buildPayload(request, [{ role: "user", content: "hi" }], []);
    const second = adapter.buildPayload(request, [{ role: "user", content: "hi" }], []);
    expect(request.system).toBe("sys");
    expect(second.instructions).toBe(first.instructions);
    expect(second.instructions).toBe(`sys\n\n${NOTE}`);
  });
});

describe("transition line", () => {
  test("one line per transition, never per request, and the text is never printed", () => {
    process.env[ENV] = NOTE;
    payloadFor("cx@gpt-6.1-terra", "sys");
    payloadFor("cx@gpt-6.1-terra", "sys");
    payloadFor("cx@gpt-6.2-sol", "sys");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(new RegExp(`^\\${CODEX_SERVING_NOTE_PREFIX} armed len=${NOTE.length} sha256=[0-9a-f]{8}$`));
    expect(lines[0]).not.toContain("Operator instruction");

    process.env[ENV] = `${NOTE} More.`;
    payloadFor("cx@gpt-6.1-terra", "sys");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/^\[CodexServingNote\] changed len=\d+ sha256=[0-9a-f]{8}$/);

    delete process.env[ENV];
    payloadFor("cx@gpt-6.1-terra", "sys");
    payloadFor("cx@gpt-6.1-terra", "sys");
    expect(lines).toEqual([lines[0], lines[1], "[CodexServingNote] disarmed"]);
  });

  test("a process that never arms the note prints nothing", () => {
    delete process.env[ENV];
    payloadFor("cx@gpt-6.1-terra", "sys");
    expect(lines).toEqual([]);
  });
});
