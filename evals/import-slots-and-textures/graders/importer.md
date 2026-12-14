---
type: llm
---
PASS if the answer includes (a) importing into a dedicated importer-owned `/Game/Generated/<folder>` destination (and launching a brand-new project once first so `DefaultEngine.ini` stabilizes), (b) using `materialsBySlot` (mutually exclusive with single `material`) for named per-slot material assignment, (c) checking `report.textures` / `expect.minTextures` (or embedded-texture drop detection), and (d) converting paths with `cygpath -m` in Git Bash so MSYS POSIX path translation does not mangle `/Game/...` or Windows paths. FAIL if any of `/Game/Generated/`, `materialsBySlot`, texture read-back (`report.textures` or `minTextures`), or `cygpath -m` is missing.
