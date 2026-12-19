# Study Buddy (`dsh-go-study`)

[简体中文](README.md) · [Main repo](https://github.com/wysking/postgrad-study-engine)

A zero-config native **DSH Go** study plugin: flashcards, error-cause tracking, long-term memory, and optional AnkiDroid sync — all inside native panels, stored locally on your phone with no network calls.

## What's in 0.2.0

1. **Native zero-token flashcard deck**: Tap **Flashcards** above the composer to open the deck directly. Pick one of 4 built-in packs (**CET-4/6 Core**, **Grad Exam Core**, **IELTS / TOEFL**, **Daily & Work**) or add your own terms for any subject. Flip cards locally (`Show meaning` → `Got it`, `Forgot`, or `🚩 New hook` to rewrite a single mnemonic in place).
2. **Quiet error-cause logging**: Tap **Log error** after discussing a problem to distill and save the mistake cause in the background with a toast and strip refresh — without touching your composer. On a blank chat, it opens the native mistake form instead. Mark old items **Fixed** in place, or tap **Practice** to generate a targeted question.
3. **Long-term study memory**: Long-press any reply to **Remember** or **Save error** locally. Idle and cross-day refreshes keep a short summary loaded into new chats so you pick up where you left off.
4. **One-tap AnkiDroid auto-scan & onboarding**: Beginners start straight with a built-in pack. If you use AnkiDroid, tap **Connect AnkiDroid** to scan common collection/backup paths via a temporary read-only snapshot (never modifies your deck; skips personal mnemonic fields). Updates sync incrementally whenever the file timestamp changes, falling back cleanly to the system file picker on restricted Android directories.

## Quick start

- Install `dsh-go-study` from the DSH Go plugin market and restart the engine.
- Slash commands: `/study`, `/study add <term> <meaning>`, `/study export`.
- Data lives under `$DSH_HOME/data/dsh-go-study/vault/`. Requires Node `>=24.0.0`.
- License: [MIT](LICENSE)
