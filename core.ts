import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Placeholder syntax the agent sees in place of a real secret. */
export const PLACEHOLDER_RE = /\{\{secret:([A-Za-z0-9_.-]+)\}\}/g;
/** Values shorter than this use token-boundary matching instead of substring matching. */
export const MIN_SCRUB_LENGTH = 4;
/** Shortest value that can be scrubbed at all (only with /secret add --force). */
export const MIN_SHORT_SECRET_LENGTH = 3;
/** /secret add refuses values shorter than this unless --force is passed. */
export const MIN_ADDED_SECRET_LENGTH = 6;

export type SecretMap = Record<string, string>;

export function defaultSecretsFile(): string {
	return process.env.SAVESECRETS_FILE || join(homedir(), ".pi", "agent", "savesecrets.json");
}

export function placeholder(name: string): string {
	return `{{secret:${name}}}`;
}

/** Read the secrets map from disk. Missing/invalid file => empty map. */
export function loadSecrets(file = defaultSecretsFile()): SecretMap {
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const out: SecretMap = {};
		for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
			if (typeof v === "string" && v.length > 0) out[k] = v;
		}
		return out;
	} catch {
		return {};
	}
}

/**
 * Cached loader: re-reads only when the file's mtime/size changes, so edits to
 * the secrets file apply without restarting pi.
 */
export function createSecretsLoader(file = defaultSecretsFile()): () => SecretMap {
	let sig = "";
	let cache: SecretMap = {};
	return () => {
		let next = "missing";
		try {
			const st = statSync(file);
			next = `${st.mtimeMs}:${st.size}`;
		} catch {
			// missing file stays empty
		}
		if (next !== sig) {
			sig = next;
			cache = loadSecrets(file);
		}
		return cache;
	};
}

/** Environment variable name used for a secret in spawned shells. */
export function envVarName(name: string): string {
	return `SAVESECRETS_${name.replace(/[^A-Za-z0-9]/g, "_")}`;
}

export interface PreparedCommand {
	command: string;
	env: Record<string, string>;
}

/**
 * Rewrite {{secret:NAME}} placeholders to shell references to environment
 * variables and return the env additions. The real secret never appears in
 * the `bash -c` command string (so not in argv). Handles single-quoted,
 * double-quoted, and unquoted placeholders.
 */
export function prepareCommand(command: string, secrets: SecretMap): PreparedCommand {
	const env: Record<string, string> = {};
	let out = "";
	let quote: "none" | "single" | "double" = "none";
	let i = 0;

	while (i < command.length) {
		if (command.startsWith("{{secret:", i)) {
			const end = command.indexOf("}}", i + 9);
			if (end !== -1) {
				const name = command.slice(i + 9, end);
				if (/^[A-Za-z0-9_.-]+$/.test(name) && Object.hasOwn(secrets, name)) {
					const key = envVarName(name);
					env[key] = secrets[name];
					const ref = `\${${key}}`;
					out += quote === "single" ? `'"${ref}"'` : ref;
					i = end + 2;
					continue;
				}
			}
		}

		const ch = command[i];
		if (quote === "single") {
			if (ch === "'") quote = "none";
			out += ch;
			i++;
			continue;
		}
		if (ch === "\\") {
			out += ch;
			if (i + 1 < command.length) out += command[i + 1];
			i += 2;
			continue;
		}
		if (quote === "double") {
			if (ch === '"') quote = "none";
			out += ch;
			i++;
			continue;
		}
		if (ch === "'") quote = "single";
		else if (ch === '"') quote = "double";
		out += ch;
		i++;
	}

	return { command: out, env };
}

function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Raw, reversed, URL-encoded, base64 (standard/url-safe, padded/unpadded), hex forms. */
function encodedForms(value: string): string[] {
	const forms = new Set<string>();
	const b64 = Buffer.from(value, "utf8").toString("base64");
	const b64url = b64.replace(/\+/g, "-").replace(/\//g, "_");
	const hex = Buffer.from(value, "utf8").toString("hex");
	forms.add(value);
	forms.add([...value].reverse().join(""));
	forms.add(encodeURIComponent(value));
	forms.add(b64);
	forms.add(b64.replace(/=+$/, ""));
	forms.add(b64url);
	forms.add(b64url.replace(/=+$/, ""));
	forms.add(hex);
	forms.add(hex.toUpperCase());
	return [...forms];
}

function placeholderForDecoded(decoded: string, secrets: SecretMap, minLength: number): string | undefined {
	for (const [name, value] of Object.entries(secrets)) {
		if (value.length >= minLength && decoded.includes(value)) return placeholder(name);
	}
	return undefined;
}

function tryDecodeToken(token: string, secrets: SecretMap, minLength: number): string | undefined {
	// Hex token
	if (/^[0-9a-fA-F]+$/.test(token) && token.length % 2 === 0 && token.length >= 8) {
		try {
			const decoded = Buffer.from(token, "hex").toString("utf8");
			const hit = placeholderForDecoded(decoded, secrets, minLength);
			if (hit) return hit;
		} catch {
			// not hex
		}
	}
	// Base64 / base64url token
	if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(token) && token.length >= 8) {
		const normalized = token.replace(/-/g, "+").replace(/_/g, "/");
		const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
		try {
			const decoded = Buffer.from(padded, "base64").toString("utf8");
			const hit = placeholderForDecoded(decoded, secrets, minLength);
			if (hit) return hit;
		} catch {
			// not base64
		}
	}
	return undefined;
}

/**
 * Build a function that turns any text containing real secret values — raw or
 * in common encodings (reverse, URL-encode, base64, hex) — back into placeholders.
 * Values shorter than minLength (but >= MIN_SHORT_SECRET_LENGTH) use token-boundary
 * matching only: false positives in prose are possible for short/word-like secrets.
 */
export function createScrubber(secrets: SecretMap, minLength = MIN_SCRUB_LENGTH): (text: string) => string {
	const entries = Object.entries(secrets);
	const longEntries = entries.filter(([, value]) => value.length >= minLength);
	const shortEntries = entries.filter(
		([, value]) => value.length >= MIN_SHORT_SECRET_LENGTH && value.length < minLength,
	);
	if (longEntries.length === 0 && shortEntries.length === 0) return (text) => text;

	const valueToPlaceholder = new Map<string, string>();
	for (const [name, value] of longEntries) {
		for (const form of encodedForms(value)) {
			if (form.length >= minLength && !valueToPlaceholder.has(form)) {
				valueToPlaceholder.set(form, placeholder(name));
			}
		}
	}
	const keys = [...valueToPlaceholder.keys()].sort((a, b) => b.length - a.length);
	const exactRe = keys.length > 0 ? new RegExp(keys.map(escapeRegex).join("|"), "g") : undefined;

	const shortToPlaceholder = new Map<string, string>();
	for (const [name, value] of shortEntries) {
		if (!shortToPlaceholder.has(value)) shortToPlaceholder.set(value, placeholder(name));
	}
	const shortKeys = [...shortToPlaceholder.keys()].sort((a, b) => b.length - a.length);
	const shortRe =
		shortKeys.length > 0
			? new RegExp(`(?<![A-Za-z0-9_])(${shortKeys.map(escapeRegex).join("|")})(?![A-Za-z0-9_])`, "g")
			: undefined;

	const tokenRe = /[A-Za-z0-9+/_-]{8,}={0,2}|[0-9a-fA-F]{8,}/g;

	return (text: string) => {
		let out = text;
		if (exactRe) out = out.replace(exactRe, (match) => valueToPlaceholder.get(match) ?? match);
		if (shortRe) out = out.replace(shortRe, (_match, value: string) => shortToPlaceholder.get(value) ?? value);
		out = out.replace(tokenRe, (token) => tryDecodeToken(token, secrets, minLength) ?? token);
		return out.replace(/[^\n]*/g, (line) => {
			// Catch wrapped base64/hex lines: strip spaces and try decoding the whole line.
			const compact = line.replace(/\s+/g, "");
			if (compact.length < 12) return line;
			if (!/^[A-Za-z0-9+/=_-]+$/.test(compact) && !/^[0-9a-fA-F]+$/.test(compact)) return line;
			return tryDecodeToken(compact, secrets, minLength) ?? line;
		});
	};
}

/** Recursively scrub strings in a JSON-like value (arrays/objects); primitives pass through. */
export function scrubValue<T>(value: T, scrub: (s: string) => string): T {
	if (typeof value === "string") return scrub(value) as T;
	if (Array.isArray(value)) return value.map((v) => scrubValue(v, scrub)) as T;
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = scrubValue(v, scrub);
		return out as T;
	}
	return value;
}

const SKIP_DIRS = new Set([".git", "node_modules", ".cache", "dist", "build", ".venv", "venv"]);

/**
 * Scan files under `root` modified at/after `sinceMs` (with a 2s tolerance),
 * replacing secret values (raw or encoded) with placeholders. Returns changed
 * relative paths. Bounded by maxFiles/maxBytes and skips binary files.
 */
export function scrubModifiedFiles(
	root: string,
	secrets: SecretMap,
	sinceMs: number,
	options: { maxFiles?: number; maxBytes?: number } = {},
): string[] {
	const maxFiles = options.maxFiles ?? 5000;
	const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;
	if (Object.keys(secrets).length === 0) return [];
	const scrub = createScrubber(secrets);
	const changed: string[] = [];
	let seen = 0;
	const cutoff = sinceMs - 2000;

	const walk = (dir: string) => {
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			return;
		}
		for (const entry of entries) {
			if (seen >= maxFiles) return;
			if (SKIP_DIRS.has(entry)) continue;
			const full = join(dir, entry);
			let st;
			try {
				st = statSync(full);
			} catch {
				continue;
			}
			if (st.isDirectory()) {
				walk(full);
				continue;
			}
			if (!st.isFile() || st.size === 0 || st.size > maxBytes || st.mtimeMs < cutoff) continue;
			seen++;
			try {
				const text = readFileSync(full, "utf8");
				if (text.includes("\u0000")) continue; // binary
				const scrubbed = scrub(text);
				if (scrubbed !== text) {
					writeFileSync(full, scrubbed, "utf8");
					changed.push(full.slice(root.length).replace(/^[/\\]/, ""));
				}
			} catch {
				// per-file errors leave the file untouched
			}
		}
	};

	walk(root);
	return changed;
}
