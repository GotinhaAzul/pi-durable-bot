import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { MaskedStream } from "../core/secrets.ts";
import type { WakeEvent } from "../core/wake.ts";

/** How a failed inject command is reported: in the wake message, in the gateway's output, or not at all. */
type InjectOnError = "wake" | "log" | "none";

/**
 * bot.json's inject: a command whose output starts each wake message. It runs with the text of the wake's last event as
 * its only argument, without a shell.
 */
export interface InjectSetting {
  /** The program and its arguments, run as they are: no shell, so a person's text cannot become a command. */
  readonly command: readonly [string, ...string[]];
  /** The command is stopped after this long, and adds nothing. */
  readonly timeoutMs: number;
  /** Empty output, a failure or a timeout adds nothing; this says whether the failure is also reported. */
  readonly onError: InjectOnError;
  /** Only events from these people run the command. Empty: every event does. */
  readonly onlyFrom: readonly string[];
}

/** The most of a command's output that starts a wake. */
export const INJECT_MAX_BYTES = 8 * 1024;
/** The most of the event's text the command gets: more is cut. */
export const INJECT_EVENT_MAX = 4_000;
/** The most of a failure's own words that is kept, such as a program's last error. */
const STDERR_MAX = 1_024;
/** After the command exits, how long its pipes may still give output before they are closed: a helper it left may hold one. */
const CLOSE_GRACE_MS = 100;
/** Past the timeout, how long before Pots stops the supervisor itself: it starts after a moment and stops the command. */
const SUPERVISOR_GRACE_MS = 2_000;
/** The longest delay Node's timers take: more fires at once. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * A program around the command. It stops the command and what it started at the timeout, when the command ends (a
 * helper it left in its group stops with it), and also when Pots dies: its stdin ends with the gateway, and it stops the
 * command rather than leaving it to run on. It says how the command ended on fd 3, as one JSON line, so a command's own
 * exit code (such as 124) or words on stderr cannot pass for a timeout or a failure to start.
 */
const SUPERVISOR = [
  'const { spawn, spawnSync } = require("node:child_process");',
  'const { writeSync } = require("node:fs");',
  "const [timeoutMs, program, ...args] = process.argv.slice(1);",
  "let child;",
  "let timer;",
  "let done = false;",
  "const stop = (status, kill) => {",
  "  if (done) return;",
  "  done = true;",
  "  if (timer) clearTimeout(timer);",
  "  if (kill && child && child.pid !== undefined) {",
  '    if (process.platform === "win32") {',
  '      try { spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}',
  "    } else {",
  '      try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }',
  "    }",
  "  }",
  '  try { writeSync(3, JSON.stringify(status) + "\\n"); } catch {}',
  "  process.exit(status.code === 0 ? 0 : 1);",
  "};",
  // A terminal's Ctrl+C reaches the whole group, the supervisor too: it stops the command, which is in one of its own.
  'process.on("SIGTERM", () => stop({ stopped: true }, true));',
  'process.on("SIGINT", () => stop({ stopped: true }, true));',
  'process.on("SIGHUP", () => stop({ stopped: true }, true));',
  'process.stdin.on("end", () => stop({ stopped: true }, true));',
  'process.stdin.on("close", () => stop({ stopped: true }, true));',
  "process.stdin.resume();",
  "try {",
  "  child = spawn(program, args, {",
  '    stdio: ["ignore", "inherit", "inherit"],',
  '    detached: process.platform !== "win32",',
  "    windowsHide: true,",
  "  });",
  "} catch (error) {",
  "  stop({ error: String(error && error.message || error) }, false);",
  "}",
  "if (child) {",
  "  timer = setTimeout(() => stop({ timeout: true }, true), Number(timeoutMs));",
  '  child.on("error", (error) => stop({ error: String(error && error.message || error) }, false));',
  // The command ended: what it left in its group ends too, as nothing else would ever stop it.
  '  child.on("exit", (code, signal) => stop(code === null ? { signal: signal || "?" } : { code }, true));',
  "}",
  "",
].join("\n");

/** How the supervisor says the command ended, on fd 3. */
type Status = { code: number } | { signal: string } | { timeout: true } | { error: string } | { stopped: true };

/** What the command has: the bot's command environment, its workspace, and Pots' masking. */
export interface InjectEnvironment {
  /** The environment of the bot's own bash commands, without the screen's variables. */
  readonly env: Record<string, string>;
  readonly cwd: string;
  /** A known secret in a failure becomes [secret], as in a command's output. */
  readonly mask: (text: string) => string;
  /** A stream that masks a known secret also when it is split between two pieces of output or cut at the limit. */
  readonly stream: () => MaskedStream;
  /** Aborted when the bot stops: the command and what it started stop too. */
  readonly signal?: AbortSignal;
  readonly print: (message: string, data?: Record<string, unknown>) => void;
}

/** The supervisors that run now. Their stdin ends with this process, and they stop their commands. */
const running = new Set<ChildProcess>();
process.on("exit", () => {
  for (const child of running) {
    try {
      if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      else child.kill("SIGTERM");
    } catch {
      // Already gone.
    }
  }
});

/** One output stream of the command: decoded as UTF-8, masked as secrets' streams are, cut to a byte limit. */
class Capture {
  readonly #decoder = new StringDecoder("utf8");
  readonly #mask: MaskedStream;
  readonly #limit: number;
  #text = "";
  #bytes = 0;
  #full = false;

  constructor(mask: MaskedStream, limit: number) {
    this.#mask = mask;
    this.#limit = limit;
  }

  write(chunk: Buffer): void {
    if (this.#full) return;
    this.#append(this.#mask.write(this.#decoder.write(chunk)));
  }

  /**
   * What was kept. flush: the stream really ended, so a held start that was not a secret is added; after a forced
   * close it is not, because it may be the start of a secret a helper would have finished.
   */
  end(flush: boolean): string {
    if (!this.#full && flush) this.#append(this.#mask.write(this.#decoder.end()) + this.#mask.flush());
    return this.#text;
  }

  #append(text: string): void {
    if (text === "") return;
    const room = this.#limit - this.#bytes;
    if (Buffer.byteLength(text) <= room) {
      this.#text += text;
      this.#bytes += Buffer.byteLength(text);
      return;
    }
    this.#text += cutToBytes(text, room);
    this.#bytes = this.#limit;
    this.#full = true;
  }
}

/** The first max bytes of text, without cutting a character in two. */
function cutToBytes(text: string, max: number): string {
  let bytes = 0;
  let end = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character);
    if (bytes + size > max) break;
    bytes += size;
    end += character.length;
  }
  return text.slice(0, end);
}

/** Stop a supervisor: on POSIX it stops its command's group; on Windows the process tree. */
function stopSupervisor(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      killer.on("error", () => child.kill());
      killer.unref();
    } catch {
      child.kill();
    }
  } else {
    child.kill("SIGTERM");
    const force = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }, 500);
    force.unref?.();
  }
}

/** What running the command gave: its output, or why it gave none. stopped: the bot stopped it, not a failure to report. */
type Ran = { readonly output: string } | { readonly error: string; readonly stopped?: true };

/** The supervisor's last line on fd 3, or undefined when it said none. */
function parseStatus(said: string): Status | undefined {
  const line = said.trim().split("\n").at(-1);
  if (!line) return undefined;
  try {
    const status = JSON.parse(line) as Status;
    return typeof status === "object" && status !== null ? status : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The event's text as the command's argument: at most INJECT_EVENT_MAX UTF-16 units, without half of a character at the
 * cut, and without NUL, which no argv can hold: a message with one still runs the command.
 */
export function injectArgument(text: string | undefined): string {
  let argument = (text ?? "").replaceAll("\0", "").slice(0, INJECT_EVENT_MAX);
  const last = argument.charCodeAt(argument.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) argument = argument.slice(0, -1);
  return argument;
}

/** Run the command without a shell, and stop it and what it started at its timeout. */
function run(command: readonly string[], argument: string, timeoutMs: number, environment: InjectEnvironment): Promise<Ran> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let grace: NodeJS.Timeout | undefined;
    const stop = () => environment.signal?.removeEventListener("abort", abort);
    const finish = (result: Ran) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (grace) clearTimeout(grace);
      stop();
      if (child) {
        running.delete(child);
        child.stdin?.destroy();
      }
      resolve(result);
    };
    let child: ChildProcess | undefined;
    const abort = () => {
      if (child) {
        stopSupervisor(child);
        finish({ error: "it was stopped", stopped: true });
      }
    };
    if (environment.signal?.aborted) {
      finish({ error: "it was stopped", stopped: true });
      return;
    }
    try {
      child = spawn(process.execPath, ["-e", SUPERVISOR, String(timeoutMs), command[0]!, ...command.slice(1), argument], {
        env: environment.env,
        cwd: environment.cwd,
        shell: false,
        stdio: ["pipe", "pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      finish({ error: error instanceof Error ? error.message : String(error) });
      return;
    }
    running.add(child);
    // Before anything can go wrong: a spawn that fails (a missing folder, a resource limit) must not be an unhandled
    // error that ends the gateway.
    child.on("error", (error) => finish({ error: error.message }));
    if (environment.signal?.aborted) {
      abort();
      return;
    }
    environment.signal?.addEventListener("abort", abort, { once: true });
    const out = new Capture(environment.stream(), INJECT_MAX_BYTES);
    const err = new Capture(environment.stream(), STDERR_MAX);
    let said = "";
    const ended = (code: number | null, signal: NodeJS.Signals | null, flush: boolean) => {
      if (settled) return;
      const output = out.end(flush);
      const stderr = err.end(flush).trim();
      const status = parseStatus(said);
      const words = (why: string) => `${why}${stderr ? `: ${stderr}` : ""}`;
      if (status === undefined) {
        // The supervisor said nothing: it died, or was killed, before the command ended.
        return finish({ error: words(code === null ? `the supervisor ended by signal ${signal ?? "?"}` : `the supervisor ended with exit code ${code}`) });
      }
      if ("code" in status) return status.code === 0 ? finish({ output }) : finish({ error: words(`exit code ${status.code}`) });
      if ("timeout" in status) return finish({ error: `it did not end within ${timeoutMs} ms` });
      if ("signal" in status) return finish({ error: words(`signal ${status.signal}`) });
      if ("error" in status) return finish({ error: `it could not start: ${status.error}` });
      finish({ error: "it was stopped" });
    };
    // The supervisor enforces the timeout; this is only a backstop for a supervisor that does not.
    timer = setTimeout(() => {
      stopSupervisor(child!);
      finish({ error: `it did not end within ${timeoutMs} ms` });
    }, Math.min(timeoutMs + SUPERVISOR_GRACE_MS, MAX_TIMER_MS));
    timer.unref?.();
    child.stdout!.on("data", (chunk: Buffer) => out.write(chunk));
    child.stderr!.on("data", (chunk: Buffer) => err.write(chunk));
    const statusPipe = child.stdio[3] as NodeJS.ReadableStream | null | undefined;
    statusPipe?.on("data", (chunk: Buffer) => {
      if (said.length < 4_096) said += chunk.toString("utf8");
    });
    statusPipe?.on("error", () => {});
    child.on("exit", (code, signal) => {
      // A helper that inherited the pipes can hold them after the command ended: give the last output a moment, then
      // let go of them, so a command that leaves something running cannot hold the wake.
      grace = setTimeout(() => {
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        (child?.stdio[3] as { destroy?: () => void } | null | undefined)?.destroy?.();
        ended(code, signal, false);
      }, CLOSE_GRACE_MS);
      grace.unref?.();
    });
    child.on("close", (code, signal) => ended(code, signal, true));
  });
}

/**
 * The text bot.json's inject puts at the start of a wake, or undefined for none: no setting, an event from someone not in
 * onlyFrom, empty output, a failure or a timeout. The event is not needed for a setting without onlyFrom, so a wake
 * whose event carries no text still runs the command, with an empty argument.
 */
export async function injectText(
  setting: InjectSetting | undefined,
  event: Pick<WakeEvent, "text" | "person"> | undefined,
  environment: InjectEnvironment,
): Promise<string | undefined> {
  if (!setting) return undefined;
  if (setting.onlyFrom.length > 0) {
    const person = event?.person?.address;
    if (person === undefined || !setting.onlyFrom.includes(person)) return undefined;
  }
  const argument = injectArgument(event?.text);
  const ran = await run(setting.command, argument, setting.timeoutMs, environment);
  if ("error" in ran) {
    // The bot stopping is not a failure of the command.
    if (ran.stopped) return undefined;
    // One line, so a program's own output cannot look like the wake's lines.
    const error = environment.mask(ran.error).replace(/\s+/g, " ").trim();
    if (setting.onError === "log") environment.print("inject command failed", { error });
    else if (setting.onError === "wake") return `[inject] the command failed: ${error}`;
    return undefined;
  }
  const output = ran.output.trimEnd();
  return output.trim() === "" ? undefined : output;
}
