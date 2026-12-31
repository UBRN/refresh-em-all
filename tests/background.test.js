const instrumentedSource = require('./instrumented-source');

const backgroundJs = instrumentedSource('background.js');

function executeBackgroundJs() {
  chrome.runtime.onMessage.callbackQueue = [];
  chrome.runtime.onMessage.addListener.mockImplementation(callback => {
    chrome.runtime.onMessage.callbackQueue.push(callback);
  });
  chrome.tabs.onUpdated.callbackQueue = [];
  chrome.tabs.onUpdated.addListener.mockImplementation(callback => {
    chrome.tabs.onUpdated.callbackQueue.push(callback);
  });
  chrome.tabs.onRemoved.callbackQueue = [];
  chrome.tabs.onRemoved.addListener.mockImplementation(callback => {
    chrome.tabs.onRemoved.callbackQueue.push(callback);
  });
  chrome.tabs.onActivated.callbackQueue = [];
  chrome.tabs.onActivated.addListener.mockImplementation(callback => {
    chrome.tabs.onActivated.callbackQueue.push(callback);
  });

  new Function('chrome', backgroundJs)(chrome);
  return {
    onMessage: chrome.runtime.onMessage.callbackQueue[0],
    onUpdated: chrome.tabs.onUpdated.callbackQueue[0],
    onRemoved: chrome.tabs.onRemoved.callbackQueue[0]
  };
}

// The popup, opened from the toolbar or in a tab, as Chrome describes the sender.
const popupPage = { id: 'test-extension-id', url: 'chrome-extension://test-extension-id/popup.html' };

// Starts a one-tab run and returns the capture function the worker injects into the page.
async function injectedCapture() {
  chrome.tabs.query.mockImplementation((query, callback) => callback([
    { id: 24, title: 'Page', url: 'https://example.com/page', discarded: false }
  ]));
  let capture;
  chrome.scripting.executeScript.mockImplementation((details, callback) => {
    capture = details.func;
    callback([{ result: { count: 0 } }]);
  });
  executeBackgroundJs().onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
  await jest.advanceTimersByTimeAsync(0);
  return capture;
}

function setRuntimeLastError(value) {
  Object.defineProperty(chrome.runtime, 'lastError', {
    configurable: true,
    value
  });
}

// The messages the worker sent with one action, and the history lists it saved.
const sent = action => chrome.runtime.sendMessage.mock.calls.map(([message]) => message).filter(message => message.action === action);
const savedHistories = () => chrome.storage.local.set.mock.calls.map(([value]) => value.refreshHistory).filter(Boolean);

function expectEveryReloadToBypassLocalCache(tabId, expectedCalls = 1) {
  expect(chrome.tabs.reload).toHaveBeenCalledTimes(expectedCalls);
  chrome.tabs.reload.mock.calls.forEach(([actualTabId, options, callback]) => {
    expect(actualTabId).toBe(tabId);
    expect(options).toEqual({ bypassCache: true });
    expect(callback).toEqual(expect.any(Function));
  });
}

describe('Background refresh worker', () => {
  let sessionStore;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    // The injected capture reads Resource Timing, which a page always has and the
    // fake performance object does not.
    Object.defineProperty(performance, 'getEntriesByType', { configurable: true, value: () => [] });
    setRuntimeLastError(undefined);

    chrome.runtime.sendMessage.mockImplementation(() => Promise.resolve({}));
    chrome.storage.local.get.mockImplementation((keys, callback) => callback({ refreshHistory: [] }));
    chrome.storage.local.set.mockImplementation((data, callback) => callback?.());
    chrome.storage.local.remove.mockImplementation(() => {});
    sessionStore = {};
    chrome.storage.session.get.mockImplementation((keys, callback) => {
      callback(Object.fromEntries(keys
        .filter(key => Object.hasOwn(sessionStore, key))
        .map(key => [key, sessionStore[key]])));
    });
    chrome.storage.session.set.mockImplementation((data, callback) => {
      Object.assign(sessionStore, data);
      callback?.();
    });
    chrome.storage.session.remove.mockImplementation((keys, callback) => {
      keys.forEach(key => delete sessionStore[key]);
      callback?.();
    });
    chrome.scripting = {
      executeScript: jest.fn((details, callback) => callback?.([{ result: { count: 0, staleBytes: 0, unsavedText: false } }]))
    };
    chrome.permissions = {
      contains: jest.fn().mockResolvedValue(true)
    };
    chrome.tabs.get.mockImplementation((tabId, callback) => callback({ id: tabId, status: 'complete', discarded: false }));
    chrome.tabs.reload.mockImplementation((tabId, options, callback) => callback());
  });

  afterEach(() => {
    jest.useRealTimers();
    setRuntimeLastError(undefined);
  });

  test('registers the message listener', () => {
    const { onMessage } = executeBackgroundJs();

    expect(onMessage).toEqual(expect.any(Function));
  });

  test('restores scheduled media after the worker is reloaded', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 122, title: 'Media', url: 'https://example.com/media', discarded: false }
    ]));
    chrome.scripting.executeScript.mockImplementation((details, callback) => callback?.(
      details.func ? [{ result: { success: true, count: 1, staleBytes: 0 } }] : []
    ));
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(0);
    const { onUpdated } = executeBackgroundJs();
    chrome.scripting.executeScript.mockClear();
    await onUpdated(122, { status: 'complete' });

    expect(chrome.scripting.executeScript).toHaveBeenCalledWith({
      target: { tabId: 122 },
      files: ['content-script.js']
    }, expect.any(Function));
  });

  test('does not restore media after the pending entry expires', async () => {
    jest.setSystemTime(new Date('2026-08-29T12:00:00.000Z'));
    sessionStore.pendingMediaRestores = { 123: Date.now() - 1 };
    const { onUpdated } = executeBackgroundJs();

    await onUpdated(123, { status: 'complete' });

    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
  });

  test('captures the resolved source of media that uses <source> children', async () => {
    // The injected capture stored element.src, which is empty whenever the
    // resource comes from a <source> child. That wrote a placeholder instead of
    // an identity, so the restore side had nothing to compare against.
    const injectedFunction = await injectedCapture();

    document.body.innerHTML = [
      '<video><source src="https://example.com/clip.mp4"></video>',
      '<audio><source src="https://example.com/track.mp3"></audio>'
    ].join('');
    const video = document.querySelector('video');
    const audio = document.querySelector('audio');
    Object.defineProperty(video, 'currentSrc', {
      value: 'https://example.com/clip.mp4', configurable: true
    });
    Object.defineProperty(audio, 'currentSrc', {
      value: 'https://example.com/track.mp3', configurable: true
    });

    sessionStorage.setItem.mockClear();

    let saved;
    try {
      const result = injectedFunction();
      expect(result.count).toBe(2);
      saved = JSON.parse(sessionStorage.setItem.mock.calls[0][1]);
    } finally {
      // Later tests in this file assert on an empty page, so the injected
      // capture must not find leftover media elements.
      document.body.innerHTML = '';
    }

    expect(saved.video_0.src).toBe('https://example.com/clip.mp4');
    expect(saved.audio_0.src).toBe('https://example.com/track.mp3');
  });

  test('measures only stale cached resource encoded byte sizes', async () => {
    const injectedFunction = await injectedCapture();

    const originalDescriptor = Object.getOwnPropertyDescriptor(performance, 'getEntriesByType');
    Object.defineProperty(performance, 'getEntriesByType', {
      configurable: true,
      value: jest.fn(() => [
        { transferSize: 0, decodedBodySize: 4000, encodedBodySize: 1200 },
        { transferSize: 500, decodedBodySize: 2000, encodedBodySize: 400 },
        { transferSize: 0, decodedBodySize: 0, encodedBodySize: 0 }
      ])
    });

    let result;
    try {
      result = injectedFunction();
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(performance, 'getEntriesByType', originalDescriptor);
      } else {
        delete performance.getEntriesByType;
      }
    }

    expect(result).toEqual({ count: 0, staleBytes: 1200, unsavedText: false });
  });

  test.each([
    ['<textarea></textarea>', 'typed', true],
    ['<input>', 'typed', true],
    ['<input type="search">', 'typed', false],
    ['<form role="search"><input></form>', 'in:sent', false],
    ['<search><input></search>', 'in:sent', false],
    ['<input role="searchbox">', 'query', false],
    ['<input name="hist_state" style="display: none">', 'inbox', false],
    ['<textarea style="display: none"></textarea>', 'mirrored draft', true],
    ['<input style="display: none" readonly>', 'typed', true],
    ['<input value="kept">', 'kept', false],
    ['<input type="checkbox">', 'on', false],
    ['<input type="hidden">', 'token', false],
    ['<textarea disabled></textarea>', 'typed', false],
    ['<textarea></textarea>', '   ', false],
    ['<input type="datetime">', 'typed', true],
    ['<input type="email" value=" padded">', 'padded', false],
    ['<input value="line1&#10;line2">', 'line1line2', false]
  ])('the capture reports unsaved text in %s holding "%s": %s', async (markup, value, expected) => {
    const injectedFunction = await injectedCapture();

    document.body.innerHTML = markup;
    document.querySelector('input, textarea').value = value;
    try {
      expect(injectedFunction().unsavedText).toBe(expected);
    } finally {
      document.body.innerHTML = '';
    }
  });

  test.each([
    ['another field', '<input name="q"><input name="edited" type="email">', true],
    ['the first of two fields', '<input name="edited"><input name="alert">', true],
    ['a lone email field', '<input name="edited" type="email">', true],
    ['a field before a marked search box', '<input name="edited"><input type="search">', true],
    ['a field after a hidden search box', '<input name="q" style="display: none"><input name="edited">', true],
    ['the only text field, after a checkbox', '<input type="checkbox"><input name="edited">', false]
  ])('in a search form, typed text in %s counts: %s', async (_, fields, expected) => {
    const injectedFunction = await injectedCapture();

    document.body.innerHTML = `<form role="search">${fields}</form>`;
    document.querySelector('[name="edited"]').value = 'value';
    try {
      expect(injectedFunction().unsavedText).toBe(expected);
    } finally {
      document.body.innerHTML = '';
    }
  });

  test('detects drafts in nested open shadow roots', async () => {
    const capture = await injectedCapture();
    const host = document.body.appendChild(document.createElement('div'));
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<search><input></search><div></div>';
    root.querySelector('input').value = 'query';
    const nested = root.querySelector('div').attachShadow({ mode: 'open' });
    nested.innerHTML = '<textarea></textarea>';
    const field = nested.querySelector('textarea');
    try {
      expect(capture().unsavedText).toBe(false);
      field.value = 'draft';
      expect(capture().unsavedText).toBe(true);
      field.defaultValue = field.value;
      document.queryCommandEnabled.mockImplementation(() => true);
      expect(capture().unsavedText).toBe(false);
      field.focus();
      expect(capture().unsavedText).toBe(true);
    } finally {
      document.queryCommandEnabled.mockImplementation(() => false);
      host.remove();
    }
  });

  test.each([
    ['the only field, in open shadow roots inside a search form', false, '<form role="search"><div></div></form>', '<input>'],
    ['one of two fields in a shadow root inside a search form', true, '<form role="search"><div></div></form>', '<input><input>'],
    ['a field beside a marked search box in the same shadow root', true, '<form role="search"><div></div></form>', '<input><input type="search">'],
    ['a field in a shadow root outside any search form', true, '<div></div>', '<input>']
  ])('typed text in %s counts: %s', async (_case, expected, markup, fields) => {
    const capture = await injectedCapture();
    document.body.innerHTML = markup;
    const outer = document.querySelector('div').attachShadow({ mode: 'open' });
    outer.innerHTML = '<div></div>';
    const inner = outer.querySelector('div').attachShadow({ mode: 'open' });
    inner.innerHTML = fields;
    inner.querySelector('input').value = 'query';
    try {
      expect(capture().unsavedText).toBe(expected);
    } finally {
      document.body.innerHTML = '';
    }
  });

  test('a draft beside a search form named host counts', async () => {
    const capture = await injectedCapture();
    document.body.innerHTML = '<form name="host" role="search"><input></form><input id="draft">';
    document.querySelector('#draft').value = 'typed';
    // Browsers expose a named form on the page's document; jsdom does not.
    document.host = document.querySelector('form');
    try {
      expect(capture().unsavedText).toBe(true);
    } finally {
      delete document.host;
      document.body.innerHTML = '';
    }
  });

  test('the capture answers when fields are named after the element members it reads', async () => {
    const capture = await injectedCapture();
    document.body.innerHTML = '<div role="search"><form><input id="q"><button name="matches"></button><button name="shadowRoot"></button></form></div>';
    document.querySelector('#q').value = 'query';
    // Chrome returns a form's fields by name ahead of its own members; jsdom does not.
    for (const button of document.querySelectorAll('button')) {
      Object.defineProperty(document.querySelector('form'), button.name, { value: button });
    }
    try {
      expect(capture()?.unsavedText).toBe(false);
    } finally {
      document.body.innerHTML = '';
    }
  });

  test.each([
    ['its only field', false, '', '<input>'],
    ['a field beside one outside the root', true, '<input>', '<input>'],
    ['a field beside a marked search box', true, '<input>', '<input><input type="search">']
  ])('in the shadow root of a host that is itself the search form, typed text in %s counts: %s', async (_case, expected, light, shadow) => {
    const capture = await injectedCapture();
    document.body.innerHTML = `<div role="search">${light}</div>`;
    const root = document.querySelector('div').attachShadow({ mode: 'open' });
    root.innerHTML = shadow;
    root.querySelector('input').value = 'typed';
    try {
      expect(capture().unsavedText).toBe(expected);
    } finally {
      document.body.innerHTML = '';
    }
  });

  test('a half-typed number, which Chrome reads as empty, counts', async () => {
    const capture = await injectedCapture();
    document.body.innerHTML = '<input type="number">';
    try {
      expect(capture().unsavedText).toBe(false);
      Object.defineProperty(document.querySelector('input'), 'validity', { value: { badInput: true } });
      expect(capture().unsavedText).toBe(true);
    } finally {
      document.body.innerHTML = '';
    }
  });

  test('the capture still answers when an XML document has its own input element', async () => {
    const capture = await injectedCapture();
    const input = document.body.appendChild(document.createElementNS('urn:example', 'input'));
    try {
      expect(capture()?.unsavedText).toBe(false);
    } finally {
      input.remove();
    }
  });

  // React keeps the default value equal to the value on every input event.
  test.each([
    ['typed text in the focused textarea', '<textarea></textarea>', { edited: true, focused: true }, true],
    ['typed text in the focused input', '<input>', { edited: true, focused: true }, true],
    ['typed text in a field the user left', '<textarea></textarea>', { edited: true, marked: true }, true],
    ['typed text in a hidden step', '<input style="display: none">', { edited: true, marked: true }, true],
    ['a field the page filled, with an edit elsewhere', '<input>', { edited: true }, false],
    ['a focused field the page filled', '<textarea></textarea>', { focused: true }, false],
    ['a field the page filled, after a submit', '<input>', { marked: true }, false],
    ['a focused search box', '<input type="search">', { edited: true, focused: true }, false],
    ['a lone field of a search form', '<form role="search"><input></form>', { edited: true, focused: true }, false],
    ['a focused checkbox', '<input type="checkbox">', { edited: true, focused: true }, false]
  ])('in a page that mirrors the value, the capture checks %s', async (_, markup, { edited, focused, marked }, expected) => {
    const injectedFunction = await injectedCapture();

    document.body.innerHTML = markup;
    const field = document.querySelector('input, textarea');
    field.addEventListener('input', () => { field.defaultValue = field.value; });
    field.value = 'half typed';
    field.dispatchEvent(new Event('input'));
    if (focused) field.focus();
    field.matches = selector => selector.includes(':user-valid') && Boolean(marked);
    document.queryCommandEnabled.mockImplementation(command => command === 'undo' && Boolean(edited));
    try {
      expect(injectedFunction().unsavedText).toBe(expected);
    } finally {
      document.queryCommandEnabled.mockImplementation(() => false);
      document.body.innerHTML = '';
    }
  });

  test('a sent and cleared field that mirrors its value does not count', async () => {
    const injectedFunction = await injectedCapture();

    document.body.innerHTML = '<textarea></textarea>';
    const field = document.querySelector('textarea');
    field.focus();
    document.queryCommandEnabled.mockImplementation(() => true);
    try {
      field.value = field.defaultValue = 'half typed';
      expect(injectedFunction().unsavedText).toBe(true);
      field.value = field.defaultValue = '';
      expect(injectedFunction().unsavedText).toBe(false);
    } finally {
      document.queryCommandEnabled.mockImplementation(() => false);
      document.body.innerHTML = '';
    }
  });

  test('a draft counts when the page mirrors its value without the trailing space', async () => {
    const injectedFunction = await injectedCapture();

    document.body.innerHTML = '<textarea></textarea>';
    const field = document.querySelector('textarea');
    field.focus();
    field.value = 'half typed ';
    field.defaultValue = 'half typed';
    document.queryCommandEnabled.mockImplementation(() => true);
    try {
      expect(injectedFunction().unsavedText).toBe(true);
    } finally {
      document.queryCommandEnabled.mockImplementation(() => false);
      document.body.innerHTML = '';
    }
  });

  test('without :user-valid, a field that mirrors its value counts once the page holds an edit', async () => {
    const injectedFunction = await injectedCapture();

    document.body.innerHTML = '<textarea>half typed</textarea>';
    document.querySelector('textarea').matches = () => { throw new Error('SyntaxError'); };
    CSS.supports.mockReturnValue(false);
    try {
      expect(injectedFunction()?.unsavedText).toBe(false);
      document.queryCommandEnabled.mockImplementation(() => true);
      expect(injectedFunction()?.unsavedText).toBe(true);
    } finally {
      CSS.supports.mockReturnValue(true);
      document.queryCommandEnabled.mockImplementation(() => false);
      document.body.innerHTML = '';
    }
  });

  test('the capture still answers in an SVG document, where Chrome refuses the undo question', async () => {
    const injectedFunction = await injectedCapture();

    document.body.innerHTML = '<textarea></textarea>';
    document.querySelector('textarea').value = 'typed';
    Object.defineProperty(document, 'contentType', { configurable: true, value: 'image/svg+xml' });
    document.queryCommandEnabled.mockImplementation(() => { throw new Error('InvalidStateError'); });
    try {
      expect(injectedFunction()?.unsavedText).toBe(true);
    } finally {
      delete document.contentType;
      document.queryCommandEnabled.mockImplementation(() => false);
      document.body.innerHTML = '';
    }
  });

  test('the capture counts hidden inputs where Chrome cannot tell whether the user edited them', async () => {
    const injectedFunction = await injectedCapture();

    document.body.innerHTML = '<input style="display: none">';
    document.querySelector('input').value = 'typed';
    CSS.supports.mockReturnValueOnce(false);
    try {
      expect(injectedFunction().unsavedText).toBe(true);
    } finally {
      document.body.innerHTML = '';
    }
  });

  test('the capture still reports unsaved text when the page refuses to store media state', async () => {
    const injectedFunction = await injectedCapture();

    document.body.innerHTML = '<video></video><textarea></textarea>';
    document.querySelector('textarea').value = 'typed';
    sessionStorage.setItem.mockImplementationOnce(() => { throw new Error('QuotaExceededError'); });
    try {
      expect(injectedFunction()).toEqual({ count: 0, staleBytes: 0, unsavedText: true });
    } finally {
      document.body.innerHTML = '';
    }
  });

  test('a run over every tab leaves a tab with unsaved text alone and says so', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 25, title: 'Draft', url: 'https://example.com/draft', discarded: false },
      { id: 26, title: 'News', url: 'https://example.com/news', discarded: false }
    ]));
    chrome.scripting.executeScript.mockImplementation((details, callback) => {
      callback([{ result: { count: 0, staleBytes: 0, unsavedText: details.target.tabId === 25 } }]);
    });
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    expect(chrome.tabs.reload.mock.calls.map(([tabId]) => tabId)).toEqual([26]);
    const complete = sent('refreshComplete')[0];
    expect(complete.details).toEqual(expect.objectContaining({ successfulTabs: 1, skippedCount: 1, unsavedCount: 1 }));
  });

  test('reloading only this tab is the user\'s choice even with unsaved text', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 27, title: 'Draft', url: 'https://example.com/draft', discarded: false }
    ]));
    chrome.scripting.executeScript.mockImplementation((details, callback) => {
      callback([{ result: { count: 0, staleBytes: 0, unsavedText: true } }]);
    });
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh', tabId: 27 }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    expect(chrome.tabs.reload.mock.calls.map(([tabId]) => tabId)).toEqual([27]);
  });

  test('stores merged cache statistics and prunes daily totals to 31 dates', async () => {
    jest.setSystemTime(new Date(2026, 7, 24, 12));
    const days = {};
    for (let offset = 0; offset < 35; offset++) {
      const date = new Date(2026, 6, 20 + offset, 12);
      days[date.toISOString().slice(0, 10)] = 10;
    }
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 24, title: 'Measured', url: 'https://example.com/measured', discarded: false }
    ]));
    chrome.scripting.executeScript.mockImplementation((details, callback) => callback?.([
      { result: { success: true, count: 0, staleBytes: 256 } }
    ]));
    chrome.storage.local.get.mockImplementation((keys, callback) => {
      callback(keys.includes('cacheStats')
        ? { cacheStats: { lastRun: 999, total: 1024, days } }
        : { refreshHistory: [] });
    });
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    const statsWriteIndex = chrome.storage.local.set.mock.calls.findIndex(([value]) => value.cacheStats);
    const historyWriteIndex = chrome.storage.local.set.mock.calls.findIndex(([value]) => value.refreshHistory);
    expect(statsWriteIndex).toBeGreaterThanOrEqual(0);
    const cacheStats = chrome.storage.local.set.mock.calls[statsWriteIndex][0].cacheStats;
    expect(cacheStats.lastRun).toBe(256);
    expect(cacheStats.total).toBe(1280);
    expect(cacheStats.days['2026-08-24']).toBe(256);
    expect(Object.keys(cacheStats.days)).toHaveLength(31);
    expect(cacheStats.days).not.toHaveProperty('2026-07-24');
    expect(cacheStats.days).toHaveProperty('2026-07-25');
    expect(statsWriteIndex).toBeLessThan(historyWriteIndex);
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'refreshComplete',
      details: expect.objectContaining({ staleBytes: 256 })
    }));
  });

  test('refreshes ordinary tabs and reports restricted pages as skipped', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 1, title: 'Normal', url: 'https://example.com', discarded: false },
      { id: 2, title: 'Settings', url: 'chrome://settings', discarded: false }
    ]));
    chrome.tabs.get.mockImplementation((tabId, callback) => callback({
      id: tabId,
      status: 'complete',
      discarded: false,
      url: tabId === 1 ? 'https://example.com' : 'chrome://settings'
    }));
    const { onMessage } = executeBackgroundJs();
    const sendResponse = jest.fn();

    onMessage({ action: 'startRefresh' }, popupPage, sendResponse);
    await jest.runAllTimersAsync();

    expect(sendResponse).toHaveBeenCalledWith({ success: true });
    expect(chrome.scripting.executeScript).toHaveBeenCalledWith(expect.objectContaining({
      target: { tabId: 1 },
      func: expect.any(Function)
    }), expect.any(Function));
    expectEveryReloadToBypassLocalCache(1);
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'tabSucceeded', tabId: 1
    }));
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'tabSkipped', tabId: 2
    }));
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'refreshProgress', current: 2, total: 2, successful: 1, skipped: 1
    }));
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'refreshComplete',
      details: expect.objectContaining({ successfulTabs: 1, skippedCount: 1, processedTabs: 2 })
    }));
  });

  test('refreshes a tab that navigated away from a restricted URL while queued', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 27, title: 'Moved', url: 'chrome://settings', discarded: false }
    ]));
    chrome.tabs.get.mockImplementation((tabId, callback) => callback({
      id: tabId,
      status: 'complete',
      discarded: false,
      url: 'https://example.com/current'
    }));
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    expectEveryReloadToBypassLocalCache(27);
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({
      action: 'tabSkipped', tabId: 27
    }));
  });

  test('skips a tab that navigated to a restricted URL while queued', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 28, title: 'Moved', url: 'https://example.com/old', discarded: false }
    ]));
    chrome.tabs.get.mockImplementation((tabId, callback) => callback({
      id: tabId,
      status: 'complete',
      discarded: false,
      url: 'chrome://extensions'
    }));
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'tabSkipped', tabId: 28
    }));
    expect(chrome.tabs.reload).not.toHaveBeenCalled();
  });

  test('reloads every ordinary tab without scripting when site access is missing', async () => {
    chrome.permissions.contains.mockResolvedValue(false);
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 25, title: 'One', url: 'https://example.com/one', discarded: false },
      { id: 26, title: 'Two', url: 'https://example.com/two', discarded: false }
    ]));
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    expect(chrome.permissions.contains).toHaveBeenCalledWith({ origins: ['<all_urls>'] });
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
    expect(chrome.tabs.reload).toHaveBeenCalledTimes(2);
    for (const [, options] of chrome.tabs.reload.mock.calls) {
      expect(options).toEqual({ bypassCache: true });
    }
  });

  test('reports a tab with no readable URL as reloadable, not skipped (evidence that "tabs" is required)', async () => {
    // Without "tabs", Chrome hides restricted-page URLs, preventing the skip classification above.
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 13, title: 'Unreadable URL', url: undefined, discarded: false }
    ]));
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    expect(chrome.runtime.sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({
      action: 'tabSkipped', tabId: 13
    }));
    expectEveryReloadToBypassLocalCache(13);
  });

  test('emits a failure result after retries and still reaches 100 percent processed', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 7, title: 'Broken', url: 'https://example.com/broken', discarded: false }
    ]));
    chrome.tabs.reload.mockImplementation((tabId, options, callback) => {
      setRuntimeLastError({ message: 'Reload failed' });
      callback();
      setRuntimeLastError(undefined);
    });
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    expectEveryReloadToBypassLocalCache(7, 3);
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'tabFailed', tabId: 7
    }));
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'refreshProgress', current: 1, total: 1, percent: 100, failed: 1
    }));
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'refreshComplete',
      details: expect.objectContaining({ failedCount: 1, processedTabs: 1 }),
      failedTabs: [expect.objectContaining({ id: 7, error: 'Reload failed' })]
    }));
  });

  test('bounds the wait for tabs that remain loading', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 4, title: 'Loading', url: 'https://example.com/loading', discarded: false }
    ]));
    chrome.tabs.get.mockImplementation((tabId, callback) => callback({ id: tabId, status: 'loading', discarded: false }));
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    expectEveryReloadToBypassLocalCache(4);
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'refreshComplete', details: expect.objectContaining({ successfulTabs: 1, failedCount: 0 })
    }));
  });

  test.each([true, false])('a loading tab whose first two reloads fail still gets its second retry (site access: %s)', async (access) => {
    chrome.permissions.contains.mockResolvedValue(access);
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 6, title: 'Loading', url: 'https://example.com/loading', discarded: false }
    ]));
    chrome.tabs.get.mockImplementation((tabId, callback) => callback({ id: tabId, status: 'loading', discarded: false }));
    let reloads = 0;
    chrome.tabs.reload.mockImplementation((tabId, options, callback) => {
      if (reloads++ < 2) setRuntimeLastError({ message: 'Tabs cannot be edited right now' });
      callback();
      setRuntimeLastError(undefined);
    });
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    expect(reloads).toBe(3);
    expect(sent('refreshComplete')[0].details).toEqual(expect.objectContaining({ successfulTabs: 1, failedCount: 0 }));
  });

  test('reloads discarded tabs with cache bypass and without media capture', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 8, title: 'Discarded', url: 'https://example.com/discarded', discarded: true }
    ]));
    chrome.tabs.get.mockImplementation((tabId, callback) => callback({
      id: tabId,
      status: 'unloaded',
      discarded: true
    }));
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
    expectEveryReloadToBypassLocalCache(8);
  });

  test('puts a sleeping tab back to sleep once its reload finishes, unless the user switched to it', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 80, title: 'Asleep', url: 'https://example.com/asleep', discarded: true },
      { id: 81, title: 'Opened', url: 'https://example.com/opened', discarded: true }
    ]));
    // Asleep until reloaded; the user opens tab 81 while it loads.
    const reloaded = new Set();
    chrome.tabs.reload.mockImplementation((tabId, options, callback) => {
      reloaded.add(tabId);
      callback();
    });
    chrome.tabs.get.mockImplementation((tabId, callback) => callback(reloaded.has(tabId)
      ? { id: tabId, status: 'complete', discarded: false, active: tabId === 81 }
      : { id: tabId, status: 'unloaded', discarded: true, active: false }));
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(1000);
    expect(chrome.tabs.discard).not.toHaveBeenCalled();

    chrome.tabs.onUpdated.callbackQueue.forEach(listener => listener(80, { status: 'complete' }));
    chrome.tabs.onUpdated.callbackQueue.forEach(listener => listener(81, { status: 'complete' }));
    expect(chrome.tabs.discard.mock.calls.map(([tabId]) => tabId)).toEqual([80]);
  });

  test('a sleeping tab viewed in the last 24 hours stays awake once reloaded, an older one sleeps again', async () => {
    const HOUR = 60 * 60 * 1000;
    const viewedAt = { 83: Date.now() - 23 * HOUR, 84: Date.now() - 25 * HOUR };
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 83, title: 'Recent', url: 'https://example.com/recent', discarded: true },
      { id: 84, title: 'Old', url: 'https://example.com/old', discarded: true }
    ]));
    const reloaded = new Set();
    chrome.tabs.reload.mockImplementation((tabId, options, callback) => {
      reloaded.add(tabId);
      callback();
    });
    chrome.tabs.get.mockImplementation((tabId, callback) => callback({
      id: tabId,
      status: reloaded.has(tabId) ? 'complete' : 'unloaded',
      discarded: !reloaded.has(tabId),
      active: false,
      lastAccessed: viewedAt[tabId]
    }));
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(1000);
    chrome.tabs.onUpdated.callbackQueue.forEach(listener => listener(83, { status: 'complete' }));
    chrome.tabs.onUpdated.callbackQueue.forEach(listener => listener(84, { status: 'complete' }));

    expect([...reloaded]).toEqual([83, 84]);
    expect(chrome.tabs.discard.mock.calls.map(([tabId]) => tabId)).toEqual([84]);
  });

  test('a sleeping tab that never finishes loading goes back to sleep after the tab time limit, even if viewed recently', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 82, title: 'Slow', url: 'https://example.com/slow', discarded: true }
    ]));
    chrome.tabs.get.mockImplementation((tabId, callback) => callback({ id: tabId, status: 'loading', discarded: false, active: false, lastAccessed: Date.now() }));
    chrome.tabs.get.mockImplementationOnce((tabId, callback) => callback({ id: tabId, status: 'unloaded', discarded: true }));
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(29000);
    expect(chrome.tabs.discard).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(2000);
    expect(chrome.tabs.discard).toHaveBeenCalledWith(82, expect.any(Function));
  });

  test('a sleeping tab the user opened and left while it loaded stays awake', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 83, title: 'Visited', url: 'https://example.com/visited', discarded: true }
    ]));
    chrome.tabs.get.mockImplementation((tabId, callback) => callback({ id: tabId, status: 'loading', discarded: false, active: false }));
    chrome.tabs.get.mockImplementationOnce((tabId, callback) => callback({ id: tabId, status: 'unloaded', discarded: true }));
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(1000);
    chrome.tabs.onActivated.callbackQueue.forEach(listener => listener({ tabId: 84, windowId: 1 }));
    chrome.tabs.onActivated.callbackQueue.forEach(listener => listener({ tabId: 83, windowId: 1 }));
    await jest.advanceTimersByTimeAsync(30000);

    expect(chrome.tabs.discard).not.toHaveBeenCalled();
    // The wait ends there: neither the load nor the time limit can discard it later.
    expect(chrome.tabs.onActivated.removeListener).toHaveBeenCalledWith(chrome.tabs.onActivated.callbackQueue[0]);
    expect(chrome.tabs.onUpdated.removeListener).toHaveBeenCalledWith(chrome.tabs.onUpdated.callbackQueue.at(-1));
  });

  test('a sleeping tab whose first reload fails is waited for once, and stays awake if the user opened it during the retry', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 85, title: 'Asleep', url: 'https://example.com/asleep', discarded: true },
      { id: 86, title: 'Opened', url: 'https://example.com/opened', discarded: true }
    ]));
    // Each first reload fails. The user opens tab 86 during its retry backoff, which
    // wakes it, and has left it again by the time it finishes loading.
    const awake = new Set();
    const failed = new Set();
    chrome.tabs.reload.mockImplementation((tabId, options, callback) => {
      if (failed.has(tabId)) {
        awake.add(tabId);
        callback();
        return;
      }
      failed.add(tabId);
      setRuntimeLastError({ message: 'Tabs cannot be edited right now' });
      callback();
      setRuntimeLastError(undefined);
      if (tabId === 86) {
        awake.add(86);
        chrome.tabs.onActivated.callbackQueue.forEach(listener => listener({ tabId: 86, windowId: 1 }));
      }
    });
    chrome.tabs.get.mockImplementation((tabId, callback) => callback(awake.has(tabId)
      ? { id: tabId, status: 'complete', discarded: false, active: false }
      : { id: tabId, status: 'unloaded', discarded: true, active: false }));
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(5000);
    chrome.tabs.onUpdated.callbackQueue.forEach(listener => listener(85, { status: 'complete' }));
    chrome.tabs.onUpdated.callbackQueue.forEach(listener => listener(86, { status: 'complete' }));

    expect(chrome.tabs.onActivated.addListener).toHaveBeenCalledTimes(1);
    expect(chrome.tabs.discard.mock.calls.map(([tabId]) => tabId)).toEqual([85]);
  });

  test('holds the next batch while twelve sleeping tabs are still waking', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback(Array.from({ length: 40 }, (_, index) => (
      { id: 400 + index, title: `Asleep ${index}`, url: `https://example.com/${index}`, discarded: true }
    ))));
    const reloaded = new Set();
    chrome.tabs.reload.mockImplementation((tabId, options, callback) => {
      reloaded.add(tabId);
      callback();
    });
    chrome.tabs.get.mockImplementation((tabId, callback) => callback(reloaded.has(tabId)
      ? { id: tabId, status: 'loading', discarded: false, active: false }
      : { id: tabId, status: 'unloaded', discarded: true, active: false }));
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(5000);
    expect(chrome.tabs.reload).toHaveBeenCalledTimes(12);

    chrome.tabs.onUpdated.callbackQueue.forEach(listener => listener(400, { status: 'complete' }));
    await jest.advanceTimersByTimeAsync(5000);
    expect(chrome.tabs.reload).toHaveBeenCalledTimes(16);
  });

  test('closing a waking tab releases the queue once', async () => {
    const tabs = Array.from({ length: 21 }, (_, id) => ({ id, discarded: true }));
    chrome.tabs.query.mockImplementation((query, callback) => callback(tabs));
    chrome.tabs.get.mockImplementation((id, callback) => callback(tabs[id]));
    executeBackgroundJs().onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(5000);
    expect(chrome.tabs.reload).toHaveBeenCalledTimes(12);

    chrome.tabs.onRemoved.callbackQueue.forEach(listener => listener(0));
    await jest.advanceTimersByTimeAsync(250);
    expect(chrome.tabs.reload).toHaveBeenCalledWith(12, { bypassCache: true }, expect.any(Function));
    // A completion already queued for the closed tab must not settle it again.
    chrome.tabs.onUpdated.callbackQueue.forEach(listener => listener(0, { status: 'complete' }));
    expect(chrome.tabs.get.mock.calls.filter(([id]) => id === 0)).toHaveLength(1);
    for (const event of [chrome.tabs.onUpdated, chrome.tabs.onRemoved, chrome.tabs.onActivated]) {
      expect(event.removeListener).toHaveBeenCalledTimes(1);
      expect(event.removeListener).toHaveBeenCalledWith(event.callbackQueue[event === chrome.tabs.onActivated ? 0 : 1]);
    }
  });

  test.each(['capture', 'capture timeout', 'no access', 'sleeping tab', 'retry'])(
    'stops offline before reload during %s', async route => {
      const online = jest.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
      const tabs = [{ id: 1 }, { id: 2 }, { id: 3 }];
      chrome.tabs.query.mockImplementation((query, callback) => callback(tabs));
      chrome.permissions.contains.mockResolvedValue(route !== 'no access');
      chrome.tabs.get.mockImplementation((id, callback) => callback({
        id, discarded: id === 2 && route === 'sleeping tab'
      }));
      chrome.scripting.executeScript.mockImplementation(({ target }, callback) => {
        if (target.tabId === 2 && route.startsWith('capture')) {
          online.mockReturnValue(false);
          if (route === 'capture timeout') return;
        }
        callback([{ result: { count: 0, staleBytes: 5 } }]);
      });
      chrome.tabs.reload.mockImplementation((id, options, callback) => {
        if (id === 1 && !route.startsWith('capture')) online.mockReturnValue(false);
        if (id === 1 && route === 'retry') setRuntimeLastError({ message: 'Busy' });
        callback();
        setRuntimeLastError(undefined);
      });
      try {
        executeBackgroundJs().onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
        await jest.advanceTimersByTimeAsync(5000);

        expectEveryReloadToBypassLocalCache(1);
        const accepted = route === 'retry' ? 0 : 1;
        expect(sent('tabSucceeded')).toHaveLength(accepted);
        expect(sent('refreshProgress')).toHaveLength(accepted);
        expect(sent('refreshComplete')[0].details).toMatchObject({
          cancelled: true, processedTabs: accepted, successfulTabs: accepted,
          failedCount: 0, skippedCount: 0, staleBytes: route === 'no access' ? 0 : accepted * 5
        });
        expect(savedHistories()[0][0]).toMatchObject({ cancelled: true, successfulTabs: accepted });
      } finally {
        online.mockRestore();
      }
    }
  );

  test('keeps cache bypass enabled for every discarded-tab reload retry', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 12, title: 'Discarded retry', url: 'https://example.com/discarded-retry', discarded: true }
    ]));
    chrome.tabs.get.mockImplementation((tabId, callback) => callback({
      id: tabId,
      status: 'unloaded',
      discarded: true
    }));
    chrome.tabs.reload.mockImplementation((tabId, options, callback) => {
      setRuntimeLastError({ message: 'Discarded reload failed' });
      callback();
      setRuntimeLastError(undefined);
    });
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
    expectEveryReloadToBypassLocalCache(12, 3);
    expect(sent('refreshComplete')[0].failedTabs).toEqual([
      expect.objectContaining({ id: 12, error: 'Discarded reload failed' })
    ]);
  });

  test('falls back to a cache-bypassing reload when media scripting fails', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 9, title: 'Script denied', url: 'https://example.com/denied', discarded: false }
    ]));
    chrome.scripting.executeScript.mockImplementation((details, callback) => {
      setRuntimeLastError({ message: 'Cannot access page' });
      callback();
      setRuntimeLastError(undefined);
    });
    chrome.tabs.reload.mockImplementation((tabId, options, callback) => {
      setRuntimeLastError(undefined);
      callback();
    });
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    expectEveryReloadToBypassLocalCache(9);
  });

  test('injects media restoration after a refreshed tab finishes loading', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 14, title: 'Media', url: 'https://example.com/media', discarded: false }
    ]));
    chrome.scripting.executeScript.mockImplementation((details, callback) => callback?.([
      { result: { success: true, count: 1 } }
    ]));
    const { onMessage, onUpdated } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(100);
    expect(onUpdated).toEqual(expect.any(Function));
    await onUpdated(14, { status: 'complete' });

    expect(chrome.scripting.executeScript).toHaveBeenCalledWith({
      target: { tabId: 14 },
      files: ['content-script.js']
    }, expect.any(Function));
  });

  test('does not inject media restoration while a refreshed tab is loading', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 15, title: 'Loading media', url: 'https://example.com/loading-media', discarded: false }
    ]));
    chrome.scripting.executeScript.mockImplementation((details, callback) => callback?.([
      { result: { success: true, count: 1 } }
    ]));
    const { onMessage, onUpdated } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(100);
    expect(onUpdated).toEqual(expect.any(Function));
    await onUpdated(15, { status: 'loading' });

    expect(chrome.scripting.executeScript).not.toHaveBeenCalledWith({
      target: { tabId: 15 },
      files: ['content-script.js']
    }, expect.any(Function));
  });

  test('does not inject media restoration for a tab that was never refreshed', async () => {
    const { onUpdated } = executeBackgroundJs();

    expect(onUpdated).toEqual(expect.any(Function));
    await onUpdated(16, { status: 'complete' });

    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
  });

  test('does not schedule media restoration when capture finds no media', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 17, title: 'No media', url: 'https://example.com/no-media', discarded: false }
    ]));
    chrome.scripting.executeScript.mockImplementation((details, callback) => callback?.([
      { result: { success: true, count: 0 } }
    ]));
    const { onMessage, onUpdated } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(100);
    expect(onUpdated).toEqual(expect.any(Function));
    await onUpdated(17, { status: 'complete' });

    expect(chrome.scripting.executeScript).toHaveBeenCalledTimes(1);
  });

  test('restores media when the run is cancelled after Chrome took the reload but before it answered', async () => {
    let answerReload;
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 48, title: 'Media', url: 'https://example.com/media', discarded: false }
    ]));
    chrome.scripting.executeScript.mockImplementation((details, callback) => callback?.(
      details.func ? [{ result: { count: 1, staleBytes: 0, unsavedText: false } }] : []
    ));
    chrome.tabs.reload.mockImplementation((tabId, options, callback) => { answerReload = callback; });
    const { onMessage, onUpdated } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(0);
    onMessage({ action: 'cancelOperation' }, popupPage, jest.fn());
    answerReload();
    await onUpdated(48, { status: 'complete' });

    expect(chrome.scripting.executeScript).toHaveBeenLastCalledWith({
      target: { tabId: 48 },
      files: ['content-script.js']
    }, expect.any(Function));
  });

  test('schedules media restoration when the capture result shape is absent', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 18, title: 'Unknown capture', url: 'https://example.com/unknown-capture', discarded: false }
    ]));
    chrome.scripting.executeScript.mockImplementation((details, callback) => callback?.([]));
    const { onMessage, onUpdated } = executeBackgroundJs();

    onMessage({ action: 'startRefresh', tabId: 18 }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(100);
    expect(onUpdated).toEqual(expect.any(Function));
    await onUpdated(18, { status: 'complete' });

    expect(chrome.scripting.executeScript).toHaveBeenCalledWith({
      target: { tabId: 18 },
      files: ['content-script.js']
    }, expect.any(Function));
  });

  test('cancels pending media restoration when the tab is removed', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 19, title: 'Removed', url: 'https://example.com/removed', discarded: false }
    ]));
    chrome.scripting.executeScript.mockImplementation((details, callback) => callback?.([
      { result: { success: true, count: 1 } }
    ]));
    const { onMessage, onUpdated, onRemoved } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(100);
    expect(onUpdated).toEqual(expect.any(Function));
    expect(onRemoved).toEqual(expect.any(Function));
    await onRemoved(19);
    await onUpdated(19, { status: 'complete' });

    expect(chrome.scripting.executeScript).toHaveBeenCalledTimes(1);
  });

  test('injects media restoration exactly once per refreshed tab', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 20, title: 'Once', url: 'https://example.com/once', discarded: false }
    ]));
    chrome.scripting.executeScript.mockImplementation((details, callback) => callback?.([
      { result: { success: true, count: 1 } }
    ]));
    const { onMessage, onUpdated } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(100);
    expect(onUpdated).toEqual(expect.any(Function));
    await onUpdated(20, { status: 'complete' });
    await onUpdated(20, { status: 'complete' });

    expect(chrome.scripting.executeScript).toHaveBeenCalledTimes(2);
  });

  test('does not inject media restoration when the reload itself failed', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 21, title: 'Reload failure', url: 'https://example.com/reload-failure', discarded: false }
    ]));
    chrome.scripting.executeScript.mockImplementation((details, callback) => callback?.([
      { result: { success: true, count: 1 } }
    ]));
    chrome.tabs.reload.mockImplementation((tabId, options, callback) => {
      setRuntimeLastError({ message: 'Tab was discarded' });
      callback();
      setRuntimeLastError(undefined);
    });
    const { onMessage, onUpdated } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(5000);
    await onUpdated(21, { status: 'complete' });

    expect(chrome.scripting.executeScript).not.toHaveBeenCalledWith({
      target: { tabId: 21 },
      files: ['content-script.js']
    }, expect.any(Function));
  });

  test('reloads immediately after capture without an intervening delay', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 22, title: 'No wait', url: 'https://example.com/no-wait', discarded: false }
    ]));
    chrome.scripting.executeScript.mockImplementation((details, callback) => callback?.([
      { result: { success: true, count: 1 } }
    ]));
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    // Let only the already-existing batch scheduling run, then assert the reload
    // has fired without advancing timers any further.
    await Promise.resolve();
    await jest.advanceTimersByTimeAsync(0);

    expect(chrome.tabs.reload).toHaveBeenCalledWith(
      22,
      { bypassCache: true },
      expect.any(Function)
    );
  });

  test('times out a stalled cache-bypassing reload without issuing a cached fallback', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 11, title: 'Stalled', url: 'https://example.com/stalled', discarded: false }
    ]));
    chrome.tabs.reload.mockImplementation(() => {});
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    expectEveryReloadToBypassLocalCache(11);
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'refreshComplete',
      details: expect.objectContaining({ failedCount: 1, processedTabs: 1 }),
      failedTabs: [expect.objectContaining({ id: 11, error: 'Timed out reloading tab after 30 seconds' })]
    }));
  });

  test('does not let a stale reload callback mutate the replacement refresh', async () => {
    const reloadCallbacks = new Map();
    let queryCount = 0;
    chrome.tabs.query.mockImplementation((query, callback) => callback(queryCount++ === 0
      ? [{ id: 40, title: 'Old', url: 'https://example.com/old', discarded: false }]
      : [{ id: 41, title: 'New', url: 'https://example.com/new', discarded: false }]
    ));
    chrome.tabs.reload.mockImplementation((tabId, options, callback) => {
      reloadCallbacks.set(tabId, callback);
    });
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(0);
    expect(reloadCallbacks.has(40)).toBe(true);

    onMessage({ action: 'cancelOperation' }, popupPage, jest.fn());
    const secondStartResponse = jest.fn();
    onMessage({ action: 'startRefresh' }, popupPage, secondStartResponse);
    await jest.advanceTimersByTimeAsync(0);
    expect(reloadCallbacks.has(41)).toBe(true);

    setRuntimeLastError({ message: 'Old reload failed' });
    reloadCallbacks.get(40)();
    setRuntimeLastError(undefined);
    reloadCallbacks.get(41)();
    await jest.runAllTimersAsync();

    expect(secondStartResponse).toHaveBeenCalledWith({ success: true });
    const progressMessages = sent('refreshProgress');
    expect(progressMessages).toEqual([
      expect.objectContaining({ current: 1, total: 1, successful: 1, failed: 0 })
    ]);
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({
      action: 'tabFailed', tabId: 40
    }));
    const historyWrites = savedHistories();
    expect(historyWrites).toHaveLength(2);
    expect(historyWrites[1][0]).toEqual(expect.objectContaining({
      totalTabs: 1,
      successfulTabs: 1,
      failedCount: 0,
      cancelled: false
    }));
  });

  test('ignores a tabs query callback from a cancelled generation', async () => {
    let firstQueryCallback;
    let queryCount = 0;
    chrome.tabs.query.mockImplementation((query, callback) => {
      if (queryCount++ === 0) {
        firstQueryCallback = callback;
        return;
      }
      callback([
        { id: 101, title: 'Replacement', url: 'https://example.com/replacement', discarded: false }
      ]);
    });
    const { onMessage } = executeBackgroundJs();
    const firstStartResponse = jest.fn();

    onMessage({ action: 'startRefresh' }, popupPage, firstStartResponse);
    expect(firstQueryCallback).toEqual(expect.any(Function));
    onMessage({ action: 'cancelOperation' }, popupPage, jest.fn());
    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(0);

    firstQueryCallback([
      { id: 100, title: 'Obsolete', url: 'https://example.com/obsolete', discarded: false }
    ]);
    await jest.runAllTimersAsync();

    expect(chrome.tabs.reload.mock.calls.map(([tabId]) => tabId)).toEqual([101]);
    expect(firstStartResponse).toHaveBeenCalledWith({ success: false });
    const replacementCompletion = sent('refreshComplete').filter(message => !message.details.cancelled).at(-1);
    expect(replacementCompletion.details).toEqual(expect.objectContaining({
      totalTabs: 1,
      processedTabs: 1,
      successfulTabs: 1
    }));
  });

  test('ignores a permission result from a cancelled generation', async () => {
    let resolveFirstPermission;
    let permissionCallCount = 0;
    chrome.permissions.contains.mockImplementation(() => {
      if (permissionCallCount++ === 0) {
        return new Promise(resolve => { resolveFirstPermission = resolve; });
      }
      return Promise.resolve(true);
    });
    let queryCount = 0;
    chrome.tabs.query.mockImplementation((query, callback) => callback(queryCount++ === 0
      ? [{ id: 102, title: 'Obsolete', url: 'https://example.com/obsolete', discarded: false }]
      : [{ id: 103, title: 'Replacement', url: 'https://example.com/replacement', discarded: false }]
    ));
    const { onMessage } = executeBackgroundJs();
    const firstStartResponse = jest.fn();

    onMessage({ action: 'startRefresh' }, popupPage, firstStartResponse);
    await Promise.resolve();
    expect(resolveFirstPermission).toEqual(expect.any(Function));
    onMessage({ action: 'cancelOperation' }, popupPage, jest.fn());
    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(0);

    resolveFirstPermission(true);
    await jest.runAllTimersAsync();

    expect(chrome.tabs.reload.mock.calls.map(([tabId]) => tabId)).toEqual([103]);
    expect(firstStartResponse).toHaveBeenCalledWith({ success: false });
    const replacementCompletion = sent('refreshComplete').filter(message => !message.details.cancelled).at(-1);
    expect(replacementCompletion.details).toEqual(expect.objectContaining({
      totalTabs: 1,
      processedTabs: 1,
      successfulTabs: 1
    }));
  });

  test('a late permission answer from a cancelled run does not switch off the draft check of the next run', async () => {
    let answerFirst;
    chrome.permissions.contains.mockImplementationOnce(() => new Promise(resolve => { answerFirst = resolve; }));
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 46, title: 'One', url: 'https://example.com/one', discarded: false },
      { id: 47, title: 'Draft', url: 'https://example.com/draft', discarded: false }
    ]));
    chrome.scripting.executeScript.mockImplementation((details, callback) => {
      callback([{ result: { count: 0, staleBytes: 0, unsavedText: details.target.tabId === 47 } }]);
    });
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    onMessage({ action: 'cancelOperation' }, popupPage, jest.fn());
    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(0);
    answerFirst(false);
    await jest.runAllTimersAsync();

    expect(chrome.tabs.reload.mock.calls.map(([tabId]) => tabId)).toEqual([46]);
  });

  test('does not dispatch capture after a cancelled tabs get callback returns', async () => {
    let getCallback;
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 105, title: 'Pending get', url: 'https://example.com/pending-get', discarded: false }
    ]));
    chrome.tabs.get.mockImplementation((tabId, callback) => {
      getCallback = callback;
    });
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(0);
    expect(getCallback).toEqual(expect.any(Function));
    onMessage({ action: 'cancelOperation' }, popupPage, jest.fn());
    getCallback({
      id: 105,
      status: 'complete',
      discarded: false,
      url: 'https://example.com/pending-get'
    });
    await jest.runAllTimersAsync();

    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
    expect(chrome.tabs.reload).not.toHaveBeenCalled();
  });

  test('does not reload after a cancelled capture callback returns', async () => {
    let captureCallback;
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 106, title: 'Pending capture', url: 'https://example.com/pending-capture', discarded: false }
    ]));
    chrome.scripting.executeScript.mockImplementation((details, callback) => {
      captureCallback = callback;
    });
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(0);
    expect(captureCallback).toEqual(expect.any(Function));
    onMessage({ action: 'cancelOperation' }, popupPage, jest.fn());
    captureCallback([{ result: { success: true, count: 0, staleBytes: 100 } }]);
    await jest.runAllTimersAsync();

    expect(chrome.tabs.reload).not.toHaveBeenCalled();
  });

  test('does not run a fallback reload after capture cancellation', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 107, title: 'Capture throws', url: 'https://example.com/capture-throws', discarded: false }
    ]));
    let onMessage;
    chrome.scripting.executeScript.mockImplementation(() => {
      onMessage({ action: 'cancelOperation' }, popupPage, jest.fn());
      throw new Error('Capture failed after cancellation');
    });
    ({ onMessage } = executeBackgroundJs());

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    expect(chrome.tabs.reload).not.toHaveBeenCalled();
  });

  test('serializes back-to-back finalizations without losing statistics or history order', async () => {
    const store = {
      cacheStats: { lastRun: 0, total: 0, days: {} },
      refreshHistory: []
    };
    const cacheReads = [];
    const historyReads = [];
    let deferReads = false;
    chrome.storage.local.get.mockImplementation((keys, callback) => {
      if (!deferReads) {
        callback(keys.includes('cacheStats')
          ? { cacheStats: store.cacheStats }
          : { refreshHistory: store.refreshHistory });
        return;
      }

      if (keys.includes('cacheStats')) {
        const snapshot = JSON.parse(JSON.stringify(store.cacheStats));
        cacheReads.push(() => callback({ cacheStats: snapshot }));
      } else {
        const snapshot = JSON.parse(JSON.stringify(store.refreshHistory));
        historyReads.push(() => callback({ refreshHistory: snapshot }));
      }
    });
    chrome.storage.local.set.mockImplementation((data, callback) => {
      if (data.cacheStats) store.cacheStats = data.cacheStats;
      if (data.refreshHistory) store.refreshHistory = data.refreshHistory;
      callback?.();
    });
    let queryCount = 0;
    chrome.tabs.query.mockImplementation((query, callback) => callback(queryCount++ === 0
      ? [{ id: 108, title: 'First', url: 'https://example.com/first', discarded: false }]
      : [
          { id: 109, title: 'Second A', url: 'https://example.com/second-a', discarded: false },
          { id: 110, title: 'Second B', url: 'https://example.com/second-b', discarded: false }
        ]
    ));
    chrome.scripting.executeScript.mockImplementation((details, callback) => callback([
      { result: { success: true, count: 0, staleBytes: 10 } }
    ]));
    const { onMessage } = executeBackgroundJs();
    deferReads = true;

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();
    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    cacheReads.pop()();
    historyReads.pop()();
    await Promise.resolve();
    await Promise.resolve();
    cacheReads.pop()();
    historyReads.pop()();
    await Promise.resolve();

    expect(store.cacheStats.total).toBe(30);
    expect(store.refreshHistory.map(entry => entry.totalTabs)).toEqual([2, 1]);
  });

  test('includes the operation generation in worker state and broadcasts', async () => {
    let reloadCallback;
    const workerStart = new Date('2026-10-15T09:00:00.000Z').getTime();
    jest.setSystemTime(workerStart);
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 111, title: 'Generation', url: 'https://example.com/generation', discarded: false }
    ]));
    chrome.tabs.reload.mockImplementation((tabId, options, callback) => {
      reloadCallback = callback;
    });
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(0);
    const statusResponse = jest.fn();
    onMessage({ action: 'getOperationStatus' }, popupPage, statusResponse);

    expect(statusResponse).toHaveBeenCalledWith(expect.objectContaining({ generation: workerStart + 1 }));
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'refreshStarted',
      generation: workerStart + 1
    }));

    reloadCallback();
    await jest.runAllTimersAsync();

    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'refreshProgress',
      generation: workerStart + 1
    }));
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'refreshComplete',
      generation: workerStart + 1
    }));
  });

  test('cancels immediately and accepts a replacement refresh on the next tick', async () => {
    const firstTabs = Array.from({ length: 6 }, (_, index) => ({
      id: 50 + index,
      title: `First ${index}`,
      url: `https://example.com/${index}`,
      discarded: false
    }));
    let queryCount = 0;
    chrome.tabs.query.mockImplementation((query, callback) => callback(queryCount++ === 0
      ? firstTabs
      : [{ id: 59, title: 'Replacement', url: 'https://example.com/replacement', discarded: false }]
    ));
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(400);
    expect(chrome.tabs.reload).toHaveBeenCalledTimes(5);

    const cancelResponse = jest.fn();
    onMessage({ action: 'cancelOperation' }, popupPage, cancelResponse);
    await Promise.resolve();
    const secondStartResponse = jest.fn();
    onMessage({ action: 'startRefresh' }, popupPage, secondStartResponse);
    await jest.runAllTimersAsync();

    expect(cancelResponse).toHaveBeenCalledWith({ success: true });
    expect(secondStartResponse).toHaveBeenCalledWith({ success: true });
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'refreshComplete',
      details: expect.objectContaining({ cancelled: true })
    }));
    expect(chrome.tabs.reload.mock.calls.map(([tabId]) => tabId)).toEqual([50, 51, 52, 53, 54, 59]);
  });

  test('does not let an obsolete retry timer record a failure', async () => {
    chrome.permissions.contains.mockResolvedValue(false);
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 60, title: 'Retry', url: 'https://example.com/retry', discarded: false }
    ]));
    chrome.tabs.reload.mockImplementation((tabId, options, callback) => {
      setRuntimeLastError({ message: 'Retry failed' });
      callback();
      setRuntimeLastError(undefined);
    });
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(0);
    onMessage({ action: 'cancelOperation' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    expect(chrome.tabs.reload).toHaveBeenCalledTimes(1);
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({
      action: 'tabFailed', tabId: 60
    }));
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'refreshComplete',
      details: expect.objectContaining({ failedCount: 0, cancelled: true }),
      failedTabs: []
    }));
  });

  test('stores only tab ids in the run state it writes after every tab', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([1, 2, 3].map(id => (
      { id: 500 + id, title: `Tab ${id}`, url: `https://example.com/${id}`, favIconUrl: `https://example.com/${id}.ico`, discarded: false }
    ))));
    chrome.tabs.reload.mockImplementation((tabId, options, callback) => {
      if (tabId === 502) setRuntimeLastError({ message: 'Reload failed' });
      callback();
      setRuntimeLastError(undefined);
    });
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(3000);

    const states = chrome.storage.session.set.mock.calls
      .map(([value]) => value.refreshOperationState)
      .filter(Boolean);
    expect(states.length).toBeGreaterThan(1);
    for (const state of states) {
      for (const tab of [...state.currentTabs, ...state.failedTabDetails]) expect(Object.keys(tab)).toEqual(['id']);
    }
    expect(states.at(-1).failedTabDetails).toEqual([{ id: 502 }]);
  });

  test('records an interrupted run in history instead of resuming it', async () => {
    sessionStore.refreshOperationState = {
      active: true,
      currentTabs: [
        { id: 70, title: 'Done', url: 'https://example.com/done', discarded: false },
        { id: 71, title: 'Next', url: 'https://example.com/next', discarded: false },
        { id: 72, title: 'Last', url: 'https://example.com/last', discarded: false }
      ],
      processedTabs: 1,
      refreshedTabs: 1,
      failedTabDetails: [],
      skippedTabIds: [],
      tabStatuses: { 70: 'success', 71: 'pending', 72: 'pending' },
      cancelled: false,
      staleBytes: 10,
      startTime: '2026-08-27T09:00:00.000Z'
    };

    executeBackgroundJs();
    await jest.runAllTimersAsync();

    expect(chrome.tabs.reload).not.toHaveBeenCalled();
    expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: '' });
    const historyWrite = savedHistories().at(-1);
    expect(historyWrite[0]).toEqual(expect.objectContaining({
      totalTabs: 3,
      successfulTabs: 1,
      failedCount: 0,
      cancelled: false,
      interrupted: true
    }));
    expect(sessionStore.refreshOperationState).toEqual(expect.objectContaining({
      active: false,
      interrupted: true,
      processedTabs: 1,
      totalTabs: 3
    }));
    expect(chrome.storage.session.remove.mock.invocationCallOrder[0])
      .toBeLessThan(chrome.storage.session.set.mock.invocationCallOrder.at(-1));
  });

  test('records a cancelled run left unfinished by a stopped worker as cancelled', async () => {
    sessionStore.refreshOperationState = {
      active: true,
      currentTabs: [{ id: 73, title: 'One', url: 'https://example.com/one' }],
      processedTabs: 0,
      refreshedTabs: 0,
      cancelled: true
    };

    executeBackgroundJs();
    await jest.runAllTimersAsync();

    const historyWrite = savedHistories().at(-1);
    expect(historyWrite[0]).toEqual(expect.objectContaining({ cancelled: true }));
    expect(historyWrite[0].interrupted).toBeUndefined();
    expect(sessionStore.refreshOperationState).toBeUndefined();
  });

  test('reports an interrupted run to one popup and then forgets it', () => {
    sessionStore.refreshOperationState = {
      active: false,
      interrupted: true,
      progress: 33,
      totalTabs: 3,
      processedTabs: 1
    };
    const { onMessage } = executeBackgroundJs();
    const firstResponse = jest.fn();
    const secondResponse = jest.fn();

    onMessage({ action: 'getOperationStatus' }, popupPage, firstResponse);
    onMessage({ action: 'getOperationStatus' }, popupPage, secondResponse);

    expect(firstResponse).toHaveBeenCalledWith(expect.objectContaining({ interrupted: true, progress: 33 }));
    expect(secondResponse).toHaveBeenCalledWith(expect.objectContaining({ active: false, interrupted: false }));
    expect(sessionStore.refreshOperationState).toBeUndefined();
  });

  test('a status read that a new run overtakes answers with that run and keeps its stored state', async () => {
    sessionStore.refreshOperationState = { active: false, interrupted: true, totalTabs: 3, processedTabs: 1 };
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 113, title: 'New', url: 'https://example.com/new', discarded: false }
    ]));
    chrome.tabs.reload.mockImplementation(() => {});
    const { onMessage } = executeBackgroundJs();
    // Chrome answers the read from the state at the moment it was issued.
    const pendingReads = [];
    chrome.storage.session.get.mockImplementation((keys, callback) => {
      const snapshot = { refreshOperationState: sessionStore.refreshOperationState };
      pendingReads.push(() => callback(snapshot));
    });
    const status = jest.fn();

    onMessage({ action: 'getOperationStatus' }, popupPage, status);
    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(0);
    pendingReads.forEach(read => read());

    expect(status).toHaveBeenCalledWith(expect.objectContaining({ active: true, interrupted: false }));
    expect(sessionStore.refreshOperationState).toEqual(expect.objectContaining({ active: true }));
  });

  test('ignores inactive session state and safely reconciles malformed active state', async () => {
    chrome.storage.session.get.mockImplementation((keys, callback) => callback({
      refreshOperationState: { active: false, currentTabs: [] }
    }));

    expect(() => executeBackgroundJs()).not.toThrow();
    expect(chrome.tabs.reload).not.toHaveBeenCalled();
    expect(chrome.storage.session.set).not.toHaveBeenCalled();

    chrome.storage.session.set.mockClear();
    chrome.storage.session.remove.mockClear();
    chrome.storage.local.set.mockClear();
    chrome.storage.session.get.mockImplementation((keys, callback) => callback({
      refreshOperationState: {
        active: true,
        currentTabs: 'not an array',
        processedTabs: 'not a number',
        refreshedTabs: Infinity,
        failedTabDetails: {},
        skippedTabIds: 'not an array',
        tabStatuses: [],
        staleBytes: 'not a number',
        startTime: 'not a date'
      }
    }));

    expect(() => executeBackgroundJs()).not.toThrow();
    await jest.runAllTimersAsync();

    expect(chrome.tabs.reload).not.toHaveBeenCalled();
    expect(chrome.storage.session.set).toHaveBeenCalledWith({
      refreshOperationState: expect.objectContaining({ active: false, interrupted: true })
    }, expect.any(Function));
  });

  test('filters malformed tab records before recording an interrupted operation', async () => {
    chrome.storage.session.get.mockImplementation((keys, callback) => callback({
      refreshOperationState: {
        active: true,
        currentTabs: [
          null,
          { id: 'bad', title: 'Bad id' },
          { id: 112, title: 'Valid', url: 'https://example.com/valid', discarded: false }
        ],
        processedTabs: 0,
        refreshedTabs: 0,
        failedTabDetails: [null],
        skippedTabIds: [null, 'bad', 999],
        tabStatuses: { 112: 'pending' },
        cancelled: false,
        startTime: '2026-08-27T09:00:00.000Z'
      }
    }));

    executeBackgroundJs();
    await jest.runAllTimersAsync();

    expect(chrome.tabs.reload).not.toHaveBeenCalled();
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'refreshComplete',
      details: expect.objectContaining({ totalTabs: 1, failedCount: 0, skippedCount: 1 }),
      failedTabs: []
    }));
  });

  test('normalizes a stored operation before returning it to the popup', () => {
    const storedState = {
      active: false,
      interrupted: true,
      progress: 20,
      currentTabs: 'bad',
      tabStatuses: [],
      failedTabDetails: {}
    };
    chrome.storage.session.get.mockImplementation((keys, callback) => callback({
      refreshOperationState: storedState
    }));
    const { onMessage } = executeBackgroundJs();
    const sendResponse = jest.fn();

    onMessage({ action: 'getOperationStatus' }, popupPage, sendResponse);

    expect(sendResponse).toHaveBeenCalledWith({
      ...storedState,
      currentTabs: [],
      tabStatuses: {},
      failedTabDetails: []
    });
  });

  test('drops tab records when reconciling an interrupted operation', async () => {
    chrome.storage.session.get.mockImplementation((keys, callback) => callback({
      refreshOperationState: {
        active: true,
        currentTabs: [
          { id: 115, title: 'Private title', url: 'https://private.example', favIconUrl: 'https://private.example/icon' },
          { id: 116, title: 'Pending', url: 'https://example.com/pending' }
        ],
        processedTabs: 1,
        refreshedTabs: 0,
        failedTabDetails: [{ id: 115, title: 'Private title', error: 'Failed' }],
        skippedTabIds: [116],
        tabStatuses: { 115: 'error', 116: 'skipped' },
        cancelled: false,
        startTime: '2026-08-27T09:00:00.000Z'
      }
    }));

    executeBackgroundJs();
    await jest.runAllTimersAsync();

    const interruptedRecord = chrome.storage.session.set.mock.calls
      .map(([value]) => value.refreshOperationState)
      .find(state => state?.interrupted === true);
    expect(interruptedRecord).toEqual({
      active: false,
      interrupted: true,
      totalTabs: 2,
      processedTabs: 1,
      refreshedTabs: 0,
      failedTabs: 1,
      skippedTabs: 1,
      singleTab: false,
      incognito: false
    });
  });

  describe('a worker woken while a stopped run is still stored as active', () => {
    let pendingReads;

    // Chrome answers storage reads in the order they were issued, each from the
    // state at that point, and only after the current task ends.
    beforeEach(() => {
      pendingReads = [];
      chrome.storage.session.get.mockImplementation((keys, callback) => {
        const snapshot = Object.fromEntries(keys
          .filter(key => Object.hasOwn(sessionStore, key))
          .map(key => [key, sessionStore[key]]));
        pendingReads.push(() => callback(snapshot));
      });
      sessionStore.refreshOperationState = {
        active: true,
        generation: 5,
        currentTabs: [70, 71, 72].map(id => ({ id, title: `Tab ${id}`, url: `https://example.com/${id}` })),
        processedTabs: 1,
        refreshedTabs: 1,
        failedTabDetails: [],
        skippedTabIds: [],
        tabStatuses: { 70: 'success', 71: 'pending', 72: 'pending' },
        cancelled: false,
        staleBytes: 0,
        startTime: '2026-10-15T09:00:00.000Z'
      };
    });

    async function answerReads() {
      for (let round = 0; round < 20; round++) {
        while (pendingReads.length) pendingReads.shift()();
        await jest.advanceTimersByTimeAsync(0);
      }
    }

    test('answers the waking status request with the interruption, not a live run', async () => {
      const { onMessage } = executeBackgroundJs();
      const respond = jest.fn();

      onMessage({ action: 'getOperationStatus' }, popupPage, respond);
      await answerReads();

      expect(respond).toHaveBeenCalledTimes(1);
      expect(respond).toHaveBeenCalledWith(expect.objectContaining({ active: false, interrupted: true, processedTabs: 1 }));
      expect(sessionStore.refreshOperationState).toBeUndefined();
    });

    test('records the stopped run in history before a waking refresh request claims the worker', async () => {
      chrome.tabs.query.mockImplementation((query, callback) => callback([
        { id: 9, title: 'New', url: 'https://example.com/new', discarded: false }
      ]));
      const { onMessage } = executeBackgroundJs();

      onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
      await answerReads();
      await jest.runAllTimersAsync();
      await answerReads();

      const savedEntries = chrome.storage.local.set.mock.calls
        .map(([value]) => value.refreshHistory?.[0])
        .filter(Boolean);
      expect(savedEntries).toEqual([
        expect.objectContaining({ totalTabs: 3, successfulTabs: 1, interrupted: true }),
        expect.objectContaining({ totalTabs: 1, successfulTabs: 1 })
      ]);
      expect(chrome.tabs.reload.mock.calls.map(([tabId]) => tabId)).toEqual([9]);
    });

    test.each([
      ['a window of the same kind', false, true],
      ['a window of the other kind', true, false]
    ])('a cancel from %s while the worker wakes records the stopped run as cancelled only for that kind', async (_case, incognito, cancelled) => {
      const { onMessage } = executeBackgroundJs();
      const respond = jest.fn();

      onMessage({ action: 'cancelOperation', incognito }, popupPage, respond);
      await answerReads();

      expect(respond).toHaveBeenCalledWith({ success: cancelled });
      const entry = chrome.storage.local.set.mock.calls
        .map(([value]) => value.refreshHistory?.[0])
        .find(Boolean);
      expect(entry.cancelled).toBe(cancelled);
      expect(entry.interrupted).toBe(cancelled ? undefined : true);
    });
  });

  test('marks the completion message of an interrupted run as interrupted', async () => {
    sessionStore.refreshOperationState = {
      active: true,
      currentTabs: [{ id: 74, title: 'One', url: 'https://example.com/one' }],
      processedTabs: 0,
      refreshedTabs: 0,
      cancelled: false
    };

    executeBackgroundJs();
    await jest.runAllTimersAsync();

    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'refreshComplete',
      details: expect.objectContaining({ interrupted: true, cancelled: false })
    }));
  });

  test('does not attribute a late script result to the replacement refresh', async () => {
    let firstCaptureCallback;
    let secondReloadCallback;
    let queryCount = 0;
    chrome.tabs.query.mockImplementation((query, callback) => callback(queryCount++ === 0
      ? [{ id: 90, title: 'Old capture', url: 'https://example.com/old-capture', discarded: false }]
      : [{ id: 91, title: 'New capture', url: 'https://example.com/new-capture', discarded: false }]
    ));
    chrome.scripting.executeScript.mockImplementation((details, callback) => {
      if (details.target.tabId === 90) {
        firstCaptureCallback = callback;
        return;
      }
      callback([{ result: { success: true, count: 0, staleBytes: 5 } }]);
    });
    chrome.tabs.reload.mockImplementation((tabId, options, callback) => {
      if (tabId === 91) {
        secondReloadCallback = callback;
        return;
      }
      callback();
    });
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(0);
    onMessage({ action: 'cancelOperation' }, popupPage, jest.fn());
    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(0);
    expect(firstCaptureCallback).toEqual(expect.any(Function));
    expect(secondReloadCallback).toEqual(expect.any(Function));

    firstCaptureCallback([{ result: { success: true, count: 0, staleBytes: 1000 } }]);
    secondReloadCallback();
    await jest.runAllTimersAsync();

    const cacheWrites = chrome.storage.local.set.mock.calls
      .map(([value]) => value.cacheStats)
      .filter(Boolean);
    expect(cacheWrites.at(-1)).toEqual(expect.objectContaining({ lastRun: 5, total: 5 }));
  });

  test('supports cancellation from the popup', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 5, title: 'Normal', url: 'https://example.com', discarded: false }
    ]));
    const { onMessage } = executeBackgroundJs();
    const cancelResponse = jest.fn();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    onMessage({ action: 'cancelOperation' }, popupPage, cancelResponse);
    await jest.runAllTimersAsync();

    expect(cancelResponse).toHaveBeenCalledWith({ success: true });
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'refreshComplete',
      details: expect.objectContaining({ cancelled: true })
    }));
  });

  test('starts each worker lifetime above the generations the previous worker used', async () => {
    jest.setSystemTime(new Date('2026-10-15T09:00:00.000Z'));
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 130, title: 'One', url: 'https://example.com/one', discarded: false }
    ]));
    const startedGenerations = () => sent('refreshStarted').map(message => message.generation);

    let { onMessage } = executeBackgroundJs();
    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();
    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();
    // Chrome stops an idle worker after about 30 seconds; the next event starts a new one.
    jest.advanceTimersByTime(30000);
    ({ onMessage } = executeBackgroundJs());
    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    const [first, second, third] = startedGenerations();
    expect(second).toBeGreaterThan(first);
    expect(third).toBeGreaterThan(second);
  });

  test('refreshes only tabs whose incognito mode matches the window that asked', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 131, incognito: false, title: 'Normal', url: 'https://example.com/normal', discarded: false },
      { id: 132, incognito: true, title: 'Private', url: 'https://example.com/private', discarded: false }
    ]));
    const { onMessage } = executeBackgroundJs();
    const startedTabIds = () => sent('refreshStarted').at(-1).tabs.map(tab => tab.id);

    onMessage({ action: 'startRefresh', incognito: false }, popupPage, jest.fn());
    await jest.runAllTimersAsync();
    expect(chrome.tabs.reload.mock.calls.map(([tabId]) => tabId)).toEqual([131]);
    expect(startedTabIds()).toEqual([131]);

    chrome.tabs.reload.mockClear();
    onMessage({ action: 'startRefresh', incognito: true }, popupPage, jest.fn());
    await jest.runAllTimersAsync();
    expect(chrome.tabs.reload.mock.calls.map(([tabId]) => tabId)).toEqual([132]);
    expect(startedTabIds()).toEqual([132]);
  });

  test('answers only this extension\'s own pages', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 134, title: 'Page', url: 'https://example.com/page', discarded: false }
    ]));
    const { onMessage } = executeBackgroundJs();
    const injectedIntoPage = { id: 'test-extension-id', url: 'https://example.com/page', tab: { id: 134 } };
    const otherExtension = { id: 'other-extension-id', url: 'chrome-extension://other-extension-id/popup.html' };

    for (const sender of [injectedIntoPage, otherExtension]) {
      const respond = jest.fn();
      expect(onMessage({ action: 'startRefresh' }, sender, respond)).toBeUndefined();
      expect(onMessage({ action: 'getOperationStatus' }, sender, respond)).toBeUndefined();
      expect(respond).not.toHaveBeenCalled();
    }
    expect(chrome.tabs.query).not.toHaveBeenCalled();

    const popupInTab = { ...popupPage, tab: { id: 135 } };
    const started = jest.fn();
    onMessage({ action: 'startRefresh' }, popupInTab, started);
    await jest.runAllTimersAsync();
    expect(started).toHaveBeenCalledWith({ success: true });
  });

  test('keeps a run out of the status and cancel answers for a window of the other kind', async () => {
    chrome.scripting.executeScript.mockImplementation(() => {});
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 131, incognito: false, title: 'Normal', url: 'https://example.com/normal', discarded: false },
      { id: 132, incognito: true, title: 'Private statement', url: 'https://bank.example/private', discarded: false }
    ]));
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh', incognito: true }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(0);

    const normalStatus = jest.fn();
    onMessage({ action: 'getOperationStatus', incognito: false }, popupPage, normalStatus);
    expect(normalStatus).toHaveBeenCalledWith({ active: false });

    const normalCancel = jest.fn();
    onMessage({ action: 'cancelOperation', incognito: false }, popupPage, normalCancel);
    expect(normalCancel).toHaveBeenCalledWith(expect.objectContaining({ success: false }));

    const privateStatus = jest.fn();
    onMessage({ action: 'getOperationStatus', incognito: true }, popupPage, privateStatus);
    expect(privateStatus).toHaveBeenCalledWith(expect.objectContaining({
      active: true,
      currentTabs: [expect.objectContaining({ id: 132 })]
    }));
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'refreshStarted', incognito: true
    }));

    const privateCancel = jest.fn();
    onMessage({ action: 'cancelOperation', incognito: true }, popupPage, privateCancel);
    await jest.runAllTimersAsync();
    expect(privateCancel).toHaveBeenCalledWith({ success: true });
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'refreshComplete', incognito: true
    }));
  });

  test('reports an interrupted incognito run only to an incognito window', async () => {
    sessionStore.refreshOperationState = {
      active: true,
      incognito: true,
      currentTabs: [{ id: 133, incognito: true, title: 'Private', url: 'https://example.com/private' }],
      processedTabs: 0,
      refreshedTabs: 0,
      cancelled: false
    };
    const { onMessage } = executeBackgroundJs();
    await jest.runAllTimersAsync();

    const normalStatus = jest.fn();
    onMessage({ action: 'getOperationStatus', incognito: false }, popupPage, normalStatus);
    const privateStatus = jest.fn();
    onMessage({ action: 'getOperationStatus', incognito: true }, popupPage, privateStatus);

    expect(normalStatus).toHaveBeenCalledWith({ active: false });
    expect(privateStatus).toHaveBeenCalledWith(expect.objectContaining({ interrupted: true, incognito: true }));
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'refreshComplete', incognito: true
    }));
  });

  test('keeps an incognito run out of history and statistics', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 136, incognito: false, title: 'Normal', url: 'https://example.com/normal', discarded: false },
      { id: 137, incognito: true, title: 'Private', url: 'https://example.com/private', discarded: false }
    ]));
    chrome.scripting.executeScript.mockImplementation((details, callback) => callback?.([
      { result: { count: 0, staleBytes: 500 } }
    ]));
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh', incognito: true }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    expect(chrome.tabs.reload.mock.calls.map(([tabId]) => tabId)).toEqual([137]);
    expect(chrome.storage.local.set).not.toHaveBeenCalled();
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'refreshComplete',
      incognito: true,
      details: expect.objectContaining({ successfulTabs: 1, staleBytes: 500 })
    }));
    expect(chrome.action.setBadgeText).toHaveBeenCalledWith({ text: '\u2713' });

    onMessage({ action: 'startRefresh', incognito: false }, popupPage, jest.fn());
    await jest.runAllTimersAsync();
    expect(chrome.storage.local.set).toHaveBeenCalledWith(
      expect.objectContaining({ refreshHistory: [expect.objectContaining({ totalTabs: 1 })] }),
      expect.any(Function)
    );
  });

  test('keeps an interrupted incognito run out of history and statistics', async () => {
    sessionStore.refreshOperationState = {
      active: true,
      incognito: true,
      currentTabs: [{ id: 138, incognito: true, title: 'Private', url: 'https://example.com/private' }],
      processedTabs: 1,
      refreshedTabs: 1,
      staleBytes: 50,
      cancelled: false
    };

    executeBackgroundJs();
    await jest.runAllTimersAsync();

    expect(chrome.storage.local.set).not.toHaveBeenCalled();
    expect(sessionStore.refreshOperationState).toEqual(expect.objectContaining({ interrupted: true, incognito: true }));
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'refreshComplete', incognito: true, details: expect.objectContaining({ interrupted: true })
    }));
  });

  test('skips a tab that does not answer in three seconds unless refreshed on its own', async () => {
    let lateCaptureCallback;
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 133, title: 'Hung', url: 'https://example.com/hung', discarded: false },
      { id: 134, title: 'Next', url: 'https://example.com/next', discarded: false }
    ]));
    chrome.scripting.executeScript.mockImplementation((details, callback) => {
      if (details.target.tabId === 133) {
        lateCaptureCallback = callback;
        return;
      }
      callback([{ result: { success: true, count: 0, staleBytes: 0 } }]);
    });
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(2999);
    expect(chrome.tabs.reload).not.toHaveBeenCalled();
    expect(sent('tabSkipped')).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(1);
    expect(chrome.tabs.reload).not.toHaveBeenCalled();
    expect(sent('tabSkipped')).toEqual([{ action: 'tabSkipped', tabId: 133 }]);

    lateCaptureCallback([{ result: { success: true, count: 1, staleBytes: 5 } }]);
    await jest.runAllTimersAsync();

    expect(chrome.tabs.reload.mock.calls.map(([tabId]) => tabId)).toEqual([134]);
    const completion = sent('refreshComplete')[0];
    expect(completion.details).toMatchObject({
      successfulTabs: 1, skippedCount: 1, unsavedCount: 0, failedCount: 0, staleBytes: 0
    });

    onMessage({ action: 'startRefresh', tabId: 133 }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(3000);
    expect(chrome.tabs.reload).toHaveBeenCalledWith(133, { bypassCache: true }, expect.any(Function));
  });

  test.each([
    ['ran but gave no answer', [], [{ result: null }], undefined],
    ['came back empty', [], [], undefined],
    ['could not run on the page', [143], undefined, { message: 'Frame with ID 0 is showing error page' }]
  ])('when the text check %s, a run over every tab reloads %j', async (_case, reloaded, results, error) => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 143, title: 'Page', url: 'https://example.com/page', discarded: false }
    ]));
    chrome.scripting.executeScript.mockImplementation((details, callback) => {
      setRuntimeLastError(error);
      callback(results);
      setRuntimeLastError(undefined);
    });
    chrome.tabs.reload.mockImplementation((tabId, options, callback) => {
      setRuntimeLastError(undefined);
      callback();
    });
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();
    expect(chrome.tabs.reload.mock.calls.map(([tabId]) => tabId)).toEqual(reloaded);
    expect(sent('refreshComplete')[0].details).toMatchObject({ skippedCount: 1 - reloaded.length, unsavedCount: 0 });

    chrome.tabs.reload.mockClear();
    onMessage({ action: 'startRefresh', tabId: 143 }, popupPage, jest.fn());
    await jest.runAllTimersAsync();
    expect(chrome.tabs.reload).toHaveBeenCalledTimes(1);
  });

  test('records a tab whose reload never answers as timed out and moves on', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 133, title: 'Hung', url: 'https://example.com/hung', discarded: false },
      { id: 134, title: 'Next', url: 'https://example.com/next', discarded: false }
    ]));
    chrome.scripting.executeScript.mockImplementation((details, callback) => {
      callback([{ result: { success: true, count: 0, staleBytes: 0 } }]);
    });
    chrome.tabs.reload.mockImplementation((tabId, options, callback) => {
      if (tabId !== 133) callback();
    });
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    expect(chrome.tabs.reload.mock.calls.map(([tabId]) => tabId)).toEqual([133, 134]);
    const completion = sent('refreshComplete')[0];
    expect(completion.details).toEqual(expect.objectContaining({ failedCount: 1, successfulTabs: 1 }));
  });

  test('reloads the tab under the popup last', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 150, title: 'Active', url: 'https://example.com/active', discarded: true },
      { id: 151, title: 'Two', url: 'https://example.com/two', discarded: true },
      { id: 152, title: 'Three', url: 'https://example.com/three', discarded: true }
    ]));
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh', incognito: false, activeTabId: 150 }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    expect(chrome.tabs.reload.mock.calls.map(([tabId]) => tabId)).toEqual([151, 152, 150]);
  });

  test.each([
    ['a clean run', [], '\u2713', '#15964a'],
    ['a run with a failure', ['fail'], '!', '#c62828']
  ])('shows the result of %s on the toolbar badge for a few seconds', async (_case, failures, text, color) => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 160, title: 'One', url: 'https://example.com/one', discarded: true }
    ]));
    chrome.tabs.reload.mockImplementation((tabId, options, callback) => {
      if (failures.length) setRuntimeLastError({ message: 'Reload failed' });
      callback();
      setRuntimeLastError(undefined);
    });
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(3000);

    expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text });
    expect(chrome.action.setBadgeBackgroundColor).toHaveBeenLastCalledWith({ color });
    await jest.advanceTimersByTimeAsync(4000);
    expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: '' });
  });

  test('clears the badge right after a cancelled run, even when tabs had reloaded', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 170, title: 'One', url: 'https://example.com/one', discarded: true },
      { id: 171, title: 'Two', url: 'https://example.com/two', discarded: true }
    ]));
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(0);
    expect(chrome.tabs.reload).toHaveBeenCalledTimes(1);
    onMessage({ action: 'cancelOperation' }, popupPage, jest.fn());
    await jest.advanceTimersByTimeAsync(100);

    expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: '' });
  });

  test('shows the percentage of processed tabs on the badge while a run is going', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([1, 2, 3].map(id => (
      { id: 172 + id, title: `Tab ${id}`, url: `https://example.com/${id}`, discarded: false }
    ))));
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    const texts = chrome.action.setBadgeText.mock.calls.map(([{ text }]) => text);
    expect(texts.filter(text => text.endsWith('%'))).toEqual(['0%', '33%', '66%', '100%']);
  });

  test('refreshes only the requested tab through the shared run path', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 140, title: 'Other', url: 'https://example.com/other', discarded: false },
      { id: 141, title: 'Active', url: 'https://example.com/active', discarded: false }
    ]));
    chrome.scripting.executeScript.mockImplementation((details, callback) => {
      callback([{ result: { success: true, count: 0, staleBytes: 7 } }]);
    });
    const { onMessage } = executeBackgroundJs();
    const sendResponse = jest.fn();

    onMessage({ action: 'startRefresh', incognito: false, tabId: 141 }, popupPage, sendResponse);
    const concurrent = jest.fn();
    onMessage({ action: 'startRefresh', incognito: false }, popupPage, concurrent);
    await jest.runAllTimersAsync();

    expect(sendResponse).toHaveBeenCalledWith({ success: true });
    expect(concurrent).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
    expect(chrome.tabs.reload.mock.calls.map(([tabId]) => tabId)).toEqual([141]);
    const messages = chrome.runtime.sendMessage.mock.calls.map(([message]) => message);
    expect(messages.find(message => message.action === 'refreshStarted'))
      .toEqual(expect.objectContaining({ singleTab: true, tabs: [expect.objectContaining({ id: 141 })] }));
    expect(messages.find(message => message.action === 'refreshComplete').details)
      .toEqual(expect.objectContaining({ singleTab: true, totalTabs: 1, successfulTabs: 1, staleBytes: 7 }));
    const historyWrite = savedHistories()[0];
    expect(historyWrite[0]).toEqual(expect.objectContaining({ singleTab: true, totalTabs: 1 }));
  });

  test('retries only the listed tabs, keeps the popup tab last, and keeps failed tab ids for this browser session', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 190, title: 'Active', url: 'https://example.com/active', discarded: true },
      { id: 191, title: 'Fine', url: 'https://example.com/fine', discarded: true },
      { id: 192, title: 'Broken', url: 'https://example.com/broken', discarded: true }
    ]));
    chrome.tabs.reload.mockImplementation((tabId, options, callback) => {
      if (tabId === 192) setRuntimeLastError({ message: 'Reload failed' });
      callback();
      setRuntimeLastError(undefined);
    });
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh', incognito: false, activeTabId: 190, tabIds: [190, 192] }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    expect([...new Set(chrome.tabs.reload.mock.calls.map(([tabId]) => tabId))]).toEqual([192, 190]);
    const historyWrite = savedHistories()[0];
    expect(historyWrite[0]).toEqual(expect.objectContaining({ totalTabs: 2, failedCount: 1 }));
    // Tab ids belong to one browser session, so they stay out of the stored history.
    expect(historyWrite[0].failedTabIds).toBeUndefined();
    expect(sessionStore.retryTabIds).toEqual([192]);
    // Written before the completion broadcast, so a popup that reloads on it sees the list.
    const retryWrite = chrome.storage.session.set.mock.calls.findIndex(([value]) => value.retryTabIds);
    const completion = chrome.runtime.sendMessage.mock.calls.findIndex(([message]) => message.action === 'refreshComplete');
    expect(chrome.storage.session.set.mock.invocationCallOrder[retryWrite])
      .toBeLessThan(chrome.runtime.sendMessage.mock.invocationCallOrder[completion]);

    chrome.tabs.reload.mockImplementation((tabId, options, callback) => callback());
    onMessage({ action: 'startRefresh', incognito: false, tabIds: [192] }, popupPage, jest.fn());
    await jest.runAllTimersAsync();
    expect(sessionStore.retryTabIds).toEqual([]);
  });

  test('reloads tabs 75 ms apart within a batch and 250 ms apart between batches, and finishes with the last one', async () => {
    chrome.permissions.contains.mockResolvedValue(false);
    chrome.tabs.query.mockImplementation((query, callback) => callback(Array.from({ length: 7 }, (_, index) => (
      { id: 200 + index, title: `Tab ${index}`, url: `https://example.com/${index}`, discarded: false }
    ))));
    const reloadedAt = [];
    chrome.tabs.reload.mockImplementation((tabId, options, callback) => {
      reloadedAt.push(Date.now());
      callback();
    });
    let completedAt;
    chrome.runtime.sendMessage.mockImplementation(message => {
      if (message.action === 'refreshComplete') completedAt = Date.now();
      return Promise.resolve({});
    });
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    expect(reloadedAt.slice(1).map((time, index) => time - reloadedAt[index])).toEqual([75, 75, 75, 75, 250, 75]);
    expect(completedAt).toBe(reloadedAt.at(-1));
  });

  test('a run past 50 tabs keeps the same pace as one of 50', async () => {
    const tabsOf = count => Array.from({ length: count }, (_, index) => (
      { id: 300 + index, title: `Tab ${index}`, url: `https://example.com/${index}`, discarded: true }
    ));
    const runTime = async count => {
      chrome.tabs.query.mockImplementation((query, callback) => callback(tabsOf(count)));
      const { onMessage } = executeBackgroundJs();
      const started = Date.now();
      onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
      await jest.runAllTimersAsync();
      const complete = sent('refreshComplete');
      expect(complete.at(-1).details.successfulTabs).toBe(count);
      return Date.now() - started;
    };

    const fifty = await runTime(50);
    const fiftyOne = await runTime(51);
    expect(fiftyOne).toBeLessThan(fifty * 1.2);
  });

  test('counts stale bytes once per tab when a reload is retried', async () => {
    let reloadAttempts = 0;
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 135, title: 'Flaky', url: 'https://example.com/flaky', discarded: false }
    ]));
    chrome.scripting.executeScript.mockImplementation((details, callback) => {
      callback([{ result: { success: true, count: 0, staleBytes: 5 } }]);
    });
    chrome.tabs.reload.mockImplementation((tabId, options, callback) => {
      if (reloadAttempts++ === 0) setRuntimeLastError({ message: 'Reload failed' });
      callback();
      setRuntimeLastError(undefined);
    });
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    expect(reloadAttempts).toBe(2);
    const completion = sent('refreshComplete')[0];
    expect(completion.details).toEqual(expect.objectContaining({ successfulTabs: 1, staleBytes: 5 }));
  });

  test.each([
    ['rejected on every attempt', (tabId, options, callback) => {
      setRuntimeLastError({ message: 'Reload failed' });
      callback();
      setRuntimeLastError(undefined);
    }],
    ['never answered', () => {}]
  ])('a tab whose reload was %s adds none of its measured bytes', async (_case, reload) => {
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 142, title: 'Measured', url: 'https://example.com/measured', discarded: false }
    ]));
    chrome.scripting.executeScript.mockImplementation((details, callback) => {
      callback([{ result: { count: 0, staleBytes: 5000 } }]);
    });
    chrome.tabs.reload.mockImplementation(reload);
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    expect(sent('refreshComplete')[0].details).toEqual(expect.objectContaining({ failedCount: 1, staleBytes: 0 }));
  });

  test('records a run cancelled during the permission lookup without the previous run\'s counts', async () => {
    const cacheWrites = [];
    let resolveSecondPermission;
    let permissionCalls = 0;
    chrome.permissions.contains.mockImplementation(() => (permissionCalls++ === 0
      ? Promise.resolve(true)
      : new Promise(resolve => { resolveSecondPermission = resolve; })));
    const localStore = { refreshHistory: [] };
    chrome.storage.local.get.mockImplementation((keys, callback) => callback({ ...localStore }));
    chrome.storage.local.set.mockImplementation((data, callback) => {
      Object.assign(localStore, data);
      if (data.cacheStats) cacheWrites.push(data.cacheStats);
      callback?.();
    });
    let queryCount = 0;
    chrome.tabs.query.mockImplementation((query, callback) => callback(queryCount++ === 0
      ? [{ id: 136, title: 'First', url: 'https://example.com/first', discarded: false }]
      : [
        { id: 137, title: 'Second', url: 'https://example.com/second', discarded: false },
        { id: 138, title: 'Third', url: 'https://example.com/third', discarded: false }
      ]));
    chrome.scripting.executeScript.mockImplementation((details, callback) => {
      callback([{ result: { success: true, count: 0, staleBytes: 10 } }]);
    });
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();
    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await Promise.resolve();
    expect(resolveSecondPermission).toEqual(expect.any(Function));
    onMessage({ action: 'cancelOperation' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    const completions = sent('refreshComplete');
    expect(completions.at(-1).details).toEqual(expect.objectContaining({
      cancelled: true,
      successfulTabs: 0,
      staleBytes: 0
    }));
    expect(cacheWrites.at(-1)).toEqual(expect.objectContaining({ lastRun: 0, total: 10 }));
  });

  test('keeps finishing runs when stored history is not a list', async () => {
    chrome.storage.local.get.mockImplementation((keys, callback) => callback({
      refreshHistory: { bad: true }
    }));
    chrome.tabs.query.mockImplementation((query, callback) => callback([
      { id: 139, title: 'One', url: 'https://example.com/one', discarded: false }
    ]));
    const { onMessage } = executeBackgroundJs();

    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();
    onMessage({ action: 'startRefresh' }, popupPage, jest.fn());
    await jest.runAllTimersAsync();

    const completions = sent('refreshComplete');
    expect(completions).toHaveLength(2);
    const historyWrite = savedHistories().at(-1);
    expect(historyWrite).toEqual([expect.objectContaining({ successfulTabs: 1 })]);
  });

  test('does not write pending media restores when a page load changes nothing', async () => {
    const { onUpdated } = executeBackgroundJs();
    chrome.storage.session.set.mockClear();

    await onUpdated(140, { status: 'complete' });
    await onUpdated(141, { status: 'complete' });

    expect(chrome.storage.session.set).not.toHaveBeenCalled();
  });
});
