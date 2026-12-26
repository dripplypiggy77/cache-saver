# cache-saver

A [Claude Code mod](https://code.claude.com/docs/en/plugins/mods/overview) that cuts wasted tokens, mostly when you return to an old session whose [prompt cache](https://code.claude.com/docs/en/prompt-caching) has expired.

It runs inside Claude Code. No proxy, no service, no telemetry, no runtime dependencies, no keep-alive pings, and it never edits transcripts. Its hooks make no model calls.

## What it does

| Feature | How |
| --- | --- |
| **Cold-resume guard** | If the cache has probably expired and the context is over 50k tokens, your prompt is stopped once, before it reaches the model. You see the idle time and the approximate tokens. Send it again to continue anyway. |
| **Warm handoff** | `/cache-saver:handoff` writes a handoff under 1,500 tokens. You are reminded at 100k context, then every 50k of growth. |
| **Free fallback** | After each turn a script saves recent prompts, edited files and `git status`, in case you forget. |
| **Fresh start** | `/clear`, then `/cache-saver:continue` loads only the latest handoff (or the fallback). |
| **Cooldown row** | Above the prompt: how long the cache stays warm, in yellow. While a cold cache reloads, one small line with a walking pixel critter replaces it. Terminal and desktop app only. |
| **Smaller output** | Long test, build and log output is shortened. Errors and exit codes stay. The full text is saved locally. |
| **Stats** | `/cache-saver:stats`: cache reads, writes, uncached input, likely misses, biggest tool results. |
| **Settings check** | `/cache-saver:check`: cache TTLs, idle compaction, MCP servers, CLAUDE.md size. It changes nothing. |

## Measured

One run each on 2026-12-26, Claude Code 2.1.358, Haiku, on a generated project, with the 5-minute TTL forced (`FORCE_PROMPT_CACHING_5M=1`). Token counts are the API's own, for the same question asked both ways after the cache had expired.

| Route | Cache write | Cache read | Uncached |
| --- | --- | --- | --- |
| Cold resume (send again) | 124,184 | 0 | 2 |
| `/clear`-style new session + `/cache-saver:continue` | 49,981 | 0 | 2 |

- The handoff route processed **60% fewer tokens** for that request.
- The handoff is not free. Writing it while warm cost 119,944 tokens of cache read, 1,288 of cache write and 1,024 of output. Weighted at list-price multipliers (read 0.1x, write 1.25x, output 5x) that is about 19k base-rate tokens, so the whole handoff route came to about 81k against 155k: **about 48% cheaper**.
- About 49k of the new session was fixed overhead (system prompt, tools, MCP servers) that no handoff can remove. With a smaller context the saving shrinks.
- Both answers were correct. This was one short question, not a test of how well work continues from a handoff.
- Trimming: a complete failed test output of 5.6k characters reached Claude as 3.0k; a successful 13.4k build log as 2.4k.
## Requirements

Claude Code **2.1.287 or later** (mods). Built and tested on 2.1.358 on Windows. `git` is optional; without it the fallback omits `git status`.

## Install

From GitHub, at the Claude Code prompt:

```
/plugin install cache-saver --marketplace <owner>/cache-saver
```

From a local clone, for one session:

```
claude --plugin-dir /path/to/cache-saver
```

Or keep it installed from a local folder:

```
claude plugin marketplace add /path/to/cache-saver
claude plugin install cache-saver@cache-saver
```

## Config

Set these in `/config`, or under `pluginConfigs["cache-saver"].options` in `~/.claude/settings.json`.

| Option | Default | Meaning |
| --- | --- | --- |
| `guardTokens` | 50000 | A cold send is stopped only above this context size |
| `remindAtTokens` | 100000 | First handoff reminder |
| `remindStepTokens` | 50000 | Growth needed before the next reminder |
| `countdown` | true | Show the cooldown row |
| `trimOutput` | true | Shorten noisy output |
| `trimAboveChars` | 4000 | Output shorter than this is left alone |

The cache lifetime is Claude Code's own setting (`promptCacheTtl`), not one of these.

## Files it writes

`<project>/.cache-saver/` holds `handoff.md`, `fallback.md`, `blocked-prompt.md` and `output/`. The folder contains its own `.gitignore` with `*`, so nothing in it is committed. Delete it whenever you like; nothing else cleans `output/`.

Session records and token counts are kept in the mod's own store under your Claude Code config folder, and dropped after 30 days of inactivity.

## Uninstall

```
claude plugin uninstall cache-saver@cache-saver
claude plugin marketplace remove cache-saver
```

Then delete any `.cache-saver/` folders.

## Limitations

- **Where the row shows.** Mods draw in the `claude` terminal and the desktop app's Code tab. Under `claude -p`, the Agent SDK and apps built on it, the guard and the rest still run but nothing is drawn.
- **The loading bar is not a progress bar.** Claude Code reports no progress for a reload, so the critter just goes round until the reply starts.
- **"Probably expired" is an estimate.** It uses the expiry Claude Code reports, or idle time against the TTL. The server can drop a cache earlier. A model switch or changed tool list also misses, and the guard does not predict those.
- **The block is once.** After you send again, it stays quiet until the next cold spell.
- **Fails open.** If anything is missing or breaks, your prompt goes through and output stays whole.
- **Failed commands:** Claude Code itself cuts a failed command's output to about 10,000 characters before any mod sees it. cache-saver leaves such output untouched, so lines lost there are lost with or without it. Only complete failed output is shortened, and Claude reads it as an error result beginning "The command ran and failed".
- **Very large successful output** that Claude Code already saved to a file is also left alone.
- **Trimming covers known test, build and log commands** only, and skips any command that also prints a file. An error line it does not recognise can be omitted from what Claude sees; it is still in the saved file.
- **Redaction is pattern-based** and can miss secrets. Treat `.cache-saver/` as private. Your transcript is Claude Code's own and is not redacted.
- **Stats** start when the mod is installed, cover one session, and tool sizes are characters / 4. The TTL comparison replays gaps between turns at list-price multipliers and ignores tool steps inside a turn.
- **One project, several sessions at once:** they share `handoff.md` and `fallback.md`; the last writer wins.
- **Other cache mods:** do not run a second cold-send guard beside this one, or you will be stopped twice.
- Subagent tool output is trimmed too; the guard applies to your own prompts only.

## Develop

```
claude plugin validate .
claude plugin test .
```

## License

MIT
