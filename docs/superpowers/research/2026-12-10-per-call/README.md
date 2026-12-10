# Research behind the per-call telemetry design (2026-12-10)

Read-only research done on Henry's MacBook Pro (Claude Code 2.1.170–2.1.341, Codex CLI 0.173–0.174, Grok Build 1.0.106, Antigravity CLI 1.5.28). All conversation text was redacted at the source; these files hold field names, paths and counts only. Each first-pass report was checked by a different provider.

| Topic | Report | Checked by |
|---|---|---|
| Claude Code transcript fields | claude-transcript-fields.md (Claude) | check-claude-transcript-fields.md (Codex) |
| Codex rollout fields | codex-rollout-fields.md (Codex) | check-quota-attribution.md §1 (Claude) |
| Quota attribution | quota-attribution-codex-draft.md (Codex) | check-quota-attribution.md (Claude) |
| Parent linking of child processes | parent-linking.md (Claude) | — (measured directly) |
| Grok and Antigravity fields | grok-antigravity-fields.md (Grok) | check-grok-antigravity-fields.md (Antigravity) |
| View design (input to part 2) | visual-design-antigravity-draft.md (Antigravity) | check-visual-design.md (Grok) |

Raw sample lines were not copied (they contain private text). Builders write fixtures from fresh, redacted excerpts on their own machine.
