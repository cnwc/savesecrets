/**
 * savesecrets — keep real secrets out of the model's context and logs.
 *
 * The model only ever sees placeholders like {{secret:root-pw}}.
 * - bash commands: placeholders are substituted at process spawn.
 * - tool results: real secret values are scrubbed back to placeholders.
 * - user input: pasted real values are transformed into placeholders.
 * - provider requests: last-resort scrub of the whole payload.
 *
 * Secrets live in ~/.pi/agent/savesecrets.json (override with SAVESECRETS_FILE):
 *   { "root-pw": "<secret-value>", "openai": "<secret-value>" }
 * A missing file makes the extension inert.
 */
import { createBashTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
	createScrubber,
	createSecretsLoader,
	defaultSecretsFile,
	loadSecrets,
	placeholder,
	scrubValue,
	substitutePlaceholders,
	type SecretMap,
} from "./core.ts";

export default function (pi: ExtensionAPI) {
	const getSecrets = createSecretsLoader();

	// Substitution happens at spawn, so the real value never enters the
	// model-authored tool input or the session log.
	const bashTool = createBashTool(process.cwd(), {
		spawnHook: ({ command, cwd, env }) => ({
			command: substitutePlaceholders(command, getSecrets()),
			cwd,
			env,
		}),
	});

	pi.registerTool({
		...bashTool,
		execute: (id, params, signal, onUpdate, ctx) =>
			bashTool.execute(id, params, signal, onUpdate, ctx),
	});

	// Scrub real secret values out of every tool result before it reaches the
	// model, session log, or UI.
	pi.on("tool_result", (event) => {
		const scrub = createScrubber(getSecrets());
		const patch: Record<string, unknown> = {};
		if (event.content !== undefined) patch.content = scrubValue(event.content, scrub);
		if (event.details !== undefined) patch.details = scrubValue(event.details, scrub);
		if (event.structuredContent !== undefined)
			patch.structuredContent = scrubValue(event.structuredContent, scrub);
		return Object.keys(patch).length > 0 ? patch : undefined;
	});

	// If the user pastes a real secret into the prompt, replace it with its
	// placeholder before it is stored or sent to the model.
	pi.on("input", (event) => {
		const secrets: SecretMap = getSecrets();
		const next = createScrubber(secrets)(event.text);
		if (next === event.text) return { action: "continue" };
		return { action: "transform", text: next };
	});

	// Context files (AGENTS.md etc.) are embedded in the system prompt and
	// persisted in the session transcript; scrub both representations.
	pi.on("before_agent_start", (event) => {
		const scrub = createScrubber(getSecrets());
		const cleanOptions = scrubValue(event.systemPromptOptions, scrub);
		Object.assign(event.systemPromptOptions, cleanOptions);
		const systemPrompt = scrub(event.systemPrompt);
		if (systemPrompt !== event.systemPrompt) return { systemPrompt };
	});

	// Defense in depth: scrub whatever is about to leave the machine.
	pi.on("before_provider_request", (event) => {
		const scrub = createScrubber(getSecrets());
		return scrubValue(event.payload, scrub);
	});

	// /secret add <name> | list | rm <name> — manage secrets without leaving pi.
	pi.registerCommand("secret", {
		description: "Manage savesecrets: /secret add <name> | list | rm <name>",
		handler: async (args, ctx) => {
			const [action, name] = args.trim().split(/\s+/);
			const file = defaultSecretsFile();
			const save = (map: SecretMap) => {
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(file, `${JSON.stringify(map, null, 2)}\n`, { mode: 0o600 });
				chmodSync(file, 0o600);
			};

			if (action === "list") {
				const names = Object.keys(loadSecrets(file));
				ctx.ui.notify(
					names.length ? names.map(placeholder).join(", ") : `No secrets in ${file}`,
					"info",
				);
				return;
			}

			if ((action === "rm" || action === "delete") && name) {
				const map = loadSecrets(file);
				delete map[name];
				save(map);
				ctx.ui.notify(`Removed ${placeholder(name)}`, "info");
				return;
			}

			if ((action === "add" || action === "set") && name) {
				if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
					ctx.ui.notify("Name must match [A-Za-z0-9_.-]+", "error");
					return;
				}
				const value = await ctx.ui.input(`Value for ${placeholder(name)}:`);
				if (!value) return;
				const map = loadSecrets(file);
				map[name] = value;
				save(map);
				ctx.ui.notify(`Saved ${placeholder(name)} to ${file} (0600)`, "info");
				return;
			}

			ctx.ui.notify("Usage: /secret add <name> | list | rm <name>", "info");
		},
	});
}
