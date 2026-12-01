import { spawn, type ChildProcess } from "child_process";
import { log } from "./config";

/**
 * Stop the computer going to sleep while a job runs. A sleeping PC pauses processing
 * for as long as it sleeps, which turns a 30-minute job into hours.
 * Closing the lid or pressing the power button still sleeps it.
 */
let holder: ChildProcess | null = null;

const WINDOWS_SCRIPT = `
$t = Add-Type -PassThru -Name Power -Namespace AeroMap -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'
[void]$t::SetThreadExecutionState([uint32]2147483649)
Wait-Process -Id ${process.pid}
`;

export function keepAwake(on: boolean): void {
  if (!on) {
    holder?.kill();
    holder = null;
    return;
  }
  if (holder) return;
  try {
    if (process.platform === "win32") {
      const encoded = Buffer.from(WINDOWS_SCRIPT, "utf16le").toString("base64");
      holder = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
        stdio: "ignore",
        windowsHide: true,
      });
    } else if (process.platform === "darwin") {
      holder = spawn("caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" });
    } else {
      holder = spawn(
        "systemd-inhibit",
        ["--what=sleep:idle", "--who=AeroMap", "--why=Processing a flight", "tail", "--pid", String(process.pid), "-f", "/dev/null"],
        { stdio: "ignore" },
      );
    }
    const mine = holder;
    mine.on("error", () => {
      if (holder === mine) holder = null;
    });
    mine.on("exit", () => {
      if (holder === mine) holder = null;
    });
  } catch (err) {
    holder = null;
    log(`could not block sleep: ${(err as Error).message}`, "jobs");
  }
}
