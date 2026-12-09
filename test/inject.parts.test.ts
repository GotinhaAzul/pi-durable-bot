import { describe, expect, it } from "vitest";
import { INJECT_EVENT_MAX, INJECT_MAX_BYTES, type InjectEnvironment, type InjectSetting, injectText } from "../src/bot/inject.ts";

// bot.json's inject on its own: a command run without a shell, with the wake's last text, a timeout and an 8 KB limit.

const printed: unknown[][] = [];

const environment = (overrides: Partial<InjectEnvironment> = {}): InjectEnvironment => ({
  env: Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
  cwd: process.cwd(),
  mask: (text) => text,
  print: (message, data) => printed.push([message, data]),
  ...overrides,
});

const setting = (overrides: Partial<InjectSetting> = {}): InjectSetting => ({
  command: [process.execPath, "-e", "process.stdout.write(process.argv[1] ?? '')"],
  timeoutMs: 3_000,
  onError: "log",
  onlyFrom: [],
  ...overrides,
});

const person = (address: string) => ({ address, name: address });

describe("inject", () => {
  it("runs the command with the event's text as one argument, without a shell, and returns its output", async () => {
    const text = "what did we decide? ; touch /tmp/pots-inject-should-not-exist $(whoami)";
    const output = await injectText(setting(), { text, person: person("test:@alice") }, environment());
    expect(output).toBe(text);
  });

  it("cuts the event's text before it runs the command", async () => {
    const output = await injectText(setting(), { text: "x".repeat(INJECT_EVENT_MAX + 50) }, environment());
    expect(output).toBe("x".repeat(INJECT_EVENT_MAX));
  });

  it("adds nothing for empty output", async () => {
    const output = await injectText(setting({ command: [process.execPath, "-e", ""] }), { text: "hello" }, environment());
    expect(output).toBeUndefined();
  });

  it("adds nothing and logs when the command fails, or says so in the wake with onError wake", async () => {
    printed.splice(0);
    const failing = setting({ command: [process.execPath, "-e", "console.error('recall broke'); process.exit(3)"] });
    expect(await injectText(failing, { text: "hello" }, environment())).toBeUndefined();
    expect(printed).toEqual([["inject command failed", { error: "exit code 3: recall broke" }]]);

    const report = await injectText({ ...failing, onError: "wake" }, { text: "hello" }, environment());
    expect(report).toBe("[inject] the command failed: exit code 3: recall broke");

    printed.splice(0);
    expect(await injectText({ ...failing, onError: "none" }, { text: "hello" }, environment())).toBeUndefined();
    expect(printed).toEqual([]);
  });

  it("stops a command that runs too long, and adds nothing", async () => {
    const started = Date.now();
    const output = await injectText(setting({ command: [process.execPath, "-e", "setTimeout(() => {}, 60_000)"], timeoutMs: 200 }), { text: "hello" }, environment());
    expect(output).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("keeps at most 8 KB of output", async () => {
    const output = await injectText(setting({ command: [process.execPath, "-e", "process.stdout.write('x'.repeat(20_000))"] }), { text: "hello" }, environment());
    expect(output).toHaveLength(INJECT_MAX_BYTES);
    expect(Buffer.byteLength(output!)).toBe(INJECT_MAX_BYTES);
  });

  it("runs only for the people in onlyFrom, and for everyone without it", async () => {
    const only = setting({ onlyFrom: ["test:@alice"] });
    expect(await injectText(only, { text: "hello", person: person("test:@bob") }, environment())).toBeUndefined();
    expect(await injectText(only, { text: "hello" }, environment())).toBeUndefined();
    expect(await injectText(only, { text: "hello", person: person("test:@alice") }, environment())).toBe("hello");
    expect(await injectText(setting(), { text: "hello", person: person("test:@bob") }, environment())).toBe("hello");
  });

  it("masks what its output and its failures hold, and runs in the environment it is given", async () => {
    const mask = (text: string) => text.replaceAll("SECRET-12345", "[secret]");
    const command: [string, ...string[]] = [process.execPath, "-e", "process.stdout.write(`token SECRET-12345 from ${process.env.INJECT_TEST ?? '?'}`)"];
    const output = await injectText(setting({ command }), { text: "hello" }, environment({ env: { ...environment().env, INJECT_TEST: "here" }, mask }));
    expect(output).toBe("token [secret] from here");

    printed.splice(0);
    const failing = setting({ command: [process.execPath, "-e", "console.error('SECRET-12345'); process.exit(1)"] });
    await injectText(failing, { text: "hello" }, environment({ mask }));
    expect(printed).toEqual([["inject command failed", { error: "exit code 1: [secret]" }]]);
  });
});
