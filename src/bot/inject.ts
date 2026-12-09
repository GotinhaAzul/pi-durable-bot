import { spawn } from "node:child_process";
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

/** What the command has: the bot's command environment, its workspace, and Pots' masking. */
export interface InjectEnvironment {
  /** The environment of the bot's own bash commands, without the screen's variables. */
  readonly env: Record<string, string>;
  readonly cwd: string;
  /** A known secret in the output or in a failure becomes [secret], as in a command's output. */
  readonly mask: (text: string) => string;
  readonly print: (message: string, data?: Record<string, unknown>) => void;
}

/** What running the command gave: its output, or why it gave none. */
type Ran = { readonly output: string } | { readonly error: string };

/** Run the command without a shell, stopping it at its timeout or when the output is full. */
function run(command: readonly string[], argument: string, timeoutMs: number, env: Record<string, string>, cwd: string): Promise<Ran> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (result: Ran) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    let child;
    try {
      child = spawn(command[0]!, [...command.slice(1), argument], {
        env,
        cwd,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      finish({ error: error instanceof Error ? error.message : String(error) });
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    let stderr = "";
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ error: `it did not end within ${timeoutMs} ms` });
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on("data", (chunk: Buffer) => {
      if (bytes >= INJECT_MAX_BYTES) return;
      const room = INJECT_MAX_BYTES - bytes;
      chunks.push(chunk.subarray(0, room));
      bytes += Math.min(chunk.length, room);
      // Full: the rest would not reach the wake, so the command can stop.
      if (chunk.length >= room) {
        child.kill("SIGKILL");
        finish({ output: Buffer.concat(chunks).toString("utf8") });
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < STDERR_MAX) stderr += chunk.toString("utf8").slice(0, STDERR_MAX - stderr.length);
    });
    child.on("error", (error) => finish({ error: error.message }));
    child.on("close", (code, signal) => {
      if (code === 0) finish({ output: Buffer.concat(chunks).toString("utf8") });
      else {
        const why = code === null ? `signal ${signal ?? "?"}` : `exit code ${code}`;
        finish({ error: `${why}${stderr.trim() ? `: ${stderr.trim()}` : ""}` });
      }
    });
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
  const ran = await run(setting.command, argument, setting.timeoutMs, environment.env, environment.cwd);
  if ("error" in ran) {
    // One line, so a program's own output cannot look like the wake's lines.
    const error = environment.mask(ran.error).replace(/\s+/g, " ").trim();
    if (setting.onError === "log") environment.print("inject command failed", { error });
    else if (setting.onError === "wake") return `[inject] the command failed: ${error}`;
    return undefined;
  }
  const output = environment.mask(ran.output).trimEnd();
  return output.trim() === "" ? undefined : output;
}
