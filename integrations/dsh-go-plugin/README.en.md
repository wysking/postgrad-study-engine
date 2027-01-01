# Study Buddy (`dsh-go-study`)

[简体中文](README.md) · [Source directory](https://github.com/wysking/postgrad-study-engine/tree/main/integrations/dsh-go-plugin)

Sound familiar?

- **Forgetting words as fast as you learn them**: Review a word today, draw a blank tomorrow. Push harder for two days and suddenly you are buried under an avalanche of overdue cards.
- **AI that forgets you every new chat**: You explain your level and weak spots today, only to start from scratch in a fresh thread tomorrow.
- **Messy error logs where "fixed" traps vanish**: System snippets and vague placeholders sneak in, duplicate "1x" entries pile up, and marking an error fixed hides it—only to hit the same trap again two weeks later.

**Study Buddy v0.6 fixes all three.** It turns the AI in your pocket into a personal tutor that remembers where you got stuck, paces your learning, and never interrupts your flow.

## What it does for you

### 1. Smart vocab that never piles up
- **5 full built-in wordbooks (11,000+ words)**: CET-4, CET-6, Grad Exam, IELTS/TOEFL, and Daily & Work—every single word ships with a refined memory hook.
- **One-tap hook swap right on card flip**: Don't like a hook? Tap **Swap hook** or **Ask chat AI** right below the mnemonic without expanding any menu.
- **Rescue-first sorting & auto flag clearing**: Learning steps and borderline-retrievability reviews come first, chat-saved words jump ahead of bulk deck words, red flags are interleaved without blocking your queue, and passing cards auto-clear flags (plus a one-tap Clear flags button).
- **Adaptive pacing (MPC v3.1)**: 7-day forward time-budget lookahead gently dampens or brakes during overload and restarts smoothly when clear.

### 2. Clean error log with forgetting-curve consolidation (zero popups)
- **Always clean**: Built-in sanitizer strips system tags, plugin echoes, empty items, and placeholders. Legacy dirty entries are backed up and cleaned silently on upgrade.
- **Clear root-cause clustering**: Merges similar recurring mistakes instead of stacking vague "1x" duplicates, showing category, earliest deviation, and a concrete check cue plus a top-line pattern insight.
- **"Fixed" never disappears**: Powered by the main engine's `learning-models-0.2` (181-point bounded log-half-life MAP grid + `Beta(1,1)` risk estimation) and evidence gating:
  - **Independent pass**: Intervals expand until promoted to `Stable`;
  - **Hinted/assisted pass**: Scheduled conservatively for next-day independent re-check;
  - **Relapse/fail**: Returns straight to the active queue.
  - **Zero popups**: Your AI judges independent vs hinted passes silently from the conversation.
- **Safe two-step deletion**: Subtle delete trigger requiring explicit **Yes, delete / No, keep** confirmation (for mistakes, notes, and vocab words).

### 3. Seamless cross-chat handoff, compactly packed
- Remembers **where you got stuck → what clicked** in a bounded continuity slot so new chats pick up effortlessly.
- Casual struggles and breakthroughs are captured silently in-turn with zero popups and zero interruption.
- Atomic line-level prompt packing packs entries item-by-item within a compact budget (individual fields have length caps to keep memory lean) without breaking section structure.

### 4. Automatic rolling backups & self-healing
- Maintains rolling snapshots under `$DSH_HOME/data/dsh-go-study/vault/backups/` (pre-migration backup + up to 5 rolling auto snapshots) and automatically heals corrupted primary JSON files from the latest healthy snapshot.

## Quick start

1. Install **Study Buddy** (`dsh-go-study`) from the DSH Go plugin market and restart the engine.
2. Everyday entry points:
   - **Flashcards**: Pick a pack, flip cards, swap hooks on the spot, grade with 4 buttons, and undo mis-taps.
   - **Log error**: Automatically clusters into existing mistakes or updates forgetting-curve retests.
   - **Long-press messages**: Save a note or error cause directly (noise filtered automatically).
   - **Slash commands**: `/study`, `/study on`, `/study off`, `/study add <term> <meaning>`, `/study export`.

## Permissions & local privacy transparency

- **On-device storage & model boundary**: All wordbooks, mistakes, profile memory, handoffs, and rolling backups are stored on-device under `$DSH_HOME/data/dsh-go-study/vault/`, with **no plugin-operated backend or third-party servers**. When study mode or AI features (error distillation, mnemonic rewrite, profile consolidation) are used, only the relevant study snippets are sent to the AI model you configured in DSH (which may be a cloud provider).
- **Why `files` capability is declared**: Used solely for local user-driven features—(1) importing your own Anki (`.colpkg` / `.apkg` / `.anki2`) or delimited wordlists (MoMo, Bubei, Eudic, Shanbay, Baicizhan), and (2) saving full JSON backups or Anki update TSVs to your Downloads folder. Anki inspection is **strictly read-only** and **never reads personal mnemonic fields**.
- **Zero surprise token burn**: Background auto-archive and idle consolidation default to off in **Errors & Memory → Settings**.

## Technical notes

- Vocab scheduling: local **FSRS v4.5** + **7-day forward time-budget MPC v3.1**.
- Error consolidation: pure-JS port of `learning-models-0.2` (181-point bounded log-half-life grid MAP + `Beta(1,1)` risk).
- Zero external runtime dependencies. Requires Node `24+`.
- See the main repository [postgrad-study-engine](https://github.com/wysking/postgrad-study-engine) for the desktop Python engine and automated workflows.
- License: [MIT](LICENSE)
