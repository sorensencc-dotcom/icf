---
trigger: always_on
---
# ICF Workspace Guardrails
- **Run targeted tests with `node --test` directly**: In `C:\dev\icf`, `npm test -- <file>` runs the full `reporting` workspace and all `test/*.test.mjs` files because `package.json` chains `&&`. Use `node --test <file1> <file2>` for scoped verification.
- **Clean up temporary PR worktrees immediately**: After pushing branches and opening PRs from temporary `git worktree` checkouts, run `git worktree remove --force <path>` and `git worktree prune` so no stale worktrees or branch locks remain.
