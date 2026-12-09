import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { botPaths } from "../src/bot/definition.ts";
import { INJECT_EVENT_MAX, INJECT_MAX_BYTES, type InjectEnvironment, type InjectSetting, injectArgument, injectText } from "../src/bot/inject.ts";
import { folderSection, type PromptFacts } from "../src/bot/prompt.ts";
import { KnownSecrets } from "../src/core/secrets.ts";

// bot.json's inject on its own: a command run without a shell, with the wake's last text, a timeout, an 8 KB limit and
// its output masked as a command's output is.

const printed: unknown[][] = [];
const folders: string[] = [];

const environment = (overrides: Partial<InjectEnvironment> = {}): InjectEnvironment => {
  const mask = overrides.mask ?? ((text: string) => text);
  return {
    env: Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    cwd: process.cwd(),
    mask,
    stream: () => ({ write: mask, flush: () => "" }),
    print: (message, data) => printed.push([message, data]),
    ...overrides,
  };
};

const setting = (overrides: Partial<InjectSetting> = {}): InjectSetting => ({
  command: [process.execPath, "-e", "process.stdout.write(process.argv[1] ?? '')"],
  timeoutMs: 3_000,
  onError: "log",
  onlyFrom: [],
  ...overrides,
});

const person = (address: string) => ({ address, name: address });

const temporary = () => {
  const folder = mkdtempSync(join(tmpdir(), "pots-inject-"));
  folders.push(folder);
  return folder;
};

async function waitUntil(check: () => boolean, ms = 2_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 10));
}

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe("inject", () => {
  it("runs the command with the event's text as one argument, without a shell, and returns its output", async () => {
    const text = "what did we decide? ; touch /tmp/pots-inject-should-not-exist $(whoami)";
    const output = await injectText(setting(), { text, person: person("test:@alice") }, environment());
    expect(output).toBe(text);
  });

  it("passes an empty argument, as argv may hold one, and cuts the event's text before it runs", async () => {
    const command: [string, ...string[]] = [process.execPath, "-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", "", "x"];
    const output = await injectText(setting({ command }), { text: "t" }, environment());
    expect(JSON.parse(output!)).toEqual(["", "x", "t"]);
    expect(await injectText(setting(), { text: "x".repeat(INJECT_EVENT_MAX + 50) }, environment())).toBe("x".repeat(INJECT_EVENT_MAX));
  });

  it("does not time out at once for the largest timeout, and fails open when it cannot start", async () => {
    const command: [string, ...string[]] = [process.execPath, "-e", "process.stdout.write('ok')"];
    expect(await injectText(setting({ command, timeoutMs: 2_147_483_647 }), { text: "hello" }, environment())).toBe("ok");

    printed.splice(0);
    expect(await injectText(setting(), { text: "hello" }, environment({ cwd: "/pots-no-such-folder" }))).toBeUndefined();
    expect(printed).toHaveLength(1);

    const stopped = new AbortController();
    stopped.abort();
    printed.splice(0);
    expect(await injectText(setting(), { text: "hello" }, environment({ cwd: "/pots-no-such-folder", signal: stopped.signal }))).toBeUndefined();
    expect(printed).toEqual([]);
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

  it("adds nothing when a full 8 KB of output comes with a failure", async () => {
    const command: [string, ...string[]] = [process.execPath, "-e", "process.stdout.write('x'.repeat(8192)); process.exit(3)"];
    expect(await injectText(setting({ command }), { text: "hello" }, environment())).toBeUndefined();
  });

  it("stops a command that runs too long, and what it started, and adds nothing", async () => {
    const folder = temporary();
    const startedMarker = join(folder, "helper-started");
    const laterMarker = join(folder, "helper-alive");
    const helper = [
      `require("node:fs").writeFileSync(${JSON.stringify(startedMarker)}, "started");`,
      `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(laterMarker)}, "alive"), 700);`,
    ].join("");
    const script = [
      'const { spawn } = require("node:child_process");',
      `spawn(process.execPath, ["-e", ${JSON.stringify(helper)}], { stdio: "inherit" });`,
      "setTimeout(() => {}, 60_000);",
    ].join("\n");
    const at = Date.now();
    const output = await injectText(setting({ command: [process.execPath, "-e", script], timeoutMs: 500 }), { text: "hello" }, environment());
    expect(output).toBeUndefined();
    expect(Date.now() - at).toBeLessThan(10_000);
    await waitUntil(() => existsSync(startedMarker), 1_000);
    expect(existsSync(startedMarker)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(existsSync(laterMarker)).toBe(false);
  });

  it("stops the command when the bot stops, and what it started", async () => {
    const folder = temporary();
    const marker = join(folder, "late");
    const script = [
      `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "late"), 500);`,
      "setTimeout(() => {}, 60_000);",
    ].join("\n");
    const stopping = new AbortController();
    const running = injectText(setting({ command: [process.execPath, "-e", script] }), { text: "hello" }, environment({ signal: stopping.signal }));
    setTimeout(() => stopping.abort(), 150);
    expect(await running).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(existsSync(marker)).toBe(false);
  });

  it("stops what the command left in its group when it ends", async () => {
    const folder = temporary();
    const marker = join(folder, "helper-alive");
    const helper = `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "alive"), 600);`;
    const script = [
      'const { spawn } = require("node:child_process");',
      `spawn(process.execPath, ["-e", ${JSON.stringify(helper)}], { stdio: "ignore" }).unref();`,
      'process.stdout.write("done");',
    ].join("\n");
    expect(await injectText(setting({ command: [process.execPath, "-e", script] }), { text: "hello" }, environment())).toBe("done");
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(existsSync(marker)).toBe(false);
  });

  it("says why a command failed: one that cannot start, its own exit code 124, and a signal", async () => {
    const wake = (command: [string, ...string[]]) => injectText(setting({ command, onError: "wake" }), { text: "hello" }, environment());
    expect(await wake([join(temporary(), "no-such-program")])).toMatch(/^\[inject\] the command failed: it could not start: .*ENOENT/);
    expect(await wake([process.execPath, "-e", "process.exit(124)"])).toBe("[inject] the command failed: exit code 124");
    if (process.platform !== "win32") {
      expect(await wake([process.execPath, "-e", "process.kill(process.pid, 'SIGTERM')"])).toBe("[inject] the command failed: signal SIGTERM");
    }
  });

  it("runs the command for a text with a NUL, and cuts it without half of a character", async () => {
    expect(await injectText(setting(), { text: "a\u0000b" }, environment())).toBe("ab");
    const argument = injectArgument(`${"a".repeat(INJECT_EVENT_MAX - 1)}😀`);
    expect(argument).toBe("a".repeat(INJECT_EVENT_MAX - 1));
    expect(injectArgument(undefined)).toBe("");
  });

  it("reads a character split between two writes", async () => {
    const script = ["process.stdout.write(Buffer.from([0xe3]));", "setTimeout(() => process.stdout.write(Buffer.from([0x81, 0x82])), 20);"].join("\n");
    expect(await injectText(setting({ command: [process.execPath, "-e", script] }), { text: "hello" }, environment())).toBe("あ");
  });

  it("takes a successful exit even when a helper holds the pipe", async () => {
    const script = [
      'const { spawn } = require("node:child_process");',
      'spawn(process.execPath, ["-e", "setTimeout(() => {}, 500)"], { stdio: "inherit", detached: true }).unref();',
      'process.stdout.write("done");',
    ].join("\n");
    const at = Date.now();
    expect(await injectText(setting({ command: [process.execPath, "-e", script], timeoutMs: 3_000 }), { text: "hello" }, environment())).toBe("done");
    expect(Date.now() - at).toBeLessThan(2_000);
  });

  it("keeps at most 8 KB of output, without cutting a character in two", async () => {
    const output = await injectText(setting({ command: [process.execPath, "-e", "process.stdout.write('x'.repeat(20_000))"] }), { text: "hello" }, environment());
    expect(output).toHaveLength(INJECT_MAX_BYTES);
    expect(Buffer.byteLength(output!)).toBe(INJECT_MAX_BYTES);

    const japanese = await injectText(setting({ command: [process.execPath, "-e", "process.stdout.write('あ'.repeat(4_000))"] }), { text: "hello" }, environment());
    expect(Buffer.byteLength(japanese!)).toBeLessThanOrEqual(INJECT_MAX_BYTES);
    expect(japanese).toBe("あ".repeat(2_730));
  });

  it("runs only for the people in onlyFrom, and for everyone without it", async () => {
    const only = setting({ onlyFrom: ["test:@alice"] });
    expect(await injectText(only, { text: "hello", person: person("test:@bob") }, environment())).toBeUndefined();
    expect(await injectText(only, { text: "hello" }, environment())).toBeUndefined();
    expect(await injectText(only, { text: "hello", person: person("test:@alice") }, environment())).toBe("hello");
    expect(await injectText(setting(), { text: "hello", person: person("test:@bob") }, environment())).toBe("hello");
  });

  it("masks what its output and its failures hold, also when the output is cut, and runs in the environment it is given", async () => {
    const folder = temporary();
    const secretsFile = join(folder, "secrets.env");
    writeFileSync(secretsFile, "TOKEN=SECRET-1234567890\n");
    const secrets = new KnownSecrets(() => [secretsFile]);
    const masked = environment({ mask: (text) => secrets.mask(text), stream: () => secrets.stream() });

    const command: [string, ...string[]] = [process.execPath, "-e", "process.stdout.write(`token SECRET-1234567890 from ${process.env.INJECT_TEST ?? '?'}`)"];
    const output = await injectText(setting({ command }), { text: "hello" }, { ...masked, env: { ...masked.env, INJECT_TEST: "here" } });
    expect(output).toBe("token [secret] from here");

    // The secret sits where the 8 KB cut falls: no part of it may come through. The full secret was masked to
    // [secret], so the cut keeps only "[s" of that.
    const cut: [string, ...string[]] = [process.execPath, "-e", "process.stdout.write('a'.repeat(8_190) + 'SECRET-1234567890')"];
    const cutOutput = await injectText(setting({ command: cut }), { text: "hello" }, masked);
    expect(cutOutput).toBe("a".repeat(8_190) + "[s");
    expect(Buffer.byteLength(cutOutput!)).toBeLessThanOrEqual(INJECT_MAX_BYTES);

    printed.splice(0);
    const failing = setting({ command: [process.execPath, "-e", "console.error('SECRET-1234567890'); process.exit(1)"] });
    await injectText(failing, { text: "hello" }, masked);
    expect(printed).toEqual([["inject command failed", { error: "exit code 1: [secret]" }]]);
  });

  it("does not release a secret's start when a helper holds the pipe", async () => {
    const folder = temporary();
    const secretsFile = join(folder, "secrets.env");
    writeFileSync(secretsFile, "TOKEN=SECRET-1234567890\n");
    const secrets = new KnownSecrets(() => [secretsFile]);
    const masked = environment({ mask: (text) => secrets.mask(text), stream: () => secrets.stream() });
    const script = [
      'const { spawn } = require("node:child_process");',
      'process.stdout.write("a".repeat(8_190) + "SE");',
      'spawn(process.execPath, ["-e", "setTimeout(() => {}, 500)"], { stdio: "inherit", detached: true }).unref();',
    ].join("\n");
    const output = await injectText(setting({ command: [process.execPath, "-e", script] }), { text: "hello" }, masked);
    // "SE" is the start of the known secret: it is held by the masker, and a forced close must not flush it.
    expect(output).toBe("a".repeat(8_190));
  });

  it("describes inject to the bot only when its bot.json has it", () => {
    const facts: PromptFacts = {
      id: "ada",
      name: "Ada",
      paths: botPaths(join(process.cwd(), "bots", "ada")),
      botsDir: join(process.cwd(), "bots"),
      pots: "pots",
      machine: { os: "Linux 6.8 (arm64)", hostname: "box", user: "ada", shell: "bash" },
      secretsDir: join(process.cwd(), "secrets"),
      sharedMemory: join(process.cwd(), "memory"),
    };
    expect(folderSection(facts)).not.toContain("inject (");
    expect(folderSection({ ...facts, inject: true })).toContain("inject (");
  });
});
