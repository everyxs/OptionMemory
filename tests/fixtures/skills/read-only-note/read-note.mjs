import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

/**
 * Local immutable read-only fixture implementation for PR02A lifecycle tests.
 * Reads a declared "key: value" entry from a note inside the allowed root directory.
 */
export function readDeclaredNoteValue({ root, notePath, key }) {
  if (!root || !notePath || !key) {
    throw new Error("root, notePath, and key are required");
  }
  const absRoot = resolve(root);
  const absNote = resolve(absRoot, notePath);
  const rel = relative(absRoot, absNote);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("notePath escapes isolated root directory");
  }
  const text = readFileSync(absNote, "utf8");
  const prefix = `${key}:`;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith(prefix)) {
      return { key, value: trimmed.slice(prefix.length).trim(), read_only: true };
    }
  }
  throw new Error(`declared key not found in note: ${key}`);
}
