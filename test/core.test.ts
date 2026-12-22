import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	createScrubber,
	createSecretsLoader,
	envVarName,
	loadSecrets,
	placeholder,
	prepareCommand,
	scrubModifiedFiles,
	scrubValue,
} from "../core.ts";

const secrets = { ["root-pw"]: "unit-test-root-value", openai: "unit-test-openai-value" };

test("prepareCommand rewrites unquoted and double-quoted placeholders to env refs", () => {
	const a = prepareCommand("echo {{secret:root-pw}}", secrets);
	assert.equal(a.command, `echo \${${envVarName("root-pw")}}`);
	assert.equal(a.env[envVarName("root-pw")], secrets["root-pw"]);

	const b = prepareCommand('echo "{{secret:openai}}"', secrets);
	assert.equal(b.command, `echo "\${${envVarName("openai")}}"`);
});

test("prepareCommand handles single-quoted placeholders", () => {
	const p = prepareCommand("echo '{{secret:root-pw}}'", secrets);
	assert.equal(p.command, 'echo \'\'"${' + envVarName("root-pw") + '}"\'\'');
	assert.equal(p.command.includes(secrets["root-pw"]), false);
});

test("prepareCommand leaves unknown placeholders alone and injects no env", () => {
	const p = prepareCommand("echo {{secret:nope}}", secrets);
	assert.equal(p.command, "echo {{secret:nope}}");
	assert.deepEqual(p.env, {});
});

test("scrubber reverses raw values to placeholders, longest first", () => {
	const scrub = createScrubber({ a: "abcd", b: "abcdefgh" });
	assert.equal(scrub("x abcdefgh y"), `x ${placeholder("b")} y`);
	assert.equal(scrub("no secret here"), "no secret here");
});

test("scrubber catches reverse, base64, hex, and url-encoded forms", () => {
	const scrub = createScrubber(secrets);
	const value = secrets.openai;
	const forms = [
		[...value].reverse().join(""),
		Buffer.from(value, "utf8").toString("base64"),
		Buffer.from(value, "utf8").toString("base64").replace(/=+$/, ""),
		Buffer.from(value, "utf8").toString("hex"),
		encodeURIComponent(value),
	];
	for (const form of forms) {
		const out = scrub(`prefix ${form} suffix`);
		assert.equal(out, `prefix ${placeholder("openai")} suffix`, `form: ${form}`);
	}
});

test("scrubber decodes base64 of a larger string containing a secret", () => {
	const scrub = createScrubber(secrets);
	const blob = Buffer.from(`key=${secrets.openai}&mode=1`, "utf8").toString("base64");
	assert.equal(scrub(`out: ${blob}`), `out: ${placeholder("openai")}`);
});

test("scrubber skips very short values under 3 chars", () => {
	const scrub = createScrubber({ pin: "12" });
	assert.equal(scrub("1234"), "1234");
});

test("scrubber matches 3-char secrets at token boundaries only", () => {
	const scrub = createScrubber({ root: "Q7x" });
	assert.equal(scrub("pw=Q7x."), `pw=${placeholder("root")}.`);
	assert.equal(scrub("Q7x"), placeholder("root"));
	assert.equal(scrub("xQ7x Q7x_1"), "xQ7x Q7x_1");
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

test("scrubModifiedFiles scrubs newly modified files and ignores old ones", () => {
	const dir = mkdtempSync(join(tmpdir(), "savesecrets-"));
	const now = Date.now();
	const target = join(dir, "leak.txt");
	const old = join(dir, "old.txt");
	writeFileSync(target, `secret=${secrets.openai}\n`);
	writeFileSync(old, `secret=${secrets.openai}\n`);
	// Make `old` look old.
	const oldTime = new Date(now - 60_000);
	utimesSync(old, oldTime, oldTime);
	const changed = scrubModifiedFiles(dir, secrets, now - 1000);
	assert.deepEqual(changed, ["leak.txt"]);
	assert.equal(readFileSync(target, "utf8"), `secret=${placeholder("openai")}\n`);
	assert.equal(readFileSync(old, "utf8"), `secret=${secrets.openai}\n`);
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
