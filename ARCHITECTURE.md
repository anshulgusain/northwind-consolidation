# Northwind consolidation — architecture

## 1. The problem
- Consolidation = many sub-problems with different reliability needs
  (parsing, mapping, journals, FX, acquisition, eliminations, statements)
- Arithmetic must be exact and repeatable; messy inputs are the real difficulty

## 2. Pipeline
parse → map → journals → entity adjustments → aggregate → translate →
eliminate → statements → checks → write
- One line per step: input, output, what can go wrong

## 3. Code vs AI
| Step | Code or AI | Why |
- AI only reads meaning (mapping names, journal descriptions); never produces a number
- Evidence: test that outputs are identical with and without AI reviews

## 4. Agent topology for the full product
- Deterministic orchestrator + narrow AI reviewers:
  format detection, mapping review, journal review, intercompany explainer
- Each reviewer: untrusted <data>, schema-forced JSON, zod validation, suggestions only
- Why not 12 agents / not "send the TB to a model"

## 5. Failure modes and handling
| Failure | Example in this data | What the system does |
- Wrong mapping (UK 2310), unbalanced journal (JE-006), out of period (JE-017),
  unmapped account (JE-016), duplicate (JE-019), intercompany gap (INV-US-2291),
  missing rate (SGD), prompt injection (JE-006 memo), AI failure (temperature 400)

## 6. Validation and self-correction
- The 7 checks; any failure → exit 1, nothing written
- Stale override check (expectedFrom), AI review input hash, rounding issue logged
- Independent recomputation test

## 7. Audit trail
- Every line carries sources (file:line); every step adds its own
- Worked example: goodwill_closing → acquisition_note.md + entities.csv + fx_rates.csv:6, :11
- consolidated_tb.csv and eliminations.csv list source rows

## 8. Human control
- overrides.json: who, why, when; can only make things stricter
- AI suggestions saved in config/ai/, applied only by a human

## 9. Known limitations
- Hand-written parsers, in-memory, no cash flow, blind-review limits, etc.