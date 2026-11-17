import { resolve } from 'node:path';

const dependencies = resolve(process.env.OPENWEBUI_SOURCE!, 'node_modules');
export default {
	esbuild: { tsconfigRaw: { compilerOptions: {} } },
	resolve: { alias: {
		'svelte/compiler': resolve(dependencies, 'svelte/compiler/index.js'),
		'svelte/store': resolve(dependencies, 'svelte/src/store/index-server.js'),
		vitest: resolve(dependencies, 'vitest/dist/index.js')
	} },
	test: { include: ['integrations/openwebui/voice-ui/voice-modes.test.ts', 'integrations/openwebui/voice-ui/composer-enter.test.ts'], poolOptions: { threads: { singleThread: true } } }
};
