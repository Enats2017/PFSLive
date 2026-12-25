---
name: deploy-release
description: Prepare a release, guide the user through putting it live and check live afterwards. Use when the user asks to deploy, release, upload or publish. The user does the going live.
---
# Deploy (PFSLive)

Only when the user asks. Claude prepares and checks; it never uploads, publishes, merges or pushes on its own.

Before
1. Skills `test-change` and `audit-change` are done on the exact commit, and a person did the device steps. API changes are live already.
2. **Update or store build?** Only JavaScript, texts and pictures = `eas update`, once per app version still in use (an update reaches
   only phones on that `version`). Native library, permission, plugin or `app.config.js` = new version and store build.
3. Write the exact commands, the versions, the texts for the stores in EN, FR and NL, and how to go back (republish the update before).
4. iOS can be sent in automatically; for Android the user uploads the file to Play by hand.

The user runs every `eas build`, `eas submit` and `eas update`.

After
1. The user opens the app twice on a phone (an update shows at the second start) and does the short check list.
2. Watch crashes and reviews for a day; a store version goes out in stages when it is risky.
3. Something is wrong: republish the previous update, then find the cause.
4. After a new store version: update the version test (`test:growth`) and the memory about releases.

Then set the plan's `Status:` to live with date and commit, and remove the item from the memory's open-work list.
