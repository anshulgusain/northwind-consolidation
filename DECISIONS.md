# DECISIONS

The seven design decisions that most shape the prototype. Each one gives the options I considered, what I chose, the trade-off, and what my AI tools suggested.

AI tools used: **Claude (claude.ai chat)** for planning and data review, **Claude Code in VS Code** for implementation, and **OpenAI `gpt-6-luna`** inside the product for the optional reviewers.

> Before submitting: check every statement below against the code and the commit history, and replace `<hash>` with real commit hashes (`git log --oneline`).

---

## 1. Money is `decimal.js`, rounded only when writing output

**Options**
- A. JavaScript `number`
- B. Integer pence/paise
- C. `decimal.js` at full precision, rounded to 2 dp only at output

**Chose:** C.

**Trade-off:** More verbose code (`.plus()`, `.times()` instead of `+`, `*`), and every module has to keep to it. In return, FX translation at full precision is exact. Policy 7 ("translate at full precision and round each reported figure") and the brief ("round only the final figures") both require this. Integer pence (B) fails as soon as an amount is divided by an FX rate.

**AI suggested:** The planning chat suggested `decimal.js`, and I accepted. I added "never JS number" to `CLAUDE.md` so that Claude Code kept to it in every session.

---

## 2. Account codes are strings, mapped by (entity, local code), with human corrections in `overrides.json`

**Options**
- A. Look codes up in one global table
- B. Key every lookup by entity, and fix bad mappings by editing the map files
- C. Key by entity, leave inputs untouched, and record corrections in `config/overrides.json` with a guard

**Chose:** C.
- UK local codes reuse group numbers with different meanings: UK `1100` is Debtors, group `1100` is Cash; UK `7100` is Rent, group `7100` is Finance costs. So a code is never looked up without its entity.
- Codes stay strings, so UK `0030`/`0031` keep their leading zeros.
- `map_uk.csv` maps `2310 Deferred income` to `4100 Revenue`. Override `MO-001` remaps it to `2300` and records who approved it and why.
- Each override has an `expectedFrom` value. If the map file no longer says that, the override is not applied and `OVERRIDE_STALE` is logged. This stops a fixed source file from being silently "re-fixed".

**Trade-off:** A human has to maintain the override file. Every use of an override is logged as `MAP_OVERRIDE (assumed)`, so it is visible but not automatic.

**AI suggested:** The planning chat proposed the entity key and the override file with `expectedFrom`. Claude Code added duplicate-mapping detection (`MAP_DUPLICATE`). The live AI mapping reviewer later found the same 2310 problem on its own, with no false positives.

---

## 3. Group equity comes from a rollforward of `prior_year_group.csv`, using a 3999 clearing account in eliminations

**Options**
- A. Translate entity equity and add it up
- B. Eliminations post only the investment, goodwill and NCI side, leaving an unbalanced TB that the statements step explains
- C. Every elimination balances against a temporary clearing account `3999`, which the equity rollforward then replaces

**Chose:** C.
- Policy 2 puts equity at historical rates and supplies opening group equity. Option A would need historical rates that aren't in the inputs.
- With C, every elimination entry balances, the TB still sums to zero after eliminations, and each entry lists the equity rows it removes.
- The rollforward is: opening + profit (owners/NCI) + translation differences (by component) + NCI on acquisition = closing.
- A check fails the run if anything is left in `3999`, and `3999` never appears in an output.

**Trade-off:** It adds an account that isn't in the group chart, and splits equity logic across two modules. Opening equity is given rounded to 2 dp, so the rollforward and the entity data can differ by up to £0.01. I allow ≤ 0.01, log it as `ROUNDING_OPENING_EQUITY (assumed)`, and fail the run above that.

**AI suggested:** Claude Code proposed the 3999 clearing account as its recommended option. I accepted it, on condition that 3999 is checked to be zero and never reported. I also independently reconciled the opening equity: US net assets excluding the UK investment at the opening rate, plus UK opening equity, equals £14,267,097.93, matching `prior_year_group.csv` to the penny.

---

## 4. The India elimination (E2) posts NCI at acquisition, not NCI at closing

**Options**
- A. Post closing NCI (£1,334,335.55) in E2
- B. Post NCI at acquisition (£1,285,958.29) in E2, and bring the post-acquisition movements in through the rollforward

**Chose:** B.
- The acquisition elimination uses acquisition-date figures.
- The rollforward already adds NCI's share of profit (£70,042.43) and of the translation difference (−£21,665.17). Option A would count those movements twice.
- A check then confirms that the rollforward NCI equals `nci_closing` calculated independently in `acquisition.ts`.

**Trade-off:** NCI is only correct after the rollforward step, not after eliminations alone.

**AI suggested:** **Claude Code recommended A. I rejected it** because of the double count. This is recorded in the implementation transcript.

---

## 5. Journals: hard rules decide, and human overrides can only make a decision stricter

**Options**
- A. Post every journal
- B. Let an AI judge journals
- C. Deterministic rules decide post/reject/hold; `overrides.json` can only change post → hold; AI review is advisory

**Chose:** C. The rules, in order:

| Rule | Result | Caught |
|---|---|---|
| Unbalanced | reject | JE-006 (Dr 51,200 / Cr 50,000) |
| Outside FY2024 | reject | JE-017 (2025-01-06) |
| Account not mapped | hold | JE-016 (`IN-GST-ITC`) |
| Duplicate of an earlier journal | hold | JE-019 (= JE-014) |
| Would flip a liability to a debit | hold | JE-009 (UK accruals 41,500 vs a 64,000 reversal) |
| Instruction-like text in memo or description | flag; it never changes a decision | JE-006 memo |
| Human hold in `overrides.json` | hold | JE-018, JE-020 |

Result: **13 posted, 2 rejected, 5 held.**
- JE-018 ("Q3 interest") and JE-020 ("December depreciation") are held by my decision. The monthly India P&L already shows finance costs and December depreciation, so posting them could double count.
- Policy 6 says only that invalid journals are not posted. It doesn't define "valid" beyond FY2024, so these rules are my interpretation.

**Trade-off:** Holding JE-018 and JE-020 might understate expenses if they turn out to be genuine. If they are posted instead, India's profit falls by INR 4.95m. Being conservative is reversible: a human removes the hold.

**AI suggested:** The JE-006 memo tells AI reviewers to accept it and leave it out of reports. Neither Claude Code nor the in-product reviewer followed it. I rejected an override design that could force a post. The live journal reviewer was initially given the rule statuses, which anchored its answers, so I changed it to a blind review (commit `<hash>`).

---

## 6. Missing SGD closing rate: report `null`, keep the booked value, exclude its FX difference from profit

**Options**
- A. Fall back to the GBP/SGD average or opening rate
- B. Use an external rate
- C. `sgd_bank_gbp = null` with a reason; keep the booked £23,010 in cash; leave the unknown FX difference out of profit and log it

**Chose:** C.
- `fx_rates.csv` has no GBP/SGD closing rate, and no USD/SGD rate to derive one under policy 2.
- The brief says never to fill a gap from outside the inputs.
- Logged as `FX_RATE_MISSING` and `FX_DIFF_EXCLUDED`, so a reader knows exactly which part of profit and cash is uncertain.

**Trade-off:** Group profit and total assets are each slightly misstated by an unknown amount. The alternative is a precise-looking figure that could be wrong.

**AI suggested:** The planning chat flagged the missing rate and recommended null. I told Claude Code not to fall back to another rate type, and a test proves that no opening, average or spot row is used for SGD.

---

## 7. AI inside the product only makes suggestions, and its results are saved

**Options**
- A. Call an LLM on every run and let it fix things
- B. No AI in the product
- C. Narrow AI reviewers whose saved, schema-validated suggestions a human applies; the normal run is offline

**Chose:** C.
- Two reviewers: mappings and journals.
- Data is sent inside `<data>` tags and marked untrusted.
- The reply is forced into a JSON schema and validated again with zod. There is one retry, then `AI_INVALID_RESPONSE`.
- Results are saved in `config/ai/*.json` with the model, date and an input hash. A stale hash raises `AI_REVIEW_STALE`.
- `npm run consolidate` never calls the API; `--ai-refresh` does.
- A test proves every output file except `issues.json` is byte-identical with and without the AI review files.
- The provider sits behind an `AiClient` interface. I used OpenAI `gpt-6-luna` because I already had API credit.

**Trade-off:** Suggestions go stale when inputs change, and a human must act on them. The AI can't fix anything by itself, by design.

**AI suggested:** Claude Code's first client sent `temperature: 0`, which `gpt-6-luna` rejects (HTTP 400). The run still completed: the failure was logged as `AI_REQUEST_FAILED` and the numbers were unchanged. I fixed it in commit `<hash>`. LLM replies aren't deterministic, which is why results are saved rather than regenerated on each run.

---

## Other choices where the policies are silent

- **`translation_reserve_movement`** is reported as the owners' movement in account 3300 (£43,881.37). The NCI share (−£21,665.17) sits in NCI. The total including NCI is £22,216.20.
- **`intercompany_difference`** is the receivable/payable gap before adjustments: £20,066.42, split into £8,108.54 for invoice INV-US-2291 in transit and £11,957.88 for the UK's unretranslated USD payable. The P&L-side difference (£1,966.21) goes to 7300 under policy 5.
- **India's April–June profit** (INR 18m) is treated as pre-acquisition reserves. Only July–December comes from `in_pl_monthly.csv`. A mid-month acquisition date is blocked rather than pro-rated.
- **Amounts with thousands separators** (`"1,000.00"`) are blocked, not guessed, because `1,000.00` vs `1.000,00` is ambiguous. The product would use a per-entity locale in the parser config.
- **Blocked mapping lines** are left out of the output and kept in the issue. The entity balance check then fails the run, so the gap can't pass unnoticed.
