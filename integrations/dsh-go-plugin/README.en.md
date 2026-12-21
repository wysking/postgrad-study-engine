# Study Buddy (`dsh-go-study`)

[简体中文](README.md) · [Source directory](https://github.com/wysking/postgrad-study-engine/tree/main/integrations/dsh-go-plugin)

A zero-config native **DSH Go** study plugin: FSRS v4.5 flashcards, error-cause tracking, long-term memory, multi-app vocab import, and optional AnkiDroid sync — all stored locally on your phone with no network calls.

## What's in 0.4.0

- **Balanced anti-avalanche MPC v3.1 pacing (offline flashcards & Anki sync parity)**:
  - **7-day forward time-budget MPC**: Looks ahead across the next 7 days of due reviews against your chosen daily budget (`10 / 15 / 20 / 30` min) so Day-1 troughs never trigger over-admission spikes.
  - **Asymmetric EWMA strain estimator**: Lowers `Hard` weight to `0.15`; attacks immediately when worsening with enough samples (`today_n1 >= 15`), yet releases multi-day lockout smoothly on healthy recovery days.
  - **Continuous soft damping + genuine-overload brake**: Scales down smoothly (`α ∈ [0.35, 1.0]`) across `20%–35%` strain without starving progress; brakes to `0` only on real overload (`overdue >= 15`, `strain >= 38%`, or reviews `>= 85%` of budget).
  - **Cruise floor & safe restart**: Keeps a `4`-word cruise floor when light, restarts safely from `0` to `6` on clear light queues, ramps by `+3/day` up to your cap (`10 / 15 / 20 / 30 / 50`), and displays live regime badge, `α`, 7-day peak, and tomorrow preview (toggleable back to fixed quota anytime).

## What's in 0.3.0

1. **Zero surprise background token burn**: Both **auto-archive** and **auto-consolidate** are **OFF by default**. Enable them anytime in **Errors & Memory → Settings**; even when enabled, a local keyword pre-filter skips casual chatter/coding turns and background calls disable reasoning effort.
2. **Per-chat study mode toggle**: Toggle study mode for any conversation via the session menu (**Study mode**) or `/study off` / `/study on`. Paused chats inject zero prompt tokens; active chats keep the prompt compact (`<= 1,100` chars).
3. **4 built-in packs × 500 words (2,000 total)**: Pick **CET-4/6 Core**, **Grad Exam Core**, **IELTS / TOEFL**, or **Daily & Work** in batches of **30 / 100 / 500** words, or add custom terms for any subject.
4. **Standalone offline FSRS v4.5 loop + refined hooks & local style learning**: Works completely without Anki — configurable daily new-card quota (`10/20/30/50`, 04:00 rollover) with `+10 new` bonus, target retention (`85% / 90% / 95%`), 4-grade ratings (`Again` / `Hard` / `Good` / `Easy`) with colored interval previews, single-step undo, 30-day review log, streak counter, 7-day trend sparkline, and daily completion ring card. All 2,000 built-in hooks anchor spelling/root/sound/contrast; edit hooks inline or pin them as local style samples (few-shot, offline) to steer AI rewrites onto fresh angles. The Deck tab supports search, status filters, 20-item pagination, and delete.
5. **Up to 5,000-word multi-app import & direct TSV export (Data & Sync tab)**: Local FSRS pacing & TSV export sit first, followed by an optional AnkiDroid/multi-app sync section supporting `.colpkg`/`.apkg`/`.anki2`/TSV/CSV plus MoMo, Bubei, Eudic, Shanbay, and Baicizhan TXT/CSV exports. Direct TSV export writes to `/sdcard/Download/dsh-go-study-anki.tsv` (or falls back to clipboard).
6. **Getting updates**: After a new release lands in the market index, pull to refresh the DSH Go plugin market and tap the update badge in Installed.

## Quick start

- Install `dsh-go-study` from the DSH Go plugin market and restart the engine.
- Slash commands: `/study`, `/study on`, `/study off`, `/study add <term> <meaning>`, `/study export`.
- Data lives under `$DSH_HOME/data/dsh-go-study/vault/`. Requires Node `>=24.0.0`.
- License: [MIT](LICENSE)
