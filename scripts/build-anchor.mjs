import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

const env = { ...process.env };
const hasEmbeddedWindowsDrive =
  process.platform !== "win32" && /\/[A-Za-z]:\//.test(process.cwd());

if (hasEmbeddedWindowsDrive && !env.CARGO_TARGET_DIR) {
  env.CARGO_TARGET_DIR = path.join(os.tmpdir(), "liquidity-vault-target");
}

const command = process.platform === "win32" ? "anchor.cmd" : "anchor";
const result = spawnSync(command, ["build"], {
  env,
  shell: process.platform === "win32",
  stdio: "inherit",
});

if (result.error) {
  console.error(`Anchor build could not start: ${result.error.message}`);
  process.exitCode = 1;
} else {
  process.exitCode = result.status ?? 1;
}
