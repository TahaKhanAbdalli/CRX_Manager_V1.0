## 2026-12-13 - Linked-folder health test runs on Linux too; YAML null descriptions fall back

- The `agent-health-check` test for skipping linked Codex version folders built real folders but looked them up with Windows paths, so it failed on Ubuntu CI. It now uses the host's own platform and executable name, and also shows that an unfiltered listing would pick the newer linked copy. Checked on Windows and in a Linux Node 24 container.
- The skill description generator treats a YAML null `description:` (`~`, `null`, `Null`, `NULL`) like an empty one and uses the command's opening line.
