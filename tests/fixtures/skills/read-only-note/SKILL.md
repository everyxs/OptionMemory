---
name: read-only-note
version: 1.0.0
goal: Read one local note and return its declared value
allowed_effects:
  - read
entrypoint: read-note.mjs
---

# Read-Only Note Skill Fixture

Reads a single declared key-value entry from an isolated local Markdown/text note file without modifying disk or accessing external networks.
