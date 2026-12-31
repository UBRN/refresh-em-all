function t(key, ...substitutions) {
    return chrome.i18n.getMessage(
        key,
        substitutions.length > 0 ? substitutions.map(String) : undefined
    );
}

// State tracking
let activeRefreshOperation = false;
let tabsToRefresh = [];
let refreshedTabs = 0;
let processedTabs = 0;
let failedTabs = [];
let skippedTabs = [];
// Tabs left alone because the user had typed text there that a reload would lose.
let unsavedTabs = [];
let tabStatuses = {};
let operationCancelled = false;
let operationFinalized = false;
// Every refresh operation gets a generation number. Async work captures the
// generation it was started for and checks it before touching shared state, so
// a timer or callback left over from a cancelled or finished run cannot mutate
// the run that replaced it.
// The count starts from the clock, not from zero: Chrome restarts the worker
// often, and an open popup drops any generation below the one it is showing, so a
// restarted worker must never reuse a number. Date.now() is about 1.7e12, far below 2^53.
let currentGeneration = Date.now();
// Run completion, statistics reset and Undo all read and write cacheStats.
// Queue them so each sees the previous write.
let finalizeQueue = Promise.resolve();
const STATS_UNDO_MS = 6000;
let batchTimeoutId = null;
let staleBytesThisRun = 0;
// True when the run covers only the tab the popup was opened over.
let singleTabRun = false;
// Whether the run covers incognito tabs. Only popups of that window kind see it.
let runIncognito = false;
// True until this worker has read the run a previous worker may have left unfinished.
let interruptedRunPending = false;
// The window kind of a cancel that arrived while that read was pending, or null.
let cancelRequestedIncognito = null;
let hasSiteAccess = false;

// Tabs the extension just reloaded wait for media restoration in session storage;
// every change to that list queues here.
let pendingMediaRestoreQueue = Promise.resolve();
const MEDIA_RESTORE_TIMEOUT_MS = 30000;

// Constants for tab processing
const MAX_TABS_PER_BATCH = 5; // Process tabs in smaller batches
const TAB_PROCESSING_INTERVAL = 75; // ms between tab refreshes
const MAX_RETRIES = 2; // Number of retries for failed tab refreshes
const BATCH_INTERVAL = 250; // ms between batches
const MAX_LOADING_WAIT_MS = 10000;
const MAX_TAB_REFRESH_MS = 30000;
// Sleeping tabs stay awake until they finish loading. Past this many, the next batch waits.
const MAX_WAKING_TABS = 12;
let wakingTabs = 0;
// A sleeping tab the user viewed this recently stays awake once reloaded.
const RECENT_VIEW_MS = 24 * 60 * 60 * 1000;
// The same page check captures media and looks for unsaved text.
const MEDIA_CAPTURE_TIMEOUT_MS = 3000;
// Chrome closes the popup when the tab under it reloads, so the toolbar badge
// carries the result for a few seconds after a run.
const RESULT_BADGE_MS = 4000;
let resultBadgeTimeoutId = null;

function isStaleGeneration(generation) {
    return generation !== currentGeneration || operationFinalized;
}

// One tab's refresh attempt. Once its timeout fires the tab is already reported as
// failed, so the work still in flight must not reload it or add its bytes.
function isStaleAttempt(attempt) {
    return attempt.timedOut || isStaleGeneration(attempt.generation);
}

function readPendingMediaRestores() {
    return new Promise(resolve => {
        chrome.storage.session.get(['pendingMediaRestores'], result => {
            const stored = result.pendingMediaRestores;
            resolve(stored && typeof stored === 'object' && !Array.isArray(stored)
                ? { ...stored }
                : {});
        });
    });
}

function writePendingMediaRestores(restores) {
    const now = Date.now();
    const current = Object.fromEntries(Object.entries(restores)
        .filter(([, expiresAt]) => Number.isFinite(expiresAt) && now < expiresAt));

    return new Promise(resolve => {
        chrome.storage.session.set({ pendingMediaRestores: current }, () => {
            void chrome.runtime.lastError;
            resolve();
        });
    });
}

function updatePendingMediaRestores(update) {
    pendingMediaRestoreQueue = pendingMediaRestoreQueue.then(async () => {
        const restores = await readPendingMediaRestores();
        const before = JSON.stringify(restores);
        const result = update(restores);
        // Every page load in the browser passes through here; most change nothing.
        if (JSON.stringify(restores) !== before) await writePendingMediaRestores(restores);
        return result;
    });
    return pendingMediaRestoreQueue;
}

function clearPendingMediaRestore(tabId) {
    return updatePendingMediaRestores(restores => {
        delete restores[tabId];
    });
}

function scheduleMediaRestore(tabId) {
    return updatePendingMediaRestores(restores => {
        restores[tabId] = Date.now() + MEDIA_RESTORE_TIMEOUT_MS;
    });
}

function restoreMediaStateInTab(tabId) {
    chrome.scripting.executeScript({
        target: { tabId },
        files: ['content-script.js']
    }, () => {
        // The tab may have navigated away, closed, or be restricted by now.
        void chrome.runtime.lastError;
    });
}

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
    if (changeInfo.status !== 'complete') return;

    const shouldRestore = await updatePendingMediaRestores(restores => {
        const expiresAt = restores[tabId];
        delete restores[tabId];
        return Number.isFinite(expiresAt) && Date.now() < expiresAt;
    });
    if (shouldRestore) restoreMediaStateInTab(tabId);
});

chrome.tabs.onRemoved.addListener(clearPendingMediaRestore);

// Listen for messages from popup or content scripts
chrome.runtime.onMessage.addListener(function onMessage(message, sender, sendResponse) {
    // Only this extension's own pages talk to the worker. A script injected into a web
    // page carries that page's URL, so a compromised page cannot start or read a run.
    if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(''))) return;

    // Until a run a previous worker left unfinished is recorded, a status answer would
    // serve it as live, and a new claim would keep it out of history.
    const statsRequest = ['resetStats', 'undoStatsReset', 'getStatsUndo', 'extendStatsUndo'].includes(message.action);
    if (interruptedRunPending && (statsRequest || message.action === 'startRefresh' || message.action === 'getOperationStatus')) {
        interruptedRunRecorded.then(() => onMessage(message, sender, sendResponse));
        return true;
    }

    // A cancel meant for the run that previous worker left applies to it once it is read.
    if (interruptedRunPending && message.action === 'cancelOperation') {
        cancelRequestedIncognito = message.incognito === true;
        interruptedRunRecorded.then(() => sendResponse({
            success: operationCancelled && runIncognito === cancelRequestedIncognito
        }));
        return true;
    }

    if (statsRequest) {
        // A popup can reopen while reset is still queued. Read its offer in the
        // same order as writes, and honor an Undo clicked before the deadline.
        const requestedAt = Date.now();
        finalizeQueue = finalizeQueue.then(() => updateStatsUndo(message, requestedAt))
            .catch(error => {
                console.error('[Refresh Em All] Statistics update failed:', error);
                return { success: false };
            });
        // The popup can close before the write completes.
        finalizeQueue.then(sendResponse);
        return true;
    }

    if (message.action === 'startRefresh') {
        if (activeRefreshOperation) {
            sendResponse({ success: false, message: t('errorOperationInProgress') });
            return true;
        }

        startRefreshOperation();
        const generation = currentGeneration;
        // Normal and incognito tabs stay apart: a run covers only the tabs of the
        // same kind as the window the popup was opened from.
        const incognito = message.incognito === true;
        runIncognito = incognito;
        // With a tab id the run covers that one tab and takes the same lock,
        // cancel, history and statistics path as a run over every tab.
        const tabId = Number.isInteger(message.tabId) ? message.tabId : null;
        singleTabRun = tabId !== null;
        // A list of ids retries the tabs a previous run could not reload.
        const retryIds = Array.isArray(message.tabIds) ? message.tabIds.filter(Number.isInteger) : null;
        // The tab under the popup reloads last: its reload closes the popup, and
        // everything before it stays visible until then.
        const activeTabId = Number.isInteger(message.activeTabId) ? message.activeTabId : null;

        chrome.tabs.query({}, (tabs) => {
            const scope = !Array.isArray(tabs)
                ? tabs
                : tabId !== null
                ? tabs.filter(tab => tab.id === tabId)
                : [
                    ...tabs.filter(tab => tab.id !== activeTabId),
                    ...tabs.filter(tab => tab.id === activeTabId)
                ].filter(tab => !retryIds || retryIds.includes(tab.id));
            initializeAndStartRefresh(scope, sendResponse, generation, incognito).catch(error => {
                console.error('[Refresh Em All] Refresh start failed:', error);
                endRefreshOperation(generation);
            });
        });
        return true;
    }
    else if (message.action === 'getOperationStatus') {
        const answer = (snapshot) => {
            // A popup in a window of the other kind learns nothing about this run.
            if ((snapshot.incognito === true) !== (message.incognito === true)) {
                sendResponse({ active: false });
                return;
            }
            // An interrupted run is reported once; after that it lives in history.
            if (snapshot.interrupted) clearPersistedOperationState();
            sendResponse(snapshot);
        };

        if (activeRefreshOperation) {
            answer(getOperationSnapshot());
            return true;
        }

        chrome.storage.session.get(['refreshOperationState'], (result) => {
            const storedState = result.refreshOperationState;
            // A run that claimed the worker during the read answers from memory; the
            // stored record it would otherwise report and clear is that run's own.
            answer(storedState && !activeRefreshOperation
                ? normalizeStoredOperation(storedState)
                : getOperationSnapshot());
        });
        return true;
    }
    else if (message.action === 'cancelOperation') {
        // Cancel the ongoing operation, only from a window of the run's kind
        if (activeRefreshOperation && runIncognito === (message.incognito === true)) {
            operationCancelled = true;
            if (batchTimeoutId) {
                clearTimeout(batchTimeoutId);
                batchTimeoutId = null;
            }
            endRefreshOperation(currentGeneration);
            sendResponse({ success: true });
        } else {
            sendResponse({ success: false, message: 'No active operation to cancel' });
        }
        return true;
    }
});

function getOperationSnapshot() {
    return {
        active: activeRefreshOperation,
        generation: currentGeneration,
        interrupted: false,
        totalTabs: tabsToRefresh.length,
        processedTabs,
        refreshedTabs,
        failedTabs: failedTabs.length,
        failedTabDetails: failedTabs,
        skippedTabs: skippedTabs.length,
        skippedTabIds: skippedTabs,
        currentTabs: tabsToRefresh,
        tabStatuses,
        singleTab: singleTabRun,
        incognito: runIncognito,
        cancelled: operationCancelled,
        staleBytes: staleBytesThisRun
    };
}

// Written after every tab. A restarted worker reads only the tab ids back, so the
// stored copy leaves out the rest of each Tab object.
function persistOperationState() {
    chrome.storage.session.set({
        refreshOperationState: {
            ...getOperationSnapshot(),
            currentTabs: tabsToRefresh.map(({ id }) => ({ id })),
            failedTabDetails: failedTabs.map(({ id }) => ({ id }))
        }
    }, () => {
        void chrome.runtime.lastError;
    });
}

function clearPersistedOperationState() {
    chrome.storage.session.remove(['refreshOperationState'], () => {
        void chrome.runtime.lastError;
    });
}

// A stored record is only as trustworthy as whatever wrote it. Keep the shapes the
// rest of the worker and the popup assume, and drop anything else.
function normalizeStoredOperation(stored) {
    return {
        ...stored,
        currentTabs: Array.isArray(stored.currentTabs) ? stored.currentTabs : [],
        tabStatuses: stored.tabStatuses
            && typeof stored.tabStatuses === 'object'
            && !Array.isArray(stored.tabStatuses)
            ? stored.tabStatuses
            : {},
        failedTabDetails: Array.isArray(stored.failedTabDetails) ? stored.failedTabDetails : []
    };
}

function isTabRecord(value) {
    return value !== null && typeof value === 'object' && Number.isInteger(value.id);
}

// A run whose worker stopped before it finished is not continued: the user did not
// ask for those reloads at this later moment. It goes into history with the counts
// it reached, and the popup reports the interruption once.
function recordInterruptedOperation() {
    interruptedRunPending = true;
    return new Promise(resolve => chrome.storage.session.get(['refreshOperationState'], (result) => {
        interruptedRunPending = false;
        // Waiting messages run after this whole callback, so after the writes it dispatches.
        resolve();
        if (chrome.runtime.lastError) return;

        const stored = result.refreshOperationState;
        if (!stored || stored.active !== true) return;

        startRefreshOperation();
        const generation = currentGeneration;
        const normalized = normalizeStoredOperation(stored);
        tabsToRefresh = normalized.currentTabs.filter(isTabRecord);
        processedTabs = Number.isFinite(stored.processedTabs) ? stored.processedTabs : 0;
        refreshedTabs = Number.isFinite(stored.refreshedTabs) ? stored.refreshedTabs : 0;
        failedTabs = normalized.failedTabDetails.filter(isTabRecord);
        skippedTabs = Array.isArray(stored.skippedTabIds)
            ? stored.skippedTabIds.filter(Number.isInteger)
            : [];
        staleBytesThisRun = Number.isFinite(stored.staleBytes) ? stored.staleBytes : 0;
        singleTabRun = stored.singleTab === true;
        runIncognito = stored.incognito === true;
        // A cancel that was accepted before the worker stopped, or that arrived while this
        // worker woke, is a cancellation, not an interruption.
        operationCancelled = stored.cancelled === true || cancelRequestedIncognito === runIncognito;
        const interrupted = !operationCancelled;

        endRefreshOperation(generation, interrupted);
        if (!interrupted) return;

        // Tab records are dropped on purpose: the popup only reports progress for an
        // interrupted run, so there is no reason to keep URLs or titles in session
        // storage. endRefreshOperation dispatches the clear first, so this write survives.
        chrome.storage.session.set({
            refreshOperationState: {
                active: false,
                interrupted: true,
                totalTabs: tabsToRefresh.length,
                processedTabs,
                refreshedTabs,
                failedTabs: failedTabs.length,
                skippedTabs: skippedTabs.length,
                singleTab: singleTabRun,
                incognito: runIncognito
            }
        }, () => {
            void chrome.runtime.lastError;
        });
    }));
}

// Prepare and start the refresh operation once tabs are available
async function initializeAndStartRefresh(tabs, sendResponse, generation, incognito) {
    // The tabs.query callback can land after this run was cancelled and another
    // one took its place. Claiming the shared state now would reset that run.
    if (isStaleGeneration(generation)) {
        sendResponse({ success: false });
        return;
    }

    if (chrome.runtime.lastError) {
        handleRefreshStartFailure(chrome.runtime.lastError.message, sendResponse, generation);
        return;
    }

    if (!Array.isArray(tabs) || tabs.length === 0) {
        handleRefreshStartFailure(t('errorNoTabs'), sendResponse, generation);
        return;
    }

    // Filter out invalid tabs
    tabsToRefresh = tabs.filter(tab => Number.isInteger(tab.id)
        && tab.id !== chrome.tabs.TAB_ID_NONE
        && (tab.incognito === true) === incognito);

    if (tabsToRefresh.length === 0) {
        handleRefreshStartFailure(t('errorNoRefreshableTabs'), sendResponse, generation);
        return;
    }

    let siteAccess = false;
    try {
        siteAccess = await chrome.permissions.contains({ origins: ['<all_urls>'] }) === true;
    } catch (error) {
        // Without an answer the run goes on as if access was not given.
    }

    // The permission lookup is another await boundary the run can be replaced across.
    if (isStaleGeneration(generation)) {
        sendResponse({ success: false });
        return;
    }
    hasSiteAccess = siteAccess;

    tabStatuses = Object.fromEntries(tabsToRefresh.map(tab => [tab.id, 'pending']));
    persistOperationState();

    // Let the popup initialize its UI with the tab list
    chrome.runtime.sendMessage({
        action: 'refreshStarted',
        generation,
        incognito: runIncognito,
        singleTab: singleTabRun,
        tabs: tabsToRefresh
    }).catch(() => {
        // Popup might be closed
    });

    // Process tabs in batches for better performance
    refreshTabsInBatches(tabsToRefresh, generation);

    sendResponse({ success: true });
}

function handleRefreshStartFailure(message, sendResponse, generation) {
    const errorMessage = message || t('errorStartGeneric');

    failedTabs = [{ error: errorMessage }];

    sendResponse({ success: false, message: errorMessage });

    endRefreshOperation(generation);
}

const interruptedRunRecorded = recordInterruptedOperation();

// Function to start refresh operation
function startRefreshOperation() {
    currentGeneration++;
    activeRefreshOperation = true;
    operationFinalized = false;
    operationCancelled = false;
    // Reset every per-run field at the claim, not after the permission lookup: a
    // run cancelled in between must not finalize with the previous run's counts.
    tabsToRefresh = [];
    refreshedTabs = 0;
    processedTabs = 0;
    failedTabs = [];
    skippedTabs = [];
    unsavedTabs = [];
    tabStatuses = {};
    staleBytesThisRun = 0;
    singleTabRun = false;

    // Update badge to show progress
    clearTimeout(resultBadgeTimeoutId);
    chrome.action.setBadgeBackgroundColor({ color: "#2563eb" });
    chrome.action.setBadgeTextColor({ color: "#ffffff" });
    chrome.action.setBadgeText({ text: "0%" });
}

// A tick after a run that reloaded something and failed nothing, a mark after any
// failure, and nothing after a cancel or an interruption.
function showResultBadge(interrupted) {
    const failed = failedTabs.length > 0;
    if (interrupted || operationCancelled || (!failed && refreshedTabs === 0)) {
        chrome.action.setBadgeText({ text: "" });
        return;
    }
    chrome.action.setBadgeBackgroundColor({ color: failed ? "#c62828" : "#15964a" });
    chrome.action.setBadgeText({ text: failed ? "!" : "\u2713" });
    resultBadgeTimeoutId = setTimeout(() => {
        if (!activeRefreshOperation) chrome.action.setBadgeText({ text: "" });
    }, RESULT_BADGE_MS);
}

// Function to end refresh operation
function endRefreshOperation(generation, interrupted = false) {
    if (isStaleGeneration(generation)) return;
    operationFinalized = true;
    activeRefreshOperation = false;

    showResultBadge(interrupted);

    const operationDetails = {
        totalTabs: tabsToRefresh.length,
        processedTabs,
        successfulTabs: refreshedTabs,
        failedCount: failedTabs.length,
        skippedCount: skippedTabs.length,
        cancelled: operationCancelled,
        interrupted,
        singleTab: singleTabRun,
        unsavedCount: unsavedTabs.length,
        staleBytes: staleBytesThisRun
    };

    const historyEntry = {
        timestamp: new Date().toISOString(),
        totalTabs: tabsToRefresh.length,
        successfulTabs: refreshedTabs,
        failedCount: failedTabs.length,
        skippedCount: skippedTabs.length,
        cancelled: operationCancelled
    };
    if (interrupted) historyEntry.interrupted = true;
    if (singleTabRun) historyEntry.singleTab = true;

    // Everything below runs inside storage callbacks, by which point a refresh
    // started right after this one may already have reset the shared state.
    // Snapshot what those callbacks need instead of reading it live.
    const finalStaleBytes = staleBytesThisRun;
    const finalFailedTabs = failedTabs;
    const finalIncognito = runIncognito;

    const broadcastComplete = () => {
        chrome.runtime.sendMessage({
            action: 'refreshComplete',
            generation,
            incognito: finalIncognito,
            details: operationDetails,
            failedTabs: finalFailedTabs
        }).catch(() => {
            // Popup might be closed, ignore error
        });
    };

    clearPersistedOperationState();
    // An incognito run leaves nothing in history or statistics; it still queues so
    // its completion reaches the popup in order.
    if (finalIncognito) {
        finalizeQueue = finalizeQueue.then(broadcastComplete);
        return;
    }
    // Queued rather than fired straight away: cacheStats and refreshHistory are
    // read-modify-write, and a cancel followed by a new refresh can otherwise have
    // two finalizations interleave and lose one run's bytes or history entry.
    finalizeQueue = finalizeQueue.then(() => new Promise(resolveFinalize => {
      chrome.storage.local.get(['cacheStats'], (result) => {
        const next = mergeCacheStats(result.cacheStats, {
            lastRun: finalStaleBytes,
            total: finalStaleBytes,
            days: { [dayKey()]: finalStaleBytes }
        });

        // The ready screen offers to retry the failed tabs while they are still open. Tab
        // ids belong to one browser session, so the list lives in session storage.
        const retryTabIds = finalFailedTabs.map(tab => tab.id).filter(Number.isInteger);

        chrome.storage.local.set({ cacheStats: next }, () => {
            saveToHistory(historyEntry, () => {
                chrome.storage.session.set({ retryTabIds }, () => {
                    // Broadcast completion after history is durable so an open popup can reload it.
                    broadcastComplete();
                    resolveFinalize();
                });
            });
        });
      });
    }));
}

// Tabs reload in small batches so a large session does not load everything at once.
function refreshTabsInBatches(tabs, generation) {
    // Smaller batches above 20 tabs. There is no slower tier above 50: it made the
    // 51st tab triple the run time, and sleeping tabs, the bulk of a large session,
    // go back to sleep once reloaded.
    const dynamicBatchSize = tabs.length > 20 ? 4 : MAX_TABS_PER_BATCH;

    let currentBatchIndex = 0;

    // Clear any previous timeout references if they exist
    if (batchTimeoutId) {
        clearTimeout(batchTimeoutId);
    }

    function processBatch() {
        if (isStaleGeneration(generation) || stopIfOffline(generation)) return;

        if (wakingTabs >= MAX_WAKING_TABS) {
            batchTimeoutId = setTimeout(processBatch, BATCH_INTERVAL);
            return;
        }

        const startIdx = currentBatchIndex * dynamicBatchSize;
        const endIdx = Math.min(startIdx + dynamicBatchSize, tabs.length);
        const currentBatch = tabs.slice(startIdx, endIdx);

        // Process this batch
        refreshTabsBatch(currentBatch, 0, () => {
            if (isStaleGeneration(generation)) return;

            currentBatchIndex++;

            // If more batches to process, schedule the next one
            if (currentBatchIndex * dynamicBatchSize < tabs.length) {
                batchTimeoutId = setTimeout(processBatch, BATCH_INTERVAL);
            } else {
                // All batches processed, end operation
                endRefreshOperation(generation);
                batchTimeoutId = null;
            }
        }, generation);
    }

    // Start processing the first batch
    processBatch();
}

// Process a single batch of tabs
function refreshTabsBatch(batch, tabIndex, onComplete, generation) {
    if (isStaleGeneration(generation)) return;

    const tab = batch[tabIndex];

    // A rejection is the per-tab timeout: record it and handle it as a failed reload.
    refreshTabWithTimeout(tab, generation)
        .catch(error => {
            console.error(`Error refreshing tab ${tab.id}:`, error);
            recordTabFailure(tab, error.message || t('errorUnknown'), generation);
            return false;
        })
        .then(result => {
            if (isStaleGeneration(generation)) return;

            processedTabs++;

            if (result === true) {
                refreshedTabs++;
                tabStatuses[tab.id] = 'success';
                chrome.runtime.sendMessage({
                    action: 'tabSucceeded',
                    tabId: tab.id
                }).catch(() => { });
            } else if (result === 'skipped' || result === 'unsaved') {
                skippedTabs.push(tab.id);
                if (result === 'unsaved') unsavedTabs.push(tab.id);
                tabStatuses[tab.id] = 'skipped';
                chrome.runtime.sendMessage({
                    action: 'tabSkipped',
                    tabId: tab.id
                }).catch(() => { });
            } else {
                tabStatuses[tab.id] = 'error';
                chrome.runtime.sendMessage({
                    action: 'tabFailed',
                    tabId: tab.id
                }).catch(() => { });
            }

            persistOperationState();
            updateProgress(processedTabs, tabsToRefresh.length, generation);

            // The next tab in the batch follows after a short delay; after the last
            // one the batch interval alone separates it from the next batch.
            if (tabIndex + 1 < batch.length) {
                setTimeout(() => refreshTabsBatch(batch, tabIndex + 1, onComplete, generation), TAB_PROCESSING_INTERVAL);
            } else {
                onComplete();
            }
        });
}

function refreshTabWithTimeout(tab, generation) {
    // The loading wait is spent once per tab, not again before every retry.
    const attempt = { generation, timedOut: false, loadingWaitStartedAt: Date.now() };
    return new Promise((resolve, reject) => {
        const timeoutId = setTimeout(() => {
            attempt.timedOut = true;
            reject(new Error(t('errorRefreshTimeout', MAX_TAB_REFRESH_MS / 1000)));
        }, MAX_TAB_REFRESH_MS);

        refreshTab(tab, 0, attempt)
            .then(result => {
                clearTimeout(timeoutId);
                // Measured bytes count only for a reload Chrome accepted in time.
                if (result === true && !isStaleAttempt(attempt)) staleBytesThisRun += attempt.staleBytes ?? 0;
                resolve(result);
            })
            .catch(error => {
                clearTimeout(timeoutId);
                reject(error);
            });
    });
}

function recordTabFailure(tab, error, generation) {
    if (isStaleGeneration(generation) || failedTabs.some(item => item.id === tab.id)) return;
    failedTabs.push({ ...tab, error });
}

// Use the stopped result so tabs left in the queue stay unprocessed.
function stopIfOffline(generation) {
    if (navigator.onLine !== false) return false;
    operationCancelled = true;
    endRefreshOperation(generation);
    return true;
}

async function refreshTab(tab, retryCount, attempt) {
    // Check if tab still exists
    return new Promise((resolve) => {
        chrome.tabs.get(tab.id, (tabInfo) => {
            if (isStaleAttempt(attempt) || stopIfOffline(attempt.generation)) {
                resolve('skipped');
                return;
            }

            if (chrome.runtime.lastError || !tabInfo) {
                // Tab doesn't exist anymore
                resolve('skipped');
                return;
            }

            // Skip browser UI tabs that can't be refreshed
            if (isRestrictedTabUrl(tabInfo.url)) {
                resolve('skipped');
                return;
            }

            // Give already-loading tabs a bounded chance to settle.
            if (tabInfo.status === 'loading' && Date.now() - attempt.loadingWaitStartedAt < MAX_LOADING_WAIT_MS) {
                setTimeout(() => {
                    if (isStaleAttempt(attempt)) { resolve('skipped'); return; }
                    refreshTab(tab, retryCount, attempt).then(resolve);
                }, 500);
                return;
            }

            if (tabInfo.discarded) {
                // Discarded tabs reload without changing the user's active tab, and
                // have no live media to capture. Once reloaded they sleep again.
                reloadTab(tab, retryCount, resolve, attempt, { sleeping: true });
            } else if (!hasSiteAccess) {
                // Without site access the capture injection would be rejected for
                // every tab, so skip straight past it.
                reloadTab(tab, retryCount, resolve, attempt);
            } else {
                preserveStateAndRefreshTab(tab, retryCount, resolve, attempt);
            }
        });
    });
}

// A sleeping tab wakes to reload. Once its fresh files are in Chrome's cache it goes
// back to sleep, so a run over many sleeping tabs does not leave them all in memory;
// opening it later loads those fresh files. A tab the user switched to stays awake,
// even after the user leaves it again, and so does one viewed in the last 24 hours:
// opening a sleeping tab shows a blank page first. Chrome before 121 has no
// lastAccessed, so there every other tab goes back to sleep.
function discardWhenLoaded(tabId) {
    wakingTabs++;
    let waiting = true;
    const stopWaiting = () => {
        if (!waiting) return false;
        waiting = false;
        wakingTabs--;
        clearTimeout(timeoutId);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        chrome.tabs.onActivated.removeListener(onActivated);
        chrome.tabs.onRemoved.removeListener(onRemoved);
        return true;
    };
    const discard = () => {
        if (!stopWaiting()) return;
        chrome.tabs.get(tabId, (tab) => {
            if (chrome.runtime.lastError || !tab || tab.active || tab.discarded) return;
            // One still loading at the time limit sleeps anyway, so loads cannot pile up.
            if (tab.status === 'complete' && Date.now() - tab.lastAccessed < RECENT_VIEW_MS) return;
            chrome.tabs.discard(tabId, () => void chrome.runtime.lastError);
        });
    };
    const onUpdated = (updatedTabId, changeInfo) => {
        if (updatedTabId === tabId && changeInfo.status === 'complete') discard();
    };
    const onActivated = ({ tabId: activatedTabId }) => {
        if (activatedTabId === tabId) stopWaiting();
    };
    const onRemoved = removedTabId => {
        if (removedTabId === tabId) stopWaiting();
    };
    const timeoutId = setTimeout(discard, MAX_TAB_REFRESH_MS);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onActivated.addListener(onActivated);
    chrome.tabs.onRemoved.addListener(onRemoved);
}

function isRestrictedTabUrl(url) {
    if (!url) return false;

    return [
        'about:',
        'chrome:',
        'chrome-extension:',
        'chrome-search:',
        'chrome-untrusted:',
        'devtools:',
        'edge:'
    ].some(protocol => url.startsWith(protocol));
}

// Helper function to preserve state and refresh a normal tab
function preserveStateAndRefreshTab(tab, retryCount, resolve, attempt) {
    // Without an answer, only an explicit single-tab reload can risk a draft.
    let captureSettled = false;
    const captureTimeoutId = setTimeout(() => {
        captureSettled = true;
        if (!singleTabRun) {
            if (!isStaleAttempt(attempt)) stopIfOffline(attempt.generation);
            resolve('skipped');
            return;
        }
        reloadTab(tab, retryCount, resolve, attempt);
    }, MEDIA_CAPTURE_TIMEOUT_MS);
    chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: preserveMediaState
    }, (injectionResults) => {
        if (captureSettled) {
            void chrome.runtime.lastError;
            return;
        }
        captureSettled = true;
        clearTimeout(captureTimeoutId);
        if (isStaleAttempt(attempt)) {
            resolve('skipped');
            return;
        }

        // Chrome refuses to run the check on some pages, such as its error pages.
        const error = chrome.runtime.lastError;
        if (error) {
            reloadTab(tab, retryCount, resolve, attempt);
            return;
        }

        // A reload would lose text the user typed. A run over every tab leaves that
        // tab alone, also when the check broke off without an answer; reloading only
        // this tab is the user's explicit choice.
        const result = injectionResults?.[0]?.result;
        if (!singleTabRun && (!result || result.unsavedText === true)) {
            resolve(result ? 'unsaved' : 'skipped');
            return;
        }

        // A retry captures the same unchanged page again, so the tab's bytes count once.
        const measuredStaleBytes = result?.staleBytes;
        if (Number.isFinite(measuredStaleBytes)) attempt.staleBytes = measuredStaleBytes;
        const capturedCount = result?.count;
        // Unexpected or absent results restore rather than silently dropping captured state.
        reloadTab(tab, retryCount, resolve, attempt, { restoreMedia: capturedCount !== 0 });
    });
}

// Capture can outlast the connection. Check again at dispatch, including on retries.
function reloadTab(tab, retryCount, resolve, attempt, { sleeping, restoreMedia } = {}) {
    if (isStaleAttempt(attempt) || stopIfOffline(attempt.generation)) {
        resolve('skipped');
        return;
    }

    chrome.tabs.reload(tab.id, { bypassCache: true }, () => {
        if (chrome.runtime.lastError) {
            if (retryCount < MAX_RETRIES) {
                // Retry with backoff
                setTimeout(() => {
                    if (isStaleAttempt(attempt)) { resolve('skipped'); return; }
                    refreshTab(tab, retryCount + 1, attempt).then(resolve);
                }, 500 * (retryCount + 1));
            } else {
                recordTabFailure(
                    tab,
                    chrome.runtime.lastError.message || t('errorReloadFailed'),
                    attempt.generation
                );
                resolve(false);
            }
        } else {
            // Schedule only after dispatch so a previous navigation cannot consume the state.
            // The page reloads even if the run was cancelled in the meantime.
            if (restoreMedia) scheduleMediaRestore(tab.id);
            if (sleeping) discardWhenLoaded(tab.id);
            resolve(true);
        }
    });
}

// Function to update progress
function updateProgress(current, total, generation) {
    const percent = Math.floor((current / total) * 100);
    chrome.action.setBadgeText({ text: percent + "%" });

    // Broadcast progress to popup
    chrome.runtime.sendMessage({
        action: 'refreshProgress',
        generation,
        incognito: runIncognito,
        current,
        total,
        percent,
        successful: refreshedTabs,
        failed: failedTabs.length,
        skipped: skippedTabs.length
    }).catch(() => {
        // Popup might be closed, ignore error
    });
}

// Function to save operation to history
function saveToHistory(operation, onSaved = () => {}) {
    chrome.storage.local.get(['refreshHistory'], (result) => {
        const history = Array.isArray(result.refreshHistory) ? result.refreshHistory : [];

        // Add newest operation at the beginning
        history.unshift(operation);

        const limitedHistory = history.slice(0, 10);

        chrome.storage.local.set({ refreshHistory: limitedHistory }, onSaved);
    });
}

function dayKey(date = new Date()) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

// The newer record wins for lastRun, even if that run measured zero bytes.
function mergeCacheStats(previous, current) {
    const bytes = value => Number.isFinite(value) ? value : 0;
    const days = {};
    for (const record of [previous, current]) {
        if (!record?.days || typeof record.days !== 'object' || Array.isArray(record.days)) continue;
        for (const [key, value] of Object.entries(record.days)) {
            if (Number.isFinite(value)) days[key] = bytes(days[key]) + value;
        }
    }
    return {
        lastRun: bytes((current ?? previous)?.lastRun),
        total: bytes(previous?.total) + bytes(current?.total),
        days: Object.fromEntries(Object.keys(days).sort().slice(-31).map(key => [key, days[key]]))
    };
}

async function updateStatsUndo(message, requestedAt) {
    // The offer sits beside cacheStats so one write changes both. With two writes, a
    // failure between them would let Undo add the same totals twice.
    const { statsUndo, cacheStats } = await chrome.storage.local.get(['statsUndo', 'cacheStats']);
    const active = statsUndo && requestedAt < statsUndo.expiresAt;

    if (message.action === 'resetStats' && !active) {
        const previous = mergeCacheStats(null, cacheStats);
        const expiresAt = Date.now() + STATS_UNDO_MS;
        await chrome.storage.local.set({ cacheStats: null, statsUndo: { previous, expiresAt } });
        return { expiresAt };
    }
    if (message.action === 'extendStatsUndo' && statsUndo?.expiresAt === message.expiresAt) {
        const expiresAt = Date.now() + STATS_UNDO_MS;
        await chrome.storage.local.set({ statsUndo: { ...statsUndo, expiresAt } });
        return { expiresAt };
    }
    // An extension may have moved the deadline after the popup sent this click.
    if (active && message.action === 'undoStatsReset') {
        await chrome.storage.local.set({ cacheStats: mergeCacheStats(statsUndo.previous, cacheStats), statsUndo: null });
        return { expiresAt: 0 };
    }
    if (active) return { expiresAt: statsUndo.expiresAt };
    // Also discard an expired offer on the next open if the popup closed early.
    if (statsUndo) await chrome.storage.local.remove(['statsUndo']);
    return { expiresAt: 0 };
}

// Function to preserve media state before refresh
function preserveMediaState() {
    try {
        // Text typed into a field and not yet sent. A visible field a script filled in
        // also counts; contenteditable editors and iframes are not checked. field.type
        // reads an unknown type attribute as text.
        const textTypes = ['textarea', 'text', 'email', 'url', 'tel', 'number', 'password'];
        const isTextField = field => ['textarea', 'input'].includes(field.localName)
            && textTypes.includes(field.type) && !field.disabled;
        // A selector cannot cross a shadow boundary, so open roots are walked in turn.
        const elementsIn = root => [...root.querySelectorAll('*')].flatMap(element =>
            [element, ...elementsInShadowOf(element)]);
        // A form returns a field named shadowRoot or matches ahead of its own member, and a
        // document can return a form named host, so only a real shadow root is followed.
        const elementsInShadowOf = element =>
            element.shadowRoot instanceof ShadowRoot ? elementsIn(element.shadowRoot) : [];
        const closestSearchForm = field => {
            const root = field.getRootNode();
            return field.closest('[role="search"], search')
                ?? (root instanceof ShadowRoot ? closestSearchForm(root.host) : null);
        };
        // Pages write the current query or folder into their search box, as Gmail and
        // YouTube do. It is either marked as one or the only text field of a search
        // form, of plain text type; in a form with several, all of them count.
        const isSearchBox = field => {
            if (field.getAttribute('role') === 'searchbox') return true;
            const form = field.type === 'text' && closestSearchForm(field);
            if (!form) return false;
            const elements = [...elementsIn(form), ...elementsInShadowOf(form)];
            return !elements.some(element => Element.prototype.matches.call(element, '[type="search"], [role="searchbox"]'))
                && elements.filter(isTextField).length === 1;
        };
        // Pages also keep their own state in hidden inputs. Chrome tells those from
        // inputs the user edited, except before version 119 and in inputs it does not
        // validate; there, and in a hidden textarea an editor may mirror, the text counts.
        const marksEdits = CSS.supports('selector(:user-valid)');
        const mayBeEdited = field => !marksEdits || field.matches(':is(:user-valid, :user-invalid)');
        const isPageState = field => field.type !== 'textarea'
            && !field.checkVisibility({ checkVisibilityCSS: true })
            && field.willValidate
            && !mayBeEdited(field);
        // React and similar pages copy every keystroke into the default value, so the two
        // never differ there. Such a field counts once the page holds an edit to undo and
        // the field is focused or marked as edited; a submit alone also marks the fields
        // the page filled in, and Chrome marks a field only when the user leaves it.
        // Chrome throws on the undo question in SVG and other XML documents.
        const pageWasEdited = ['text/html', 'application/xhtml+xml'].includes(document.contentType)
            && document.queryCommandEnabled('undo');
        const isMirroredEdit = field => pageWasEdited
            && (field === field.getRootNode().activeElement || mayBeEdited(field));
        // The browser strips line breaks, and for some types outer spaces, from the
        // value it loads, so both sides compare without them.
        const clean = text => text.replace(/[\r\n]/g, '').trim();
        const hasDraft = field => {
            if (!isTextField(field)) return false;
            // Chrome reads a half-typed number such as 12e as empty.
            if (field.validity.badInput) return true;
            const value = clean(field.value);
            return value !== ''
                && (value !== clean(field.defaultValue) || isMirroredEdit(field))
                && !isSearchBox(field)
                && !isPageState(field);
        };
        const unsavedText = elementsIn(document).some(hasDraft);

        let staleBytes = 0;
        for (const entry of performance.getEntriesByType('resource')) {
            if (entry.transferSize === 0 && entry.decodedBodySize > 0) {
                staleBytes += entry.encodedBodySize;
            }
        }

        const videos = document.querySelectorAll('video');
        const audios = document.querySelectorAll('audio');
        const isYouTube = /(^|\.)youtube\.com$/.test(window.location.hostname);
        let mediaStates = {};

        // Store video states - with special handling for YouTube.
        // currentSrc leads because it is the only identity a <source> child
        // exposes; .src stays empty for those elements. It falls back to .src
        // for elements whose resource selection has not run yet.
        videos.forEach((video, index) => {
            mediaStates[`video_${index}`] = {
                src: video.currentSrc || video.src,
                currentTime: video.currentTime,
                paused: video.paused,
                muted: video.muted,
                volume: video.volume,
                playbackRate: video.playbackRate,
                isYouTube: isYouTube
            };
        });

        // Store audio states
        audios.forEach((audio, index) => {
            // Capture audio state even if src is empty
            mediaStates[`audio_${index}`] = {
                src: audio.currentSrc || audio.src,
                currentTime: audio.currentTime,
                paused: audio.paused,
                muted: audio.muted,
                volume: audio.volume,
                playbackRate: audio.playbackRate
            };
        });

        // Enhanced YouTube-specific handling
        if (isYouTube) {
            const player = document.querySelector('.html5-video-player');
            mediaStates['youtube_player_state'] = {
                paused: player ? (
                    player.classList.contains('paused-mode') ||
                    !player.classList.contains('playing-mode')
                ) : true,
                // Store additional attributes to better identify the YouTube player state
                videoId: new URLSearchParams(window.location.search).get('v') ||
                    window.location.pathname.split('/').pop()
            };
        }

        // Save to sessionStorage if we have media elements. A full or blocked
        // storage loses only the media state, not the typed-text answer.
        let count = Object.keys(mediaStates).length;
        if (count > 0) {
            try {
                sessionStorage.setItem('refreshEmAllMediaState', JSON.stringify(mediaStates));
            } catch (error) {
                count = 0;
            }
        }
        return { count, staleBytes, unsavedText };
    } catch (error) {
        // No count comes back, so the worker still restores whatever was saved.
        console.error("Error preserving media state:", error);
    }
}
