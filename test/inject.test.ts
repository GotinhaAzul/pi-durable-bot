import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type FakeModel, startFakeModel } from "./support/fake-model.ts";
import { TestGateway, waitFor } from "./support/gateway.ts";

// bot.json's inject, from outside: a real gateway runs the command as a wake goes out, puts its output at the start of
// the wake message, and stores that text with the wake.

let model: FakeModel;
let gateway: TestGateway;

afterEach(async () => {
  await gateway?.dispose();
  await model?.close();
});

const definitionFile = () => join(gateway.botDir, "bot.json");
const readDefinition = () => JSON.parse(readFileSync(definitionFile(), "utf8")) as Record<string, unknown>;

/** Change bot.json and wait until the running bot applies it. */
async function apply(change: (definition: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
  const applied = gateway.output.filter((line) => line.message === "definition applied").length;
  writeFileSync(definitionFile(), `${JSON.stringify(change(readDefinition()), null, 2)}\n`);
  await waitFor(() => gateway.output.filter((line) => line.message === "definition applied").length === applied + 1, { what: "the new definition" });
}

/** The text of the last wake the bot took. */
const lastWake = () => gateway.query<{ text: string }>("SELECT text FROM bot_wakes ORDER BY rowid DESC LIMIT 1")[0]!.text;

describe("bot.json inject", { timeout: 90_000 }, () => {
  it("leaves a bot without the key as it was, and puts the command's output at the start of the wake with it", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model, env: { DISPLAY: ":99" } });
    const script = join(gateway.botDir, "recall.mjs");
    writeFileSync(
      script,
      [
        'const text = process.argv[2] ?? "";',
        'if (text.includes("EMPTY")) process.exit(0);',
        'if (text.includes("FAIL")) { console.error("recall broke"); process.exit(3); }',
        'if (text.includes("SLOW")) { setTimeout(() => {}, 60_000); }',
        'else if (text.includes("BIG")) process.stdout.write("x".repeat(20_000));',
        'else process.stdout.write(`RECALL:${text}:DISPLAY=${process.env.DISPLAY ?? "none"}`);',
        "",
      ].join("\n"),
    );
    await gateway.start();

    // Without the key, the wake is exactly as it was.
    gateway.say("general", "alice", "hello without inject");
    await waitFor(() => gateway.sent().length === 1, { what: "the reply without inject" });
    expect(lastWake()).toMatch(/^\[wake\] no mention/);
    expect(lastWake()).not.toContain("RECALL");

    await apply((definition) => ({ ...definition, inject: { command: [process.execPath, script], timeoutMs: 500 } }));

    // The command gets the event's text, runs without the screen's DISPLAY, and its output starts the wake.
    gateway.say("general", "alice", "hello with inject");
    await waitFor(() => gateway.sent().length === 2, { what: "the reply with inject" });
    expect(lastWake()).toMatch(/^RECALL:hello with inject:DISPLAY=none\n\n\[wake\] no mention/);

    // Empty output, a failure and a timeout add nothing, as today.
    gateway.say("general", "alice", "EMPTY please");
    await waitFor(() => gateway.sent().length === 3, { what: "the reply for empty output" });
    expect(lastWake()).toMatch(/^\[wake\] no mention/);

    gateway.say("general", "alice", "FAIL please");
    await waitFor(() => gateway.sent().length === 4, { what: "the reply for a failure" });
    expect(lastWake()).toMatch(/^\[wake\] no mention/);
    await waitFor(() => gateway.output.some((line) => line.message === "inject command failed" && String(line.error).includes("exit code 3: recall broke")), {
      what: "the failure in the gateway's output",
    });

    gateway.say("general", "alice", "SLOW please");
    await waitFor(() => gateway.sent().length === 5, { what: "the reply after the timeout" });
    expect(lastWake()).toMatch(/^\[wake\] no mention/);
    await waitFor(() => gateway.output.some((line) => line.message === "inject command failed" && String(line.error).includes("did not end within 500 ms")), {
      what: "the timeout in the gateway's output",
    });

    // At most 8 KB of output.
    gateway.say("general", "alice", "BIG please");
    await waitFor(() => gateway.sent().length === 6, { what: "the reply with large output" });
    expect(lastWake().indexOf("\n\n[wake]")).toBe(8 * 1024);
    expect(lastWake().slice(0, 8 * 1024)).toBe("x".repeat(8 * 1024));

    // onError wake says so in the wake, and keeps it stored with the wake.
    await apply((definition) => ({ ...definition, inject: { ...(definition.inject as Record<string, unknown>), onError: "wake" } }));
    gateway.say("general", "alice", "FAIL again");
    await waitFor(() => gateway.sent().length === 7, { what: "the reply that says the command failed" });
    expect(lastWake()).toMatch(/^\[inject\] the command failed: exit code 3: recall broke\n\n\[wake\] no mention/);
  });

  it("runs only for the people in onlyFrom, and explains a wrong shape or address", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model });
    const script = join(gateway.botDir, "recall.mjs");
    writeFileSync(script, 'process.stdout.write(`RECALL:${process.argv[2] ?? ""}`);\n');
    await gateway.start();
    const errorFile = join(gateway.botDir, "bot.json.error");

    // A wrong shape and an address that is not one of this bot's channels are refused, in words people can act on.
    writeFileSync(definitionFile(), JSON.stringify({ ...readDefinition(), inject: { command: "node recall.mjs" } }));
    await waitFor(() => existsSync(errorFile), { what: "the error about command" });
    expect(readFileSync(errorFile, "utf8")).toContain('"inject" needs "command": the program and its arguments as a list, run without a shell');

    writeFileSync(definitionFile(), JSON.stringify({ ...readDefinition(), inject: { command: [process.execPath, script], onError: "shout" } }));
    await waitFor(() => readFileSync(errorFile, "utf8").includes('"onError" must be "wake", "log" or "none"'), { what: "the error about onError" });

    writeFileSync(definitionFile(), JSON.stringify({ ...readDefinition(), inject: { command: [process.execPath, script], onlyFrom: ["@alice"] } }));
    await waitFor(() => readFileSync(errorFile, "utf8").includes('"inject" "onlyFrom": "@alice" is not an address'), { what: "the error about onlyFrom" });

    writeFileSync(definitionFile(), JSON.stringify({ ...readDefinition(), inject: { command: [process.execPath, script], onlyFrom: ["test:@alice"] } }));
    await waitFor(() => !existsSync(errorFile), { what: "bot.json.error to go" });

    gateway.say("general", "bob", "hello from bob");
    await waitFor(() => gateway.sent().length === 1, { what: "the reply to bob" });
    expect(lastWake()).not.toContain("RECALL");

    gateway.say("general", "alice", "hello from alice");
    await waitFor(() => gateway.sent().length === 2, { what: "the reply to alice" });
    expect(lastWake()).toMatch(/^RECALL:hello from alice\n\n\[wake\]/);
  });
});
