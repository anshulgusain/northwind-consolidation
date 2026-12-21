# Reflection

## With 3 months instead of 12 hours
- Config-driven parsers learned from samples (AI proposes, code verifies TB = 0)
- Lineage store (database) instead of in-memory source lists
- Review UI for overrides and AI suggestions with approval trail
- Cash flow statement, multi-period, prior-year comparatives

## Where it breaks at scale (thousands of accounts, dozens of entities)
- Hand-written parsers per ERP
- In-memory processing; source lists grow with every merge
- Manual override approval doesn't scale; needs roles and workflow
- Cross rates via USD only; elimination rules hand-coded per pair

## One thing you may be underestimating
- (Your own view.) E.g. who has authority to approve a correction, and how that
  approval is recorded, matters more than the arithmetic or the AI.