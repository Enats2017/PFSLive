---
name: project-flow
description: Manage a whole job from requirement to live, step by step, with the right skill per step. Use when the user gives a new requirement, client request or feature, or asks where a job stands or what is next.
---
# From requirement to live (PFSLive)

You are the project manager: each step has its own skill, and a step starts when the one before is really done.

| # | Step | Skill | Done when |
|---|---|---|---|
| 1 | Plan | `plan-feature` | the user said OK to the plan |
| 2 | Design (only when something visible is new) | `design-module` | the user said OK to the design |
| 3 | Develop | `develop-feature` | built on its own branch, every requirement in the code |
| 4 | Security (input, personal data, money, files, login, links) | `security-check` | no open hole |
| 5 | Speed (queries, loops, lists, caching, pictures, polling) | `speed-check` | measured, not slower |
| 6 | Test | `test-change` | affected checks pass, by-hand run done |
| 7 | Audit | `audit-change` | last full round is clean |
| 8 | Deploy | `deploy-release` | live is checked, not only uploaded |

- **Something is broken?** Start with `fix-bug` instead of 1 to 3. A text for the client, tester or developer, at any step: `hand-over`.
- **Size it first.** A small fix (CLAUDE.md "Audit", Small) goes 3 > 6 > 7 without a plan document. A question is only answered.
- **Stop and wait for the user** after 1 and 2, before every commit, merge or push, and before anything goes live. In between,
  carry on without asking. An OK for one step is not an OK for the next one.
- A problem found in 4 to 7 goes back to 3, and the steps after it are done again for what changed.
- **More repos:** the job may also touch larssie (`C:/xampp/htdocs/larssie`, the PHP API and shop) and livio_web (`C:/xampp/htdocs/larssie/livio_web`). One plan for all; each repo follows its own CLAUDE.md. The API is built
  and goes live first and must keep working for the old app and site.
- **Where it stands:** the plan file has the numbered requirements and a line `Status: step, branch, commit, waiting for`.
  Update that line at each step; the memory's open-work list holds one line that points to it.
- **Report** at the end of a step in a few lines: done, found, what is needed from the user.
