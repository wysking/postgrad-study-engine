# Study Buddy · Vocab, Errors & Anki (`dsh-go-study`)

[简体中文](README.md) · [Main repo: postgrad-study-engine](https://github.com/wysking/postgrad-study-engine)

A zero-config, on-device **DSH Go** native plugin for everyday studying. No MCP server, no GitHub setup, no cron jobs — just three focused tools that work offline right inside your chat:

1. **Long-term study memory**: Keeps a concise plain-language summary of what you are learning, common traps, and preferred explanations. Automatically loaded into new chats and refreshed when idle or on demand.
2. **Error-cause tracker**: Tap **Log error** above the composer or long-press any reply → **Save error** to collect recurring mistakes. Tap any item to generate a targeted practice question, or mark it resolved once fixed.
3. **Vocab notebook & read-only AnkiDroid helper**: Flag tricky words and rewrite mnemonics in place, or import an AnkiDroid `.colpkg` export (without media) / `.tsv` via the native file picker to get tomorrow's adaptive new-card limit, stubborn cards, and red-flagged words. Copy a standard `#separator:tab` TSV back into AnkiDroid without losing FSRS history.

## Privacy & safety

- **100% local & zero network**: Zero runtime npm dependencies, zero child processes, zero telemetry, zero network calls.
- **Strict Anki read-only privacy**: Uses Node 24 built-in `node:zlib` (including Zstd for `collection.anki21b`) and `node:sqlite` in `readOnly: true` mode. Only reads field 0 (word) and field 1 (core meaning); field 2+ (personal mnemonics such as `Private_Hook`) are never read, stored, or sent to any model.
- **Open-format storage**: Persists append-only JSONL under `$DSH_HOME/data/dsh-go-study/vault/` compatible with [`postgrad-study-engine`](https://github.com/wysking/postgrad-study-engine).

## Want fully automated cloud AnkiWeb sync & Git vault?

Visit **[wysking/postgrad-study-engine](https://github.com/wysking/postgrad-study-engine)** for the full Python Core engine, half-life / optional FSRS modeling, and `integrations/ankiweb-sync/`.

## Compatibility

- Requires Node `>=24.0.0` (built-in `node:sqlite` and `zlib.zstdDecompressSync`).
- Native slots (`composer.strip`, `composer.actions`, `message.actions`, `panels`) run on DSH Go hosts with the native bridge; tool calls, `/study` slash command, and read-only tool cards work everywhere.
- License: [MIT](LICENSE)
