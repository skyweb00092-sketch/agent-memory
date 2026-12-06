# Hybrid Search Recall Evaluation (`C18`)

- Date: 2026-12-06T03:19:50.944Z
- Branch: memory-v2-test
- Questions evaluated: 32
- Hits in top 5: 27/32
- **recall@5**: `0.8438` (threshold: `>= 0.80`)

## Misses (5)
- **q17**: `what format and size cap does session start context injection use` (expected: Setup: SessionStart injection prints <agent-memory-context> capped at 6000 characters within 3 seconds)
- **q18**: `what are the daily rate limits returning 429` (expected: Preference: Daily user limits cap capture at 20000 events, 50 MB, and 2000 searches)
- **q27**: `is the paid LLM extractor turned on by default` (expected: Preference: Paid AI extractor stays OFF with ai_extractor_enabled=false to guarantee zero spend)
- **q28**: `what is the word limit on where you stopped paragraphs` (expected: Convention: Rule-based summaries stay under 120 words and surface parallel open sessions)
- **q29**: `how does the mobile dashboard receive live board updates` (expected: Setup: Next.js routes stream real-time board seq notifications over SSE at /api/projects/:id/stream)
