/**
 * savesecrets — keep real secrets out of the model's context and logs.
 *
 * The model only ever sees placeholders like {{secret:root-pw}}.
 * - bash commands: placeholders become env var references; the spawn hook
 *   injects the real values via env (so no secret in bash -c argv).
 * - risky commands (network/encoders/redirection/secrets-file access) are blocked.
 * - modified workspace files are rescanned and scrubbed after a secret-using command.
 * - tool results, session context, user input, and provider payloads are scrubbed
 *   back to placeholders, including common encodings.
 *
 * Secrets live in ~/.pi/agent/savesecrets.json (override with SAVESECRETS_FILE):
 *   { "root-pw": "<secret-value>", "openai": "<secret-value>" }
 * A missing file makes the extension inert.
 */
import { createBashTool, type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
	createScrubber,
	createSecretsLoader,
	defaultSecretsFile,
	envVarName,
	loadSecrets,
	MIN_ADDED_SECRET_LENGTH,
	MIN_SCRUB_LENGTH,
	MIN_SHORT_SECRET_LENGTH,
	placeholder,
	PLACEHOLDER_RE,
	prepareCommand,
	scrubModifiedFiles,
	scrubValue,
	type SecretMap,
} from "./core.ts";

// A command that combines a secret placeholder with any of these is refused.
const RISKY_COMMAND_RE =
	/\b(curl|wget|nc|ncat|netcat|ssh|scp|sftp|telnet|socat|base64|base32|base58|xxd|od|rev|openssl|gzip|bzip2|xz|zstd|gpg|fold|tee|python|python3|node|perl|ruby|awk|sed|printenv)\b|>>?|\/proc\/[^\s]*(environ|cmdline)/i;
const SECRET_STORE_RE = /savesecrets[^\s/]*\.json|SAVESECRETS_FILE/i;

export default function (pi: ExtensionAPI) {
	const getSecrets = createSecretsLoader();

	// Block risky uses of placeholders and direct access to the secrets store.
	pi.on("tool_call", (event) => {
		const input = event.input as Record<string, unknown>;
		const pathish = [input.command, input.path, input.pattern, input.query, input.file]
			.filter((v) => typeof v === "string")
			.join("\n");
		if (SECRET_STORE_RE.test(pathish)) {
			return { block: true, reason: "savesecrets: access to the secrets store is blocked." };
		}
		if (isToolCallEventType("bash", event)) {
			const command = event.input.command;
			if (PLACEHOLDER_RE.test(command) && RISKY_COMMAND_RE.test(command)) {
				return {
					block: true,
					reason:
						"savesecrets: command combines a {{secret:...}} placeholder with a risky operation (network, encoding, redirection, interpreter, or /proc access). Re-run without piping, encoding, redirecting, or scripting the secret.",
				};
			}
		}
	});

	// Substitution happens at spawn via env vars, so no real secret appears in
	// the command string passed to `bash -c`.
	const bashTool = createBashTool(process.cwd(), {
		spawnHook: ({ command, cwd, env }) => {
			const prepared = prepareCommand(command, getSecrets());
			return {
				command: prepared.command,
				cwd,
				env: { ...env, ...prepared.env },
			};
		},
	});

	pi.registerTool({
		...bashTool,
		execute: async (id, params, signal, onUpdate, ctx) => {
			const started = Date.now();
			const usesSecret = new RegExp(PLACEHOLDER_RE.source).test(params.command);
			const result = await bashTool.execute(id, params, signal, onUpdate, ctx);
			if (!usesSecret) return result;
			const changed = scrubModifiedFiles(ctx.cwd, getSecrets(), started);
			if (changed.length === 0) return result;
			const note = `\nsavesecrets: replaced secret values with placeholders in modified files: ${changed.join(", ")}`;
			const content = Array.isArray(result.content) ? [...result.content] : [];
			const last = content[content.length - 1];
			if (last && last.type === "text") {
				content[content.length - 1] = { ...last, text: last.text + note };
			} else {
				content.push({ type: "text", text: note.trim() });
			}
			return { ...result, content };
		},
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

	// /secret add <name> [--force] | list | rm <name> — manage secrets without leaving pi.
	pi.registerCommand("secret", {
		description: "Manage savesecrets: /secret add <name> [--force] | list | rm <name>",
		handler: async (args, ctx) => {
			const [action, name, flag] = args.trim().split(/\s+/);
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
				if (value.length < MIN_SHORT_SECRET_LENGTH) {
					ctx.ui.notify(
						`Secret too short: use at least ${MIN_SHORT_SECRET_LENGTH} characters (values under ${MIN_SHORT_SECRET_LENGTH} cannot be scrubbed safely).`,
						"error",
					);
					return;
				}
				const forced = flag === "--force";
				if (value.length < MIN_ADDED_SECRET_LENGTH && !forced) {
					ctx.ui.notify(
						`Secret shorter than ${MIN_ADDED_SECRET_LENGTH} characters: re-run /secret add ${name} --force to accept it. Short values use token-boundary scrubbing only, so word-like values may be replaced in ordinary text.`,
						"warning",
					);
					return;
				}
				const map = loadSecrets(file);
				map[name] = value;
				save(map);
				ctx.ui.notify(
					`Saved ${placeholder(name)} (shell env ${envVarName(name)}) to ${file} (0600)${value.length < MIN_SCRUB_LENGTH ? " — short value: boundary scrubbing only" : ""}`,
					"info",
				);
				return;
			}

			ctx.ui.notify("Usage: /secret add <name> [--force] | list | rm <name>", "info");
		},
	});
}
