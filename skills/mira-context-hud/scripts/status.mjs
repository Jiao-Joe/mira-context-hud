#!/usr/bin/env node
/**
 * Portable entry point inside `skills/mira-context-hud/scripts/status.mjs`.
 * Resolves `../../../sidecars/dashboard/cli.mjs` relative to `import.meta.url`
 * so the skill works on macOS, Linux, and Windows regardless of the plugin's
 * installation directory name (`mira-context-hud`, `antigravity-mira-context-hud`, etc.).
 */

import '../../../sidecars/dashboard/cli.mjs';
