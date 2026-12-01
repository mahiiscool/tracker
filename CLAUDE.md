# Notes for anyone changing this app

Every change that gets pushed must do both of these:

1. Bump `VERSION` in `sw.js` by one (v28 becomes v29). This is what makes phones show "Update available".
2. Add an entry at the TOP of `entries` in `changelog.json` with that same version:
   `{ "version": "v29", "date": "YYYY-MM-DD", "title": "Short title", "items": [ { "type": "new", "text": "..." } ] }`
   `type` is `new`, `fix` or `change`. Write it for the person using the app: what they will notice, in plain words.
   Fixes say what went wrong before and what happens now. No dashes in the text.

The What's new screen (Settings, What's new) reads this file fresh from the network, and the Goal and Today tabs show
a card for any version newer than the last one the person read.

Style for all text in the app: plain words, short sentences, no dashes.

## Tests

Before every push, run `python3 tests/run_tests.py` and make sure it ends with "All checks passed".
GitHub runs the same tests on every push (Actions tab, "App tests"). A red X there means the push broke something.
When you add a feature or fix a bug, add a check for it in `tests/run_tests.py`.

Each card on a screen is drawn inside `safe('Name', ...)` from `js/errlog.js`, so one broken card is left out
instead of taking the whole screen down, and the problem lands in Settings, Problem log. Do the same for new cards.
