import { existsSync } from "node:fs";
import { defineConfig } from "vitest/config";

const HOST = "C:/Users/phili/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent";
const NESTED = `${HOST}/node_modules`;

// Prefer the host pi CLI's bundled packages (the versions the extension
// actually runs against) when that install is present; otherwise fall back
// to the repo's own node_modules (the @earendil-works/* devDependencies),
// which is the case on CI runners and fresh checkouts.
const alias: Record<string, string> = existsSync(`${HOST}/dist/index.js`)
	? {
			"@earendil-works/pi-coding-agent": `${HOST}/dist/index.js`,
			"@earendil-works/pi-agent-core": `${NESTED}/@earendil-works/pi-agent-core/dist/index.js`,
			"@earendil-works/pi-ai": `${NESTED}/@earendil-works/pi-ai/dist/index.js`,
			"@earendil-works/pi-tui": `${NESTED}/@earendil-works/pi-tui/dist/index.js`,
			typebox: `${NESTED}/typebox`,
		}
	: {};

export default defineConfig({
	resolve: { alias },
	test: {
		include: ["test/**/*.test.ts"],
	},
});