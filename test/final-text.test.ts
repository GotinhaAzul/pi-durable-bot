import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type FakeModel, type FakeReply, type FakeRequest, isChild, startFakeModel } from "./support/fake-model.ts";
import { pause, TestGateway, waitFor } from "./support/gateway.ts";

// A run that ends with its answer as the final assistant text instead of calling send: where people wait for an answer,
// the gateway posts that text once, as the bot's own message. A run that sent its answer adds nothing. A steer counts
// only in a DM: in a group, people may be talking among themselves.

let model: FakeModel;
let gateway: TestGateway;

/** The place of the wake in a request, for the first run's answer. */
function wakePlace(request: FakeRequest): string {
  const wake = request.messages.findLast((message) => message.role === "user")?.content ?? "";
  return /\b[a-z0-9][a-z0-9-]*:#[\w-]+/.exec(wake)?.[0] ?? "test:#general";
}

/**
 * "say it in text" leaves the answer as text; "send it" sends it. For the steer tests, the first run starts a child
 * that, once the test allows it, sets a timed wake for the same place: the wake starts a run there, and a second message
 * steers it.
 */
function script(request: FakeRequest): FakeReply {
  if (isChild(request)) {
    const ran = request.messages.some((message) => message.role === "tool");
    return ran ? { text: "done" } : { call: { name: "bash", arguments: { command: 'until [ -e child-wake ]; do sleep 0.1; done; pots wake --note "check"' } } };
  }
  const last = request.messages.at(-1);
  if (last?.role !== "user") {
    // The first run's task result: answer once, so that run ends with a send and not with text for its wake.
    if (last?.role === "tool" && /Started c\d+/.test(last.content)) return { call: { name: "send", arguments: { to: wakePlace(request), text: "on it" } } };
    return { text: "done" };
  }
  if (last.content.includes("start it")) return { call: { name: "task", arguments: { action: "start", title: "research", brief: "wake after a step" } } };
  if (last.content.includes("send it")) return { call: { name: "send", arguments: { to: wakePlace(request), text: "the answer is 42" } } };
  if (last.content.startsWith("[wake] wake from your child")) return { call: { name: "bash", arguments: { command: "until [ -e go ]; do sleep 0.1; done" } } };
  return { text: "the answer is 42" };
}

async function setUp(): Promise<void> {
  model = await startFakeModel(script);
  gateway = new TestGateway({ model, judge: "off" });
  await gateway.start();
}

afterEach(async () => {
  await gateway?.dispose();
  await model?.close();
  expect(gateway.output.filter((line) => /failed|unhandled/i.test(String(line.message)))).toEqual([]);
});

const idle = () => gateway.output.filter((line) => line.message === "agent idle").length;
const skips = () => gateway.output.filter((line) => line.message === "did not save the model's final text").length;
/** The main agent's request for a wake whose text starts with the given words. */
const mainWake = (start: string) =>
  model.requests.filter((request) => !isChild(request)).find((request) => request.messages.at(-1)?.role === "user" && request.messages.at(-1)!.content.startsWith(start));

/** Start a child in the place whose timed wake starts the main agent there; it waits for the steer or its own end. */
async function wakeFromChildIn(place: string): Promise<number> {
  const before = idle();
  gateway.say(place, "alice", "start it");
  const answered = () => gateway.query<{ n: number }>("SELECT count(*) AS n FROM gw_outbox WHERE text = 'on it' AND state = 'sent'")[0]!.n > 0;
  await waitFor(() => answered() && idle() > before, { what: "the first run's answer" });
  const ended = idle();
  writeFileSync(join(gateway.botDir, "workspace", "child-wake"), "");
  await waitFor(() => mainWake("[wake] wake from your child") !== undefined, { what: "the child's timed wake" });
  return ended;
}

describe("the model's final text", { timeout: 60_000 }, () => {
  it("is posted once in the DM where people wait for the answer", async () => {
    await setUp();
    const before = idle();
    const asked = gateway.say("dm-alice", "alice", "say it in text, please");
    const saved = () => gateway.output.some((line) => line.message === "saved the model's final text as a message" && line.place === "test:#dm-alice" && String(line.sendId).startsWith("auto:"));
    await waitFor(() => saved() && idle() > before, { what: "the saved answer" });
    expect(gateway.sent()[0]).toMatchObject({ place: "dm-alice", text: "the answer is 42" });
    expect(gateway.sent()[0]!.send_id).toMatch(/^auto:\d+$/);
    // Pots' own line answers the message people waited on: an email channel makes that an automatic reply.
    expect(gateway.query("SELECT answering FROM gw_outbox WHERE send_id LIKE 'auto:%'")).toEqual([{ answering: `test:#dm-alice/${asked}` }]);
    expect(saved()).toBe(true);
    await pause(1_000);
    expect(gateway.sent()).toHaveLength(1);
  });

  it("adds nothing after a run that sent its answer", async () => {
    await setUp();
    const before = idle();
    gateway.say("dm-alice", "alice", "send it, please");
    const answered = () => gateway.query<{ n: number }>("SELECT count(*) AS n FROM gw_outbox WHERE text = 'the answer is 42' AND state = 'sent'")[0]!.n > 0;
    await waitFor(() => answered() && idle() > before, { what: "the sent answer" });
    expect(gateway.sent()[0]).toMatchObject({ place: "dm-alice", text: "the answer is 42" });
    await pause(1_000);
    expect(gateway.sent()).toHaveLength(1);
    expect(gateway.query("SELECT send_id FROM gw_outbox WHERE send_id LIKE 'auto:%'")).toEqual([]);
  });

  it("counts a steer in a DM as someone waiting, and posts the final text once", async () => {
    await setUp();
    const ended = await wakeFromChildIn("dm-alice");
    gateway.say("dm-alice", "alice", "please say it in text");
    await waitFor(() => gateway.query("SELECT 1 FROM bot_wakes WHERE reason = 'steer'").length === 1, { what: "the steer" });
    writeFileSync(join(gateway.botDir, "workspace", "go"), "");
    const saved = () => gateway.output.some((line) => line.message === "saved the model's final text as a message" && line.place === "test:#dm-alice");
    await waitFor(() => saved() && idle() > ended, { what: "the saved answer" });
    const answer = gateway.sent().filter((record) => record.text === "the answer is 42");
    expect(answer).toHaveLength(1);
    expect(answer[0]).toMatchObject({ place: "dm-alice" });
    expect(answer[0]!.send_id).toMatch(/^auto:\d+$/);
    await pause(1_000);
    expect(gateway.sent().filter((record) => record.text === "the answer is 42")).toHaveLength(1);
  });

  it("does not count a steer in a group as someone waiting", async () => {
    await setUp();
    const ended = await wakeFromChildIn("general");
    // The first run's own end, in a place that only heard the message, is already a skip.
    await waitFor(() => skips() >= 1, { what: "the first run's end" });
    const skipped = skips();
    gateway.say("general", "alice", "please say it in text");
    await waitFor(() => gateway.query("SELECT 1 FROM bot_wakes WHERE reason = 'steer'").length === 1, { what: "the steer" });
    writeFileSync(join(gateway.botDir, "workspace", "go"), "");
    await waitFor(() => idle() > ended && skips() > skipped, { what: "the second run's end" });
    expect(gateway.sent().filter((record) => record.text === "the answer is 42")).toEqual([]);
    expect(gateway.query("SELECT send_id FROM gw_outbox WHERE send_id LIKE 'auto:%'")).toEqual([]);
    expect(gateway.output.filter((line) => line.message === "did not save the model's final text").at(-1)).toMatchObject({ why: "no place" });
    await pause(1_000);
    expect(gateway.sent().filter((record) => record.text === "the answer is 42")).toEqual([]);
  });
});
