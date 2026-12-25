---
name: plan-feature
description: Turn a requirement or client message into a checked plan with numbered requirements, approach, risks and estimate. Use before building anything bigger than a small fix, and for every client estimate.
---
# Plan a feature (PFSLive)

1. **Goal, not method:** write what must be possible afterwards, for whom. The way the client names is only one option.
2. **Numbered requirements** (R1, R2 ...), each one testable, plus what is NOT included. Every later step refers to these numbers.
3. **Look at the real code** before promising anything: what exists already, every place the logic lives, who else uses it.
   Which API endpoint gives the data (`src/constants/config.ts`)? What is missing is work in larssie: put it in the plan. Say whether
   it needs a store build (native library, permission, `app.config.js`) or can go as an update (JavaScript only).
4. **Approaches:** at least three, then the cheapest one that meets every requirement (`docs/estimating.md` in larssie).
5. **Risks:** what can break for existing users, old data, money, privacy, speed; how it can be switched off or undone.
6. **Steps:** small parts in build order, each with the files it touches and how it will be proved (test or by-hand steps).
7. **Questions:** only those whose answer changes the plan, all at once, each with your recommendation.
8. **Estimate** when asked for: `docs/estimating.md` in larssie, including its reply format. Facts not verified are marked as such.
9. Save it as `docs/plans/<topic>.md` in larssie (all plans live there; own branch or worktree) with `Status:` on top. Show the user a short version and wait for the OK. No code before it.
