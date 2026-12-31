<p align="center">
  <img src="https://raw.githubusercontent.com/UBRN/refresh-em-all/main/doc/images/overview/hero_image.png" alt="Refresh Em All" width="100%" />
</p>

<h1 align="center">Refresh Em All</h1>

<p align="center">Reload your tabs and fetch fresh files instead of reusing copies Chrome saved earlier</p>

## Overview

Refresh Em All reloads the tabs it can across every browser window. For each
reload, it tells Chrome to fetch fresh files instead of reusing copies Chrome
saved earlier. It does not delete those copies or change cookies, service
workers, or other data a site has stored. If you allow page access, it briefly
adds the playback state of videos and audio to the page's own `sessionStorage`
and removes it when it restores them after the reload. A tab that ends up not
being reloaded can keep that entry until you close it.

With one click, you can:

- Reload your tabs without opening each one
- Keep videos and audio where you left them, on a best-effort basis
- Reload sleeping tabs without bringing them to the front. Unless you switch to
  them, they go back to sleep if you haven't viewed them in the last 24 hours
  or they take more than 30 seconds to load
- Leave tabs where you have typed unsent text alone (a page's search box does not count)
- Retry only the tabs that failed last time
- See which reloads Chrome accepted, which failed, and which were skipped
- Cancel while a reload is running
- Reload only the tab you are looking at
- See how many tabs and windows a reload covers before you start

Errors are shown only to you on this device. The extension does not send error
reports anywhere.

## Features

- Reloads the tabs it can in every window, a few tabs at a time
- Fetches fresh files instead of reusing copies Chrome saved earlier
- Keeps playback position, play/pause state, mute, volume, and playback speed
  on a best-effort basis
- Estimates the size of files that came from copies Chrome saved earlier and
  were downloaded again
- Shows figures for the last reload, today, the last 7 days, the last 30 days,
  and all time
- Works without permission to read the pages you refresh; if you say no, no
  new saved-file data is measured, media settings cannot be read or restored,
  and tabs with typed text are not checked
- Shows up to ten recent reload summaries
- Stops the refresh if Chrome goes offline. Start a new refresh when you're back online
- Uses English or Turkish, following your browser language

## Behavior and limitations

- Chrome's own pages, which no extension can reload, are skipped.
- Tabs that close or that Chrome refuses to reload are skipped or shown as
  failed.
- Sleeping tabs have no live page content, so their media settings cannot be
  read before reload.
- Keeping videos and audio where you left them is best effort. It depends on
  the page, its player, and Chrome's autoplay rules.
- A successful result means Chrome accepted the reload. It does not mean the
  page finished loading.
- Every saved-file figure is an estimate, labeled **about**. The real amount is
  usually higher: some files do not tell the page their size, and Chrome keeps
  only a limited number of the load records it already has for the page.
- Chrome closes the popup when the tab under it reloads. That tab reloads last,
  and the toolbar icon shows the result for a few seconds: a tick, or a mark if
  a tab failed.
- The figures do not show deleted cache, freed disk space, or a measured amount
  saved. They add up files that came from copies Chrome saved earlier and were
  downloaded again.

## Optional permission

If you haven't granted site access, the popup asks whether to keep videos
where you left them the first time you choose **Refresh All Tabs**.
**Refresh only this tab** skips this question. Chrome's permission dialog opens
only if you choose to allow access.

With permission to read pages, the extension tries to preserve video and audio
playback and measures files served from copies Chrome saved earlier. When you
refresh all tabs, it skips pages with unsent text and pages that don't answer
the text check within three seconds or can't complete it. **Refresh only this
tab** still reloads them. The check covers text fields in the page itself and in
open shadow roots. It does not see text typed inside an iframe, a closed shadow
root, or a rich text editor, so a reload can lose that text. Pages that Chrome
does not let extensions read reload without a check.

If you say no, tabs reload without a text check. You can grant the permission
later in **Settings**.

## Installation

### Chrome Web Store

Install [Refresh Em All from the Chrome Web Store](https://chromewebstore.google.com/detail/ehdbiccffaflnaijdplgnmbjadjoenek).

### Developer or pre-release builds

1. Download the versioned extension ZIP from the matching [GitHub Release](https://github.com/UBRN/refresh-em-all/releases).
2. Extract the ZIP to a permanent local directory.
3. Open `chrome://extensions/` and enable Developer Mode.
4. Select **Load unpacked** and choose the extracted directory.

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup.

## Packaging

Run `npm run package` to create a verified, installable archive under `dist/`.
The archive contains only extension runtime files. Run `npm run package:verify`
to verify an existing archive without rebuilding it.

## Privacy

This extension keeps the following information on your device:

- Temporary progress for the current reload and up to ten recent summaries
- Saved-file figures for the latest reload, the running total, and up to 31 days
- Whether it already asked for the optional page-reading permission

For best-effort media restoration, the refreshed page's own playback settings
briefly go into temporary storage that clears with the tab. The page can read
that information until it is cleared. This extension sends no browsing data,
saved-file figures, media settings, usage data, or error reports anywhere.

See the full [Privacy Policy](PRIVACY.md).

## License

[MIT](LICENSE)
