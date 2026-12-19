/**
 * Locate the pi CLI bundle (cli.js) — ONE implementation shared by the
 * extension (child/rpc.ts re-exports it) and the test harnesses (the mjs
 * drivers import this module directly via node type-stripping).
 *
 * The package `exports` map does not expose dist/bundle/cli.js (and is
 * import-only, so CJS createRequire can not even resolve "."), so:
 *
 *   0. PI_SUBSTEPS_CLI env override (must exist; else a clear error)
 *   1. try the exact subpath
 *   2. resolve the package entry and walk to dist/bundle/cli.js
 *   3. walk up the directory tree looking for node_modules/@earendil-works/pi-coding-agent
 *   4. accept process.argv[1] if it IS the bundle
 *
 * Throws a clear error otherwise.
 */

import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function resolveCliPath(): string {
	const override = process.env.PI_SUBSTEPS_CLI?.trim();
	if (override) {
		if (existsSync(override)) return override;
		throw new Error(`pi-substeps: PI_SUBSTEPS_CLI points at a missing file: ${override}`);
	}

	const require_ = createRequire(import.meta.url);
	const candidates: string[] = [];
	try {
		candidates.push(require_.resolve("@earendil-works/pi-coding-agent/dist/bundle/cli.js"));
	} catch {
		/* not exported — fall through to the entry-based candidate */
	}
	try {
		const entry = require_.resolve("@earendil-works/pi-coding-agent");
		candidates.push(join(dirname(entry), "bundle", "cli.js"));
	} catch {
		/* package not resolvable from here (import-only exports) */
	}
	try {
		let dir = dirname(fileURLToPath(import.meta.url));
		for (let depth = 0; depth < 12 && dir !== dirname(dir); depth += 1, dir = dirname(dir)) {
			candidates.push(join(dir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"));
		}
	} catch {
		/* non-file URL — skip the walk */
	}
	for (const candidate of candidates) {
		if (candidate && existsSync(candidate)) return candidate;
	}
	const argv1 = process.argv[1];
	if (argv1 && /[\\/]pi-coding-agent[\\/]dist[\\/]bundle[\\/]cli\.js$/.test(argv1) && existsSync(argv1)) {
		return argv1;
	}
	throw new Error(
		"pi-substeps: could not locate the pi CLI bundle (dist/bundle/cli.js). " +
			"Install or link @earendil-works/pi-coding-agent so it is resolvable from this extension.",
	);
}