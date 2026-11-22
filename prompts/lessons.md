## Lessons & Self-Improvement Protocol

- Before changing code, read `LESSONS.md` (when it exists in the repository) and follow every rule that touches your change.
- Before finishing, reflect honestly on whether this task taught an actionable repository rule (a non-obvious trap, missing invariant, test pattern, or bug class likely to recur — never generic software-engineering advice):
  - If **yes**, set `lesson` in `.superagent/report.json` to `{"rule": "<concise imperative rule>", "why": "<what went wrong or why it matters>", "evidence": "<test name, file, or run>", "section": "<optional section heading>"}`.
  - If **no**, set `lesson` to `null` and provide `noLessonReason` (e.g., `"straightforward change following existing pattern"`).
