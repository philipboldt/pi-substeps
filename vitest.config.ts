import { defineConfig } from "vitest/config";

const HOST = "C:/Users/phili/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent";
const NESTED = `${HOST}/node_modules`;

export default defineConfig({
	resolve: {
		alias: {
			"@earendil-works/pi-coding-agent": `${HOST}/dist/index.js`,
			"@earendil-works/pi-agent-core": `${NESTED}/@earendil-works/pi-agent-core/dist/index.js`,
			"@earendil-works/pi-ai": `${NESTED}/@earendil-works/pi-ai/dist/index.js`,
			"@earendil-works/pi-tui": `${NESTED}/@earendil-works/pi-tui/dist/index.js`,
			typebox: `${NESTED}/typebox`,
		},
	},
	test: {
		include: ["test/**/*.test.ts"],
	},
});