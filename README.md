# Northwind Group consolidation

Consolidates three entities (USD, GBP, INR) into GBP group statements, with every
figure traceable to source rows.

## Run
```bash
npm install
npm run consolidate     # writes output/
npm test
```

## Optional AI review
Copy `.env.example` to `.env`, add a key, run `npm run consolidate -- --ai-refresh`.
Normal runs never call the API.

## Outputs
(list the files in output/)

## Layout
(src/, config/, data/, tests/, transcripts/)

## Documents
ARCHITECTURE.md · DECISIONS.md · VALIDATION.md · REFLECTION.md · transcripts/