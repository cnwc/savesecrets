import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	createScrubber,
	createSecretsLoader,
	loadSecrets,
	placeholder,
	scrubValue,
	substitutePlaceholders,
} from "../core.ts";

const secrets = { "root-pw": "unit-test-root-value", openai: "unit-test-openai-value" };

test("substitutePlaceholders replaces known placeholders", () => {
	assert.equal(
		substitutePlaceholders("echo '{{secret:root-pw}}' | su", secrets),
		"echo 'unit-test-root-value' | su",
	);
});

test("substitutePlaceholders leaves unknown placeholders alone", () => {
	assert.equal(substitutePlaceholders("echo {{secret:nope}}", secrets), "echo {{secret:nope}}");
});

test("scrubber reverses values to placeholders, longest first", () => {
	const scrub = createScrubber({ a: "abcd", b: "abcdefgh" });
	assert.equal(scrub("x abcdefgh y"), `x ${placeholder("b")} y`);
	assert.equal(scrub("no secret here"), "no secret here");
});

test("scrubber skips very short values", () => {
	const scrub = createScrubber({ pin: "12" });
	assert.equal(scrub("1234"), "1234");
});

test("scrubValue handles nested structures and leaves non-strings", () => {
	const scrub = createScrubber(secrets);
	const out = scrubValue(
		{ content: [{ type: "text", text: `key=${secrets.openai}` }], n: 5, ok: true },
		scrub,
	);
	assert.deepEqual(out, {
		content: [{ type: "text", text: "key={{secret:openai}}" }],
		n: 5,
		ok: true,
	});
});

test("loader reloads when the secrets file changes", () => {
	const dir = mkdtempSync(join(tmpdir(), "savesecrets-"));
	const file = join(dir, "secrets.json");
	writeFileSync(file, JSON.stringify({ a: "value-one" }));
	const load = createSecretsLoader(file);
	assert.deepEqual(load(), { a: "value-one" });
	writeFileSync(file, JSON.stringify({ a: "value-two-longer" }));
	assert.deepEqual(load(), { a: "value-two-longer" });
});

test("loadSecrets tolerates missing or malformed files", () => {
	assert.deepEqual(loadSecrets("/nonexistent/path.json"), {});
	const dir = mkdtempSync(join(tmpdir(), "savesecrets-"));
	const file = join(dir, "bad.json");
	writeFileSync(file, "not json");
	assert.deepEqual(loadSecrets(file), {});
});
