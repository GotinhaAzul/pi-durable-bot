import { type ChildProcess, spawn } from "node:child_process";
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

/** What the command has: the bot's command environment, its workspace, and Pots' masking. */
export interface InjectEnvironment {
  /** The environment of the bot's own bash commands, without the screen's variables. */
  readonly env: Record<string, string>;
  readonly cwd: string;
  /** A known secret in a failure becomes [secret], as in a command's output. */
  readonly mask: (text: string) => string;
  /** A stream that masks a known secret also when it is split between two pieces of output or cut at the limit. */
  readonly stream: () => MaskedStream;
  readonly print: (message: string, data?: Record<string, unknown>) => void;
}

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

  /** What was kept. A secret's start that waits for its rest is never added. */
  end(): string {
    if (!this.#full) this.#append(this.#mask.write(this.#decoder.end()) + this.#mask.flush());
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

/** Stop the command and what it started, and let go of its pipes. */
function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid !== undefined) {
    if (process.platform === "win32") {
      try {
        const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
        killer.unref();
      } catch {
        child.kill("SIGKILL");
      }
    } else {
      // Detached: the command is the head of a process group, so its helpers stop too.
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
  }
  child.stdout?.destroy();
  child.stderr?.destroy();
}

/** What running the command gave: its output, or why it gave none. */
type Ran = { readonly output: string } | { readonly error: string };

/** Run the command without a shell, and stop it and what it started at its timeout. */
function run(command: readonly string[], argument: string, timeoutMs: number, environment: InjectEnvironment): Promise<Ran> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let grace: NodeJS.Timeout | undefined;
    const finish = (result: Ran) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (grace) clearTimeout(grace);
      resolve(result);
    };
    let child: ChildProcess;
    try {
      child = spawn(command[0]!, [...command.slice(1), argument], {
        env: environment.env,
        cwd: environment.cwd,
        shell: false,
        // A process group of its own, so a timeout stops the helpers the command started too.
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      finish({ error: error instanceof Error ? error.message : String(error) });
      return;
    }
    const out = new Capture(environment.stream(), INJECT_MAX_BYTES);
    const err = new Capture(environment.stream(), STDERR_MAX);
    const ended = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      const output = out.end();
      const stderr = err.end().trim();
      if (code === 0) return finish({ output });
      const why = code === null ? `signal ${signal ?? "?"}` : `exit code ${code}`;
      finish({ error: `${why}${stderr ? `: ${stderr}` : ""}` });
    };
    timer = setTimeout(() => {
      killTree(child);
      finish({ error: `it did not end within ${timeoutMs} ms` });
    }, timeoutMs);
    timer.unref?.();
    child.stdout!.on("data", (chunk: Buffer) => out.write(chunk));
    child.stderr!.on("data", (chunk: Buffer) => err.write(chunk));
    child.on("error", (error) => finish({ error: error.message }));
    child.on("exit", (code, signal) => {
      // A helper that inherited the pipes can hold them after the command ended: give the last output a moment, then
      // let go of them, so a command that leaves something running cannot hold the wake.
      grace = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        ended(code, signal);
      }, CLOSE_GRACE_MS);
      grace.unref?.();
    });
    child.on("close", (code, signal) => ended(code, signal));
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
  const argument = (event?.text ?? "").slice(0, INJECT_EVENT_MAX);
  const ran = await run(setting.command, argument, setting.timeoutMs, environment);
  if ("error" in ran) {
    // One line, so a program's own output cannot look like the wake's lines.
    const error = environment.mask(ran.error).replace(/\s+/g, " ").trim();
    if (setting.onError === "log") environment.print("inject command failed", { error });
    else if (setting.onError === "wake") return `[inject] the command failed: ${error}`;
    return undefined;
  }
  const output = ran.output.trimEnd();
  return output.trim() === "" ? undefined : output;
}
