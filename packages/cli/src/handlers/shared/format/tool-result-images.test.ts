/**
 * #224 — media nested inside a `tool_result` must never be JSON-stringified
 * into the tool message.
 *
 * The shape Claude Code produces when it reads a PNG with `Read` or when a
 * browser tool returns a screenshot. Before the fix, the base64 rode as TEXT
 * in the role:"tool" message (200 080 chars for a 200 000-char image), on
 * every later turn of the session, invisible to the vision decision and to
 * the #223 strip.
 *
 * The hoist itself (image parts lifted into a user message placed after the
 * tool messages) landed with the S3 lot-1 série (#27 / 84578c9 + 9f4488d).
 * This file pins what #224 adds on top: the reproduced shape end to end, the
 * #223 notice on a non-vision model, the document/no-source siblings that the
 * hoist cannot express, the simpleFormat wire, Codex/Responses survival, and
 * the Ollama text-only lane.
 */

// Port note (#641 R3c, v14). Tests-only port to `replatform/v14`. Kept: 4 tests
// (green on v14 `3dbb16bc1` by execution, names verbatim): the reproduced shape on
// the OpenAI wire, Codex/Responses, and the two Ollama text-only pins. Deferred: 5
// — the 4 "media the hoist cannot express" pins are RED on v14, and the non-vision
// pin needs two absent exports. Each cut carries its own note. The header above is
// main's: what it says this file pins is main's list, not v14's.
// Tracker: #1360.

import { describe, expect, test } from "bun:test";
import { CodexAPIFormat } from "../../../adapters/codex-api-format.js";
import { OllamaAPIFormat } from "../../../adapters/ollama-api-format.js";
import { convertMessagesToOpenAI } from "./openai-messages.js";

const B64 = "A".repeat(200_000);

function claudeRequestWithImageResult() {
  return {
    messages: [
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "x.png" } }],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: [
              {
                type: "image",
                source: { type: "base64", media_type: "image/png", data: B64 },
              },
            ],
          },
        ],
      },
    ],
  };
}

describe("#224 — the reproduced shape on the OpenAI wire", () => {
  test("the tool message holds a marker, not the base64; the image rides as a following user message", () => {
    const out = convertMessagesToOpenAI(claudeRequestWithImageResult(), "glm-5.3");
    const tool = out.find((m: any) => m.role === "tool");
    expect(tool?.content).toBe("[image returned; see following message]");
    expect(JSON.stringify(tool)).not.toContain("AAAA");

    // The image message sits AFTER the tool messages, as image_url parts.
    const toolAt = out.findIndex((m: any) => m.role === "tool");
    const imgMsg = out.find(
      (m: any) =>
        m.role === "user" && Array.isArray(m.content) && m.content[0]?.type === "image_url"
    );
    expect(imgMsg).toBeDefined();
    expect(out.indexOf(imgMsg!)).toBeGreaterThan(toolAt);
    expect(imgMsg?.content[0].image_url.url).toBe(`data:image/png;base64,${B64}`);
  });

  // COVERAGE DEFERRED (#641 R3c, v14). Main's file holds one more test here,
  // "on a non-vision model the #223 notice replaces the hoisted image"
  // (ComposedHandler's convert->strip order). It calls
  // `stripImageBlocksFromMessages` and reads `STRIPPED_IMAGE_PLACEHOLDER`; neither
  // is exported by handlers/composed-handler.ts on v14 (the file does not load with
  // them), so the test is not ported. Whether v14's own non-vision strip
  // ("Stripping image/document blocks (vision not supported)") keeps the notice is
  // not measured.
  // Tracker: #1360.
});

// COVERAGE DEFERRED (#641 R3c, v14) — RED on v14 `3dbb16bc1` by execution. Main's
// file holds one more describe here, "#224 — media the hoist cannot express" — 4
// tests (a document beside text; an image block with no source; one forwarded and
// one unforwardable image; the simpleFormat wire). Measured on v14: a PDF document
// beside text rides as JSON text with its base64, an image with no source rides as
// a JSON-stringified `[{"type":"image"}]`, the mixed result rides that same string
// and loses the forwarded marker, and the simpleFormat result is an empty
// "[Tool Result]: ". `convertMessagesToOpenAI` names a dropped image only inside
// `if (!resultText)`. It returns with main's delta, or is dropped with a decision.
// Tracker: #1360.

describe("#224 — Codex/Responses inherits the hoist", () => {
  test("the hoisted image survives buildPayload as input_image; function_call_output stays text", () => {
    const req = claudeRequestWithImageResult();
    const fmt = new CodexAPIFormat("gpt-5.6-sol");
    const payload = fmt.buildPayload(req, convertMessagesToOpenAI(req, "glm-5.3"), []);

    const input = payload.input as any[];
    const imageMsg = input.find(
      (i: any) =>
        i.type === "message" &&
        Array.isArray(i.content) &&
        i.content.some((p: any) => p.type === "input_image")
    );
    expect(imageMsg?.role).toBe("user");
    expect(imageMsg?.content.find((p: any) => p.type === "input_image")?.image_url).toBe(
      `data:image/png;base64,${B64}`
    );

    const fco = input.find((i: any) => i.type === "function_call_output");
    expect(fco?.output).toBe("[image returned; see following message]");
    expect(JSON.stringify(fco)).not.toContain("AAAA"); // the leak path was here
  });
});

describe("#224 — the Ollama text-only lane", () => {
  test("a nested image is counted and named, never serialized as base64", () => {
    const out = new OllamaAPIFormat("llama3.2:3").convertMessages({
      messages: [
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "t1",
              content: [
                { type: "text", text: "file dumped" },
                {
                  type: "image",
                  source: { type: "base64", media_type: "image/png", data: B64 },
                },
              ],
            },
          ],
        },
      ],
    });
    expect(out).toHaveLength(1);
    expect(out[0].content).toContain("[Tool Result]: file dumped");
    expect(out[0].content).toContain(
      "1 image/document part was present in this tool result but not forwarded: this lane carries text only."
    );
    expect(JSON.stringify(out)).not.toContain("AAAA");
  });

  test("a top-level image sibling gets the same named omission (it used to vanish silently)", () => {
    const out = new OllamaAPIFormat("llama3.2:3").convertMessages({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "look at this" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: B64 } },
          ],
        },
      ],
    });
    expect(out[0].content).toContain("look at this");
    expect(out[0].content).toContain(
      "1 image/document part was present in this message but not forwarded: this lane carries text only."
    );
    expect(JSON.stringify(out)).not.toContain("AAAA");
  });
});
