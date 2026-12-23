# Study Buddy (`dsh-go-study`)

[简体中文](README.md) · [Source directory](https://github.com/wysking/postgrad-study-engine/tree/main/integrations/dsh-go-plugin)

Sound familiar?

- **Forgetting words as fast as you learn them**: Review a word today, draw a blank tomorrow. Push harder for two days and suddenly you are buried under an avalanche of overdue cards.
- **AI that forgets you every new chat**: You explain your level and weak spots today, only to start from scratch in a fresh thread tomorrow.
- **Mistakes that disappear into chat history**: You nod along when reading the explanation, then fall into the exact same trap two weeks later.

**Study Buddy exists to fix all three.** It turns the AI in your pocket into a personal tutor that remembers you, paces your learning, and helps you make it to the finish line.

## What it does for you

### 1. Words that actually stick — without review avalanches
- **5 full built-in wordbooks (11,000+ words)**: CET-4, CET-6, Grad Exam, IELTS/TOEFL, and Daily & Work. Pick a book and start right away with no batch picking, or add your own terms for any subject.
- **Memorable hooks for every word**: Every single one of the 11,476 unique words ships with a refined root, sound, visual, or contrast hook. Not clicking? Tap **New hook** or **Ask chat AI**, and save your favorites as style examples so future rewrites match how your brain remembers.
- **Adaptive pacing that protects your momentum**: Set a comfortable daily time budget (default 15 min) and let the 7-day lookahead balance your workload automatically—slowing down gently or clearing backlog when you are overloaded, then restarting smoothly when the queue clears.

### 2. Long-term memory across conversations
- As you study, key progress, blind spots, and preferences accumulate locally in a compact learner profile.
- Every new chat picks up where you left off, so your AI feels more like a tutor who has coached you for months.

### 3. An error log that turns traps into points
- Tap **Log error** after working through a problem to distill the root cause cleanly without cluttering the chat. Recurring mistakes merge automatically and bubble to the top.
- Tap **Practice similar** anytime to drill a targeted question, then mark it fixed once it truly clicks.

### 4. Stays quiet when you aren't studying, stays on your phone
- Pause study prompts per chat anytime from the menu (**Study mode**) or `/study off`.
- Everything lives locally on your device—no third-party servers.

## Quick start

1. Install **Study Buddy** (`dsh-go-study`) from the DSH Go plugin market and restart the engine.
2. Everyday entry points:
   - **Flashcards**: Pick a pack, flip cards, grade with 4 buttons (Again / Hard / Good / Easy), undo a mis-tap, and track your streak and 7-day trend.
   - **Log error**: Capture mistakes in one tap and drill recurring traps.
   - **Long-press messages**: Save a note or error cause directly.
   - **Slash commands**: `/study`, `/study on`, `/study off`, `/study add <term> <meaning>`, `/study export`.

## Getting updates

After a new release lands in the market index, pull to refresh the DSH Go plugin market and tap the update badge in **Installed**.

## Technical & data notes

- Powered locally by **FSRS v4.5** and a **7-day forward time-budget anti-avalanche controller** (asymmetric strain estimation, continuous soft damping, safe restart floor, and tomorrow preview). Optional background consolidation defaults to off in **Errors & Memory → Settings**.
- Optional read-only AnkiDroid sync is available (basic delimited import/export is also included as an evolving experimental path); personal mnemonic fields are never read when inspecting Anki.
- Data is stored under `$DSH_HOME/data/dsh-go-study/vault/` with zero external runtime dependencies. Requires Node `24+`.
- See the main repository [postgrad-study-engine](https://github.com/wysking/postgrad-study-engine) for the desktop Python engine and automated workflows.
- License: [MIT](LICENSE)
