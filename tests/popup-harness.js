// Loads the shipped popup.html into jsdom and runs the instrumented popup.js
// against it, so a renamed id or a missing element fails the popup tests.
const fs = require('fs');
const path = require('path');
const instrumentedSource = require('./instrumented-source');

const repositoryRoot = path.join(__dirname, '..');
const popupSource = fs.readFileSync(path.join(repositoryRoot, 'popup.js'), 'utf8');
const popupJs = instrumentedSource('popup.js');
const backgroundJs = instrumentedSource('background.js');
const popupHtml = fs.readFileSync(path.join(repositoryRoot, 'popup.html'), 'utf8');

const workerScript = { id: 'test-extension-id', url: 'chrome-extension://test-extension-id/background.js' };

function renderPopupDom() {
  const parsed = new DOMParser().parseFromString(popupHtml, 'text/html');
  parsed.querySelectorAll('script').forEach(script => script.remove());
  [...document.body.attributes].forEach(attribute => document.body.removeAttribute(attribute.name));
  [...parsed.body.attributes].forEach(attribute => {
    document.body.setAttribute(attribute.name, attribute.value);
  });
  document.body.innerHTML = parsed.body.innerHTML;
}

function executePopupJs({
  operationState = { active: false },
  history = [],
  retryTabIds,
  cacheStats,
  siteAccess = true,
  mediaAccessAsked = true,
  storage = { refreshHistory: history, cacheStats, mediaAccessAsked },
  session = { retryTabIds },
  requestAccessResult = false,
  incognito = false,
  activeTab = { id: 7, title: 'Lofi beats - YouTube', url: 'https://www.youtube.com/watch?v=abc' },
  openTabs
} = {}) {
  renderPopupDom();
  chrome.runtime.onMessage.callbackQueue = [];
  chrome.runtime.onMessage.addListener.mockImplementation(callback => {
    chrome.runtime.onMessage.callbackQueue.push(callback);
  });
  // Use the shipped worker for statistics so tests can interleave a real run
  // with a popup reset and reopen the popup against the same storage.
  let worker;
  const sendToWorker = (message, callback) => {
    if (!worker) {
      new Function('chrome', backgroundJs)(chrome);
      worker = chrome.runtime.onMessage.callbackQueue.pop();
    }
    return worker(message, { id: chrome.runtime.id, url: chrome.runtime.getURL('popup.html') }, callback);
  };
  chrome.runtime.sendMessage.mockImplementation((message, callback) => {
    if (message.action === 'getOperationStatus') callback?.(operationState);
    else if (message.action === 'startRefresh') callback?.({ success: true });
    else if (message.action === 'cancelOperation') callback?.({ success: true });
    else if (callback) sendToWorker(message, callback);
    return Promise.resolve({});
  });
  for (const [area, store] of [[chrome.storage.local, storage], [chrome.storage.session, session]]) {
    area.get.mockImplementation((keys, callback) => {
      const values = Object.fromEntries(keys.filter(key => store[key] !== undefined).map(key => [key, store[key]]));
      return callback ? callback(values) : Promise.resolve(values);
    });
    area.set.mockImplementation((values, callback) => {
      Object.assign(store, values);
      return callback ? callback() : Promise.resolve();
    });
    area.remove.mockImplementation((keys, callback) => {
      keys.forEach(key => delete store[key]);
      return callback ? callback() : Promise.resolve();
    });
  }
  chrome.tabs.query.mockImplementation(query => Promise.resolve(
    query.active || !openTabs ? (activeTab ? [activeTab] : []) : openTabs
  ));
  chrome.permissions = {
    contains: jest.fn().mockResolvedValue(siteAccess),
    request: jest.fn().mockResolvedValue(requestAccessResult)
  };
  chrome.windows = {
    getCurrent: jest.fn().mockResolvedValue({ id: 1, incognito })
  };

  new Function('document', 'window', 'chrome', popupJs)(document, window, chrome);
  // Tests speak as the worker, which Chrome names as this extension's own script.
  const listener = chrome.runtime.onMessage.callbackQueue[0];
  const onMessage = (message, sender = workerScript) => listener(message, sender);
  onMessage.storage = storage;
  onMessage.sendToWorker = sendToWorker;
  return onMessage;
}

module.exports = { executePopupJs, popupHtml, popupSource, repositoryRoot };
