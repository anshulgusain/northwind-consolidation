# Validation

## 1. Checks in code (run before any output is written)
| # | Check | What it catches |
(the 7 checks)

## 2. Independent recomputation
- tests/independent.test.ts: formulas straight from the CSVs, no src/ imports
- Opening equity reconciliation: US net assets excl. 1600 at 1.2730 + UK opening
  = 14,267,097.93, matching prior_year_group.csv to the penny

## 3. Tests that prove the checks work
- Dropped UK line 19 → balance + aggregation tests fail
- Broke an override target → run stops, no output written
- Outputs identical with and without AI reviews
- Two runs → diff -r prints nothing

## 4. Things AI got wrong (with fix commits)
| # | What went wrong | How I caught it | Fix commit |
- Claude: temperature 0 rejected by gpt-6-luna (caught by a live run; failure was handled)
- Claude: control figure key goodwill_gbp instead of goodwill_closing (checked against the brief)
- Claude: recommended posting NCI closing in E2 (would double count; rejected)
- Process: commit fba34d4 depended on uncommitted mapping files (caught when reviewing git status)
- Planning chat: wrong expected values (map_uk line 13 vs 12, India cash, total equity .22)
  caught by independent recomputation
- Journal reviewer: shown rule statuses (anchoring) → blind review

## 5. Live AI evaluation
- Mapping reviewer: found 2310, 0 false positives
- Journal reviewer: caught the JE-006 injection, JE-018, JE-019; missed JE-009, JE-016, JE-020

## 6. Known gaps
- What isn't tested, and why