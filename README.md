# savesecrets (pi extension)

Keeps real secrets out of the model's context, session log, and provider requests.
The agent only ever sees placeholders like `{{secret:root-pw}}`.

## How it works

- `bash` tool: a `spawnHook` replaces `{{secret:NAME}}` with a shell reference to an
  environment variable and injects the real value via `env` — the secret is not in the
  `bash -c` command string / argv.
- `tool_call`: blocks commands that combine a placeholder with risky operations
  (network tools, encoders, redirection/`tee`, interpreters, `/proc/*/environ|cmdline`)
  and blocks direct access to the secrets store path.
- Post-bash scan: after a secret-using command, files under the cwd modified during the
  command are rescanned and secret values (raw or encoded) are replaced with placeholders.
- `tool_result`: real secret values — raw or reversed/URL-encoded/base64/hex, including
  base64 of larger content containing the secret — are scrubbed back to placeholders
  before the result reaches the model / UI / session.
- `input`: a real secret value pasted into the prompt is transformed into its placeholder.
- `before_agent_start`: system prompt and context-file sections (AGENTS.md) are scrubbed
  in both the provider prompt and the persisted session transcript.
- `before_provider_request`: last-resort recursive scrub of the outgoing payload.

Secrets live in `~/.pi/agent/savesecrets.json` (mode 0600, override with
`SAVESECRETS_FILE`):

```json
{
  "root-pw": "<secret-value>",
  "openai": "<secret-value>"
}
```

A missing file makes the extension inert. Edits apply without restarting pi.

## Use

```
echo '{{secret:root-pw}}' | su -c 'some command'
```

From inside pi:

- `/secret add <name>` — prompt for and save a secret (minimum 6 characters)
- `/secret add <name> --force` — accept a short secret (minimum 3 characters; boundary scrubbing)
- `/secret list` — list named placeholders
- `/secret rm <name>` — remove one

## Install

Installed declaratively via `nixos-config/home/pi.nix`: runtime files are copied from
`home/pi/savesecrets/` and home-manager links them into
`~/.pi/agent/extensions/savesecrets`. This repo holds the upstream source copy, tests, and
notes; after editing source here, copy `core.ts`/`index.ts`/`package.json` into
`nixos-config/home/pi/savesecrets/` and run `home-manager switch --flake .#cnw`.
Runtime secrets stay outside Nix at `~/.pi/agent/savesecrets.json` (0600).

## Tests

- `node --test test/core.test.ts` — unit tests for substitution, scrubbing, file scan.
- `test/battery.sh [protected|controls|bypass|all]` — real headless pi turns with unique
  canary secrets; scans stdout/stderr, session JSONL, and the recorded provider payload.
  See `notes/leak-testing.md`.

## Known limits

- The guardrail is not a security boundary: same-user processes can read `/proc`, decode
  arbitrary transformations (custom scripts, split characters), or use tools not on the
  risky list. A hostile model needs an OS sandbox/container with blocked egress.
- Encoded forms caught are reverse, URL-encode, base64 (standard/url-safe), and hex;
  arbitrary transforms, character-splitting, and XOR/custom ciphers are not.
- Files written outside the workspace cwd are not rescanned.
- The injected env vars are inherited by child processes of that one command.
- Values of 3–5 characters are scrubbed only with token-boundary matching (not encoded
  forms); `/secret add` requires `--force` under 6 characters and refuses values under 3.
  Word-like short secrets can be replaced in ordinary text.
- Manually written 3–5 character secrets are also boundary-scrubbed, even without
  `--force`, since the loader does not record how they were added.
