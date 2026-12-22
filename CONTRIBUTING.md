# Contributing

Thanks for helping. A few things keep the project easy to work on.

- **No dependencies.** The hook is Python from macOS with no packages, the board is plain HTML, CSS and JavaScript with no framework and no build step, and the app is built with `swiftc` alone. Please keep it that way.
- **Tests come with the change.** Add a check next to the code you touch: `tests/test_hook.py` for the hook, `tests/test_page.js` for the board, `tests/test_app.py` for the Mac app, `ios/test.sh` for the iPhone. Run the ones you touched before you open a pull request; CI runs them all.
- **Both languages.** Every string the board shows lives in `ui/i18n.js` in English and Ukrainian, and `tests/test_i18n.js` checks that neither is missing. If you cannot write the Ukrainian, put the English in both and say so in the pull request.
- **Nothing leaves the Mac.** No analytics, no calls to outside servers.
- **One change per pull request,** with a sentence on why.

Run the board without Claude Code: open `ui/index.html` in a browser for the demo, or start the app with `app/build.sh --demo`.
