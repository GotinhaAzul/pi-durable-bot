import { afterEach, describe, expect, it } from "vitest";
import { type FakeModel, type FakeReply, type FakeRequest, startFakeModel } from "./support/fake-model.ts";
import { pause, TestGateway, waitFor } from "./support/gateway.ts";

// A run that ends with its answer as the final assistant text instead of calling send: where people wait for an answer,
// the gateway posts that text once, as the bot's own message. A run that sent its answer adds nothing.

let model: FakeModel;
let gateway: TestGateway;

/** "say it in text" leaves the answer as text; anything else sends it to the person. */
function script(request: FakeRequest): FakeReply {
  const last = request.messages.at(-1);
  if (last?.role !== "user") return { text: "done" };
  if (last.content.includes("say it in text")) return { text: "the answer is 42" };
  return { call: { name: "send", arguments: { to: "test:@alice", text: "the answer is 42" } } };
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

describe("the model's final text", { timeout: 60_000 }, () => {
  it("is posted once in the DM where people wait for the answer", async () => {
    await setUp();
    const before = idle();
    gateway.say("dm-alice", "alice", "say it in text, please");
    await waitFor(() => gateway.sent().length === 1 && idle() > before, { what: "the saved answer" });
    expect(gateway.sent()[0]).toMatchObject({ place: "dm-alice", text: "the answer is 42" });
    expect(gateway.sent()[0]!.send_id).toMatch(/^auto:\d+$/);
    expect(
      gateway.output.some((line) => line.message === "saved the model's final text as a message" && line.place === "test:#dm-alice" && String(line.sendId).startsWith("auto:")),
    ).toBe(true);
    await pause(1_000);
    expect(gateway.sent()).toHaveLength(1);
  });

  it("adds nothing after a run that sent its answer", async () => {
    await setUp();
    const before = idle();
    gateway.say("dm-alice", "alice", "send it, please");
    await waitFor(() => gateway.sent().length === 1 && idle() > before, { what: "the sent answer" });
    expect(gateway.sent()[0]).toMatchObject({ place: "dm-alice", text: "the answer is 42" });
    await pause(1_000);
    expect(gateway.sent()).toHaveLength(1);
    expect(gateway.query("SELECT send_id FROM gw_outbox WHERE send_id LIKE 'auto:%'")).toEqual([]);
  });
});
