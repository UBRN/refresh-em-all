# Privacy Policy

Effective date: October 15, 2026

Refresh Em All refreshes open tabs and attempts to preserve supported audio and
video playback state. The extension performs this work locally in Chrome. The
developer does not receive the tab, page, media, refresh, or error information
described below.

Each requested tab reload bypasses local cache for that reload. This does not
delete cached browsing data or modify cookies, Cache Storage, service workers,
or other site data. The one addition is the temporary media entry in the page's
`sessionStorage`, described below.

All-sites host access is optional and requested at runtime. Refreshing works
without it. Preserving media playback state and measuring cached-resource byte
totals require that optional access.

## Information handled by the extension

To perform a refresh, Chrome provides the extension with information about open
tabs. A tab record can include its tab and window identifiers, URL, title,
favicon URL, loading status, discarded status, audible state, and other tab
metadata supplied by the Chrome Tabs API. Refresh Em All uses this information
to identify refreshable tabs, avoid restricted browser pages, refresh tabs, and
show progress in the popup. A refresh started from a normal window covers only
normal tabs, and one started from an incognito window covers only incognito
tabs, so incognito tab information never appears in a normal window's popup.
A run started from an incognito window is not kept: it adds no history summary
and changes no cache statistics in `chrome.storage.local`.
When the popup opens, it reads the active tab of its window to name that tab's
site on "Refresh only this tab", to decide whether that action is available,
and to reload that tab last in a full run. It does not store that information.

When optional site access is granted, the extension checks an accessible page's
video and audio elements before reloading it. It may temporarily handle the
media source URL, current playback position, paused or playing state, muted
state, volume, and playback rate. On YouTube pages it may also handle the
current video identifier. The extension does not read arbitrary page text for
this feature.

The same check asks the page whether a text area or text-like input field holds
typed text, including inside web components with open shadow roots. It does not
look inside iframes, closed shadow roots, or rich text editors. This helps
avoid losing drafts on reload. It compares the field with the value
the page loaded with and asks Chrome whether you edited it. A page's search box
does not count. The check runs inside the page and returns only yes or no; the
text itself is not read out, stored, or sent.

The same pre-reload check also reads three size fields from the page's Resource
Timing entries: `transferSize`, `decodedBodySize`, and `encodedBodySize`. It
adds `encodedBodySize` only when `transferSize` is zero and `decodedBodySize`
is greater than zero. For cache measurement, it does not read timing values or
any other Resource Timing fields, including resource URLs.

## Local storage and retention

Refresh Em All uses the following browser-managed storage:

- `chrome.storage.session` temporarily holds the active refresh-operation
  snapshot under `refreshOperationState`. This holds the ids of the tabs in the
  run and of the tabs that failed, progress, per-tab status, and counts; it holds
  no URLs, titles, or favicons. The snapshot exists so the run can still be
  recorded if Chrome stops the service worker. The extension removes the full
  snapshot when an operation finishes.
  If Chrome shuts down the service worker before a run finishes, the run is not
  continued: the extension records it in history as interrupted (unless it was
  an incognito run, which is never recorded) and replaces
  the full snapshot with an interrupted marker holding only progress and
  counts, with no tab records, URLs, titles, favicons, or per-tab statuses. The
  marker is removed once the popup has reported the interruption, or when the
  browser session ends.
- `chrome.storage.session` also holds `pendingMediaRestores`, a map from tab id
  to an expiry time, for tabs whose captured media state is waiting to be
  restored after their reload. It keeps that restoration working if Chrome stops
  the service worker in between. It contains no URLs, titles, or media state;
  an entry is removed when the tab finishes loading or closes, and is ignored
  once 30 seconds have passed.
- `chrome.storage.session` also holds `retryTabIds`, the ids of the tabs the
  last run could not reload, so the popup can offer to retry them. Tab ids are
  numbers Chrome assigns for the browser session; the list holds no URLs or
  titles and is replaced by every run that is not incognito.
- `chrome.storage.session` is memory-backed, is never synced, is not readable by
  web pages, and Chrome discards it when the browser session ends.
- `chrome.storage.local` holds at most ten refresh-history summaries under
  `refreshHistory`. Each summary contains a timestamp, tab totals, successful,
  failed, and skipped counts, whether the operation was cancelled or
  interrupted, and whether it covered a single tab. History summaries do not
  contain tab ids, URLs, or titles.
- `chrome.storage.local` also holds `cacheStats`, which contains byte totals
  only: the most recent operation, an all-time total, and at most 31 daily
  totals keyed by local date. It contains no URLs, hostnames, per-site, or
  per-tab data. The reset control in the popup clears it.
- After a statistics reset, `chrome.storage.local` holds the previous byte
  totals and an expiry time under `statsUndo`. This lets you reopen the popup
  and undo the reset within six seconds. Hover or keyboard focus can extend
  the offer. The extension removes the copy on Undo or when the popup checks
  the deadline and finds it has passed. If you close the popup before that, the
  copy stays on this device until the next time you open the popup.
- `chrome.storage.local` holds the Boolean `mediaAccessAsked` flag so the popup
  remembers whether the user answered the optional site access question.
  The popup asks on the first use of "Refresh All Tabs" without site access.
  "Refresh only this tab" skips the question. Chrome's permission dialog opens
  only if the user chooses to allow access. The Settings button remains
  available if the user wants to request access later.
- The relevant page's `sessionStorage` temporarily holds media state under the
  `refreshEmAllMediaState` key so it can survive that page's reload. The bundled
  content script removes the entry when it reads it. If it cannot be consumed,
  the entry remains limited to that page's session and origin and expires with
  the page session. Because this storage belongs to the page, scripts running
  on that website can read the website's own stored playback state while the
  entry exists.

Refresh Em All does not read or write Chrome Sync. Versions before 2.0 kept
refresh history in `chrome.storage.sync`; versions 2.0 through 2.5 moved at
most ten sanitized history summaries to local storage and removed the sync
copy on every start. Current versions no longer perform that migration.

## Error handling, analytics, and transmission

Errors are handled locally through the extension popup and browser developer
console. Refresh Em All does not send error reports, telemetry, analytics,
browsing activity, tab information, or media state to the developer or to an
analytics or advertising service. It has no developer-operated data endpoint.

The popup does not display tab favicons, so opening it makes no request to the
sites of your open tabs.

Refresh Em All does not sell user data, share it with data brokers,
advertisers, or analytics services, use it for creditworthiness or lending, or
use it to build profiles. The developer does not receive the locally handled
data. As disclosed above, scripts running on a website can read that website's
own playback state while it exists in the page's `sessionStorage`.

## Remote code

Refresh Em All does not execute remote code. All JavaScript executed by the
extension, including code used to preserve and restore media state, is included
in the installed extension package.

## Deletion

Removing Refresh Em All removes storage controlled by the extension. Media
entries in page `sessionStorage` are temporary, scoped to the relevant page
session and origin, and are normally removed immediately after they are read
following a reload.

## Chrome Web Store Limited Use

The use of information received from Chrome APIs adheres to the Chrome Web
Store User Data Policy, including the Limited Use requirements. Refresh Em All
uses that information only to provide its single purpose: refreshing the user's
open tabs, measuring the byte sizes of files served from browser cache as part
of that refresh, and preserving supported media playback state during that
refresh.

## Contact

For privacy questions, file an issue in the
[Refresh Em All repository](https://github.com/UBRN/refresh-em-all/issues).
