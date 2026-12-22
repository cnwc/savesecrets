import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Placeholder syntax the agent sees in place of a real secret. */
export const PLACEHOLDER_RE = /\{\{secret:([A-Za-z0-9_.-]+)\}\}/g;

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

/** Replace {{secret:NAME}} placeholders in a shell command with real values. */
export function substitutePlaceholders(text: string, secrets: SecretMap): string {
	return text.replace(PLACEHOLDER_RE, (whole, name: string) => {
		return Object.hasOwn(secrets, name) ? secrets[name] : whole;
	});
}

/** Build a function that turns any text containing real secret values back into placeholders. */
export function createScrubber(secrets: SecretMap, minLength = 4): (text: string) => string {
	const pairs = Object.entries(secrets)
		.filter(([, value]) => value.length >= minLength)
		// Longest values first, so a secret that contains another secret wins.
		.sort((a, b) => b[1].length - a[1].length);
	if (pairs.length === 0) return (text) => text;

	const valueToPlaceholder = new Map<string, string>();
	for (const [name, value] of pairs) {
		if (!valueToPlaceholder.has(value)) valueToPlaceholder.set(value, placeholder(name));
	}
	const escaped = [...valueToPlaceholder.keys()].map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
	const re = new RegExp(escaped.join("|"), "g");
	return (text: string) => text.replace(re, (match) => valueToPlaceholder.get(match) ?? match);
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
