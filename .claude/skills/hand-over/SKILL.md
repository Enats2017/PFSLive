---
name: hand-over
description: Write what goes to other people about the work - a test document, a WhatsApp message, a reply to the client or a customer, an instruction for the developer, a summary of what was done. Use when the user asks for such a text or when finished work must be tested or used by somebody else.
---
# Hand over (PFSLive)

1. **For whom?** Client, customer, tester, developer or the user. One text per reader; never one text for all.
2. **Only what is true and checked now:** pushed branch and commit (look, don't remember), live or not live yet, what was tested and what was NOT.
3. Claude writes, the user sends. Never send, post or publish it yourself.

## Test document
- First do every step yourself, exactly as written, through the real screens (as far as that goes without a phone; the device steps are done by a person). Then the first line:
  "Tested by us end to end on <date>, <branch> <commit>". Not done = not handed over; a step only somebody else can do is marked "not tested by us".
- Per case: goal in one line, start situation (account, event, which setting where), numbered steps, what must be seen, room for OK / not OK.
- Say what makes a time-based step start (which date, where, which script). Languages and devices to try. How to put things back.
- Test accounts by name; never a password or key in a document. It goes in `docs/` of the repo.

## WhatsApp
One fenced ```text block, plain text: only `*bold*`, `-` bullets and blank lines. No tables, quotes, links to files on this computer. Short: result first, then what
the reader must do.
- **Developer:** has only the git repo. Name pushed branch, commit and paths in the repo, never a path on this computer.

## Mail to the client
Plain words, no code or table names: "Hello Sir," / I looked into it and found the cause / short explanation / "What we've fixed:" with one bullet per fix / what it means for
them / "Thank you," and the user's name with a full stop. No subject line, no promise or date the user did not give.
- A question of a customer sent on by the client: TWO texts. One to the client (findings, also internal ones), one the client can send on, in the customer's language and
  without internal numbers.
- Texts the client approved are not changed without asking.

## Before you give it
Read it as the reader: can they do it without asking anything? No personal data of others, no security hole described to people who don't need it, nothing called done
that is not.
