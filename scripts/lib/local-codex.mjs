// The Codex that local tools start: health, codex-build, codex-hunt and the overnight gate.
// It is the approved shared finder, codexExecutable() in write-codex-push-proof.mjs (the Codex
// app's Store copy, else the newest per-user AppData copy; never a `codex` on PATH), listing only
// real AppData version folders: a symlink or junction there can point anywhere, so it is skipped
// and links alone count as no install. The shared finder and the proof tooling are unchanged.
import { readdirSync } from "node:fs";
import { codexExecutable } from "../write-codex-push-proof.mjs";

export function realVersionDirs(root) {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => entry.name);
}

export function localCodexExecutable(options = {}) {
  return codexExecutable({ readDir: realVersionDirs, ...options });
}
