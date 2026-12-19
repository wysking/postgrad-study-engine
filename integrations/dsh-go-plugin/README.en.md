# Study Buddy (`dsh-go-study`)

[简体中文](README.md) · [Main repo](https://github.com/wysking/postgrad-study-engine)

A zero-config native **DSH Go** study plugin: flashcards, error-cause tracking, long-term memory, and optional AnkiDroid sync — all inside native panels, stored locally on your phone with no network calls.

## What's in 0.2.2

1. **Automatic archiving after every practice turn**: Chat normally — whenever a turn ends (`turn/end`), a background archiver checks whether the new dialogue involves studying/mistakes/vocab and saves structured entries automatically (skipping casual chatter and turns already logged via `study_remember`). The empty Errors & Memory screen stays calm with an `Archive this chat` button; the manual form is tucked inside a collapsed section.
2. **Native zero-token flashcard deck**: Tap **Flashcards** above the composer to open the deck directly. Pick one of 4 built-in packs (**CET-4/6 Core**, **Grad Exam Core**, **IELTS / TOEFL**, **Daily & Work**) or add your own terms for any subject. Flip cards locally (`Show meaning` → `Got it`, `Forgot`, or `🚩 New hook` to rewrite a single mnemonic in place).
3. **Quiet error-cause logging**: Tap **Log error** after discussing a problem to distill and save the mistake cause in the background with a toast and strip refresh — without touching your composer. Mark old items **Fixed** in place, or tap **Practice** to generate a targeted question.
4. **Long-term study memory**: Long-press any reply to **Remember** or **Save error** locally. Idle and cross-day refreshes keep a short summary loaded into new chats so you pick up where you left off.
5. **Read-only AnkiDroid auto-scan with clear diagnostics**: **Connect AnkiDroid** scans `/sdcard` and `/storage/emulated/0` (never jumps into the system file picker unexpectedly). When a deck isn't found, it explains inline whether phone file access is off, Android/data is restricted, or no backup exists yet. Tap **Pick file** whenever you want to choose a backup manually.

## Quick start

- Install `dsh-go-study` from the DSH Go plugin market and restart the engine.
- Slash commands: `/study`, `/study add <term> <meaning>`, `/study export`.
- Data lives under `$DSH_HOME/data/dsh-go-study/vault/`. Requires Node `>=24.0.0`.
- License: [MIT](LICENSE)
