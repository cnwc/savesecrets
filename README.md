# savesecrets (pi extension)

Keeps real secrets out of the model's context, session log, and provider requests.
The agent only ever sees placeholders like `{{secret:root-pw}}`.

## How it works

- `bash` tool: a `spawnHook` replaces `{{secret:NAME}}` with the real value at process
  spawn, so the real value never enters the model-authored tool input or session log.
- `tool_result`: real secret values are scrubbed back to placeholders before the result
  reaches the model / UI / session.
- `input`: a real secret value pasted into the prompt is transformed into its placeholder.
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

- `/secret add <name>` — prompt for and save a secret
- `/secret list` — list named placeholders
- `/secret rm <name>` — remove one

## Install

Auto-discovered at `~/.pi/agent/extensions/savesecrets` (symlinked to this directory).
For a declarative setup, copy the files into `nixos-config/home/pi/` and add them to the
pi extension list.

## Known limits

- Any command that can read the secret can also exfiltrate it (e.g. pipe it to `curl`);
  this prevents accidental context/log leakage, not a hostile model.
- Scrubbing matches the exact secret string. Encoded/transformed copies (base64, split
  across lines, etc.) are not caught.
- Substitution in shell commands places the real value in the shell's argv (visible to
  the same user via `ps`), not other users' context.
- Values shorter than 4 characters are not scrubbed (too many false positives).
