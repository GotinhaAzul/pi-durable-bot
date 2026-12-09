import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { agentRequests, type FakeModel, startFakeModel, wakes } from "./support/fake-model.ts";
import { ME, TestGateway, waitFor } from "./support/gateway.ts";

// bot.json's inject, from outside: a real gateway runs the command as a wake goes out, puts its output at the start of
// the wake message, stores that text with the wake, and runs it at most once for a wake.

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

/** A program that writes what it prints to a file and counts its runs there. */
function countingScript(folder: string): { script: string; counter: string; count: () => string } {
  const script = join(folder, "recall.mjs");
  const counter = join(folder, "recall-runs.txt");
  writeFileSync(
    script,
    [
      'import { readFileSync, writeFileSync } from "node:fs";',
      "const counter = process.argv[2];",
      "let runs = 0;",
      'try { runs = Number(readFileSync(counter, "utf8")) || 0; } catch {}',
      "runs += 1;",
      "writeFileSync(counter, String(runs));",
      'process.stdout.write(`RUN:${runs}`);',
      "",
    ].join("\n"),
  );
  return { script, counter, count: () => (existsSync(counter) ? readFileSync(counter, "utf8") : "0") };
}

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

    // Without the key, the wake and the prompt are exactly as they were.
    gateway.say("general", "alice", "hello without inject");
    await waitFor(() => gateway.sent().length === 1, { what: "the reply without inject" });
    expect(lastWake()).toMatch(/^\[wake\] no mention/);
    expect(lastWake()).not.toContain("RECALL");
    expect(agentRequests(model).at(-1)!.system).not.toContain("inject (");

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

  it("runs the command once for a wake, also when the waker hands it over again", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model });
    const { script, counter, count } = countingScript(gateway.botDir);
    await gateway.start();
    await apply((definition) => ({ ...definition, inject: { command: [process.execPath, script, counter] } }));

    // The first write of the wake fails, as a crash or a busy file does: the waker hands the same wake over again.
    const db = new DatabaseSync(join(gateway.botDir, "bot.sqlite"), { timeout: 5_000 });
    db.exec("CREATE TRIGGER fail_wake BEFORE INSERT ON bot_wakes BEGIN SELECT RAISE(ABORT, 'test'); END");
    db.close();

    gateway.say("general", "alice", `@${ME} look this up`);
    await waitFor(() => gateway.output.some((line) => line.message === "the bot did not take a wake"), { what: "the failed hand-over" });
    const again = new DatabaseSync(join(gateway.botDir, "bot.sqlite"), { timeout: 5_000 });
    again.exec("DROP TRIGGER fail_wake");
    again.close();

    await waitFor(() => gateway.query("SELECT 1 AS x FROM bot_wakes").length === 1, { what: "the wake stored by the next try" });
    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    // One run of the command, and the text the model got is the text stored with the wake.
    expect(count()).toBe("1");
    expect(lastWake()).toMatch(/^RUN:1\n\n\[wake\] someone mentioned you/);
    expect(agentRequests(model).some((request) => request.messages.some((message) => message.content.startsWith("RUN:1\n\n[wake]")))).toBe(true);
    expect(wakes(model).at(-1)).toBe(lastWake());
  });

  it("keeps one run and the first text across a restart, with an old attempt and a changed definition", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model });
    const { script, counter, count } = countingScript(gateway.botDir);
    await gateway.start();
    await apply((definition) => ({ ...definition, inject: { command: [process.execPath, script, counter] } }));

    // The wake row is written before the agent, but recording its submission fails after the agent got it: the waker
    // hands the same wake over again.
    const db = new DatabaseSync(join(gateway.botDir, "bot.sqlite"), { timeout: 5_000 });
    db.exec("CREATE TRIGGER fail_submission BEFORE UPDATE OF submission ON bot_wakes BEGIN SELECT RAISE(ABORT, 'test'); END");
    db.close();

    gateway.say("general", "alice", `@${ME} keep this`);
    await waitFor(() => gateway.output.some((line) => line.message === "the bot did not take a wake"), { what: "the failed hand-over" });
    await waitFor(() => existsSync(counter), { what: "the command's run" });
    await waitFor(() => wakes(model).length > 0, { what: "the model's wake" });
    const first = wakes(model).at(-1)!;
    expect(first).toMatch(/^RUN:1\n\n\[wake\]/);

    await gateway.kill();
    // The attempt is older than the cleanup an earlier version had, and the command changed: the wake still uses what
    // it got the first time.
    const old = new DatabaseSync(join(gateway.botDir, "bot.sqlite"), { timeout: 5_000 });
    old.exec("UPDATE bot_wake_inject SET at = 1; DROP TRIGGER fail_submission;");
    old.close();
    writeFileSync(definitionFile(), JSON.stringify({ ...readDefinition(), inject: { command: [process.execPath, "-e", "process.stdout.write('OTHER')"] } }));

    await gateway.start();
    await waitFor(() => gateway.query("SELECT 1 AS x FROM bot_wakes WHERE submission IS NOT NULL").length === 1, { what: "the wake stored after the restart" });
    await waitFor(() => gateway.sent().length === 1, { what: "the reply after the restart" });
    expect(count()).toBe("1");
    expect(lastWake()).toBe(first);
    expect(wakes(model).at(-1)).toBe(first);
  });

  it("adds nothing when Pots dies while the command runs, and does not run it again", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model });
    const script = join(gateway.botDir, "slow.mjs");
    const counter = join(gateway.botDir, "slow-runs.txt");
    writeFileSync(
      script,
      [
        'import { appendFileSync } from "node:fs";',
        `appendFileSync(${JSON.stringify(counter)}, "run\\n");`,
        "setTimeout(() => process.stdout.write('LATE'), 2_000);",
        "",
      ].join("\n"),
    );
    await gateway.start();
    await apply((definition) => ({ ...definition, inject: { command: [process.execPath, script], timeoutMs: 3_000 } }));

    gateway.say("general", "alice", `@${ME} slow`);
    await waitFor(() => existsSync(counter), { what: "the command started" });
    await gateway.kill();
    await gateway.start();

    await waitFor(() => gateway.query("SELECT 1 AS x FROM bot_wakes").length === 1, { what: "the wake after the restart" });
    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    expect(readFileSync(counter, "utf8")).toBe("run\n");
    expect(lastWake()).toMatch(/^\[wake\]/);
    expect(lastWake()).not.toContain("LATE");
    expect(wakes(model).at(-1)).toBe(lastWake());
  });

  it("runs only for the people in onlyFrom, on the last event of a group, and explains a wrong shape or value", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model });
    const script = join(gateway.botDir, "recall.mjs");
    writeFileSync(script, 'process.stdout.write(`RECALL:${process.argv[2] ?? ""}`);\n');
    await gateway.start();
    const errorFile = join(gateway.botDir, "bot.json.error");

    // A valid command may have an empty argument.
    writeFileSync(definitionFile(), JSON.stringify({ ...readDefinition(), inject: { command: [process.execPath, script, ""] } }));
    await waitFor(() => gateway.output.some((line) => line.message === "definition applied"), { what: "the empty argument's definition" });
    expect(existsSync(errorFile)).toBe(false);

    // A wrong shape, a timeout Node cannot hold, and an address that is not one of this bot's channels are refused.
    writeFileSync(definitionFile(), JSON.stringify({ ...readDefinition(), inject: { command: "node recall.mjs" } }));
    await waitFor(() => existsSync(errorFile), { what: "the error about command" });
    expect(readFileSync(errorFile, "utf8")).toContain('"inject" needs "command": the program and its arguments as a list, run without a shell');

    writeFileSync(definitionFile(), JSON.stringify({ ...readDefinition(), inject: { command: [process.execPath, script], timeoutMs: 2_147_483_648 } }));
    await waitFor(() => readFileSync(errorFile, "utf8").includes("must be a whole number of milliseconds from 1 to 2147483647"), { what: "the error about timeoutMs" });

    writeFileSync(definitionFile(), JSON.stringify({ ...readDefinition(), inject: { command: [process.execPath, script], onError: "shout" } }));
    await waitFor(() => readFileSync(errorFile, "utf8").includes('"onError" must be "wake", "log" or "none"'), { what: "the error about onError" });

    writeFileSync(definitionFile(), JSON.stringify({ ...readDefinition(), inject: { command: [process.execPath, script], onlyFrom: ["@alice"] } }));
    await waitFor(() => readFileSync(errorFile, "utf8").includes('"inject" "onlyFrom": "@alice" is not an address'), { what: "the error about onlyFrom" });

    writeFileSync(definitionFile(), JSON.stringify({ ...readDefinition(), inject: { command: [process.execPath, script], onlyFrom: ["test:@alice"] } }));
    await waitFor(() => !existsSync(errorFile), { what: "bot.json.error to go" });

    // A group whose first event is Bob's and last is Alice's runs it; the other way around does not.
    gateway.say("general", "bob", "hello from bob");
    gateway.say("general", "alice", "and from alice");
    await waitFor(() => gateway.sent().length === 1, { what: "the reply to the group" });
    expect(lastWake()).toMatch(/^RECALL:and from alice\n\n\[wake\]/);

    gateway.say("general", "alice", "first from alice");
    gateway.say("general", "bob", "then from bob");
    await waitFor(() => gateway.sent().length === 2, { what: "the reply to the other group" });
    expect(lastWake()).toMatch(/^\[wake\]/);
    expect(lastWake()).not.toContain("RECALL");
  });
});
