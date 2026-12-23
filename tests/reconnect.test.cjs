const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

// A minimal DOM double isolates the actual card's listener lifecycle and drag
// handlers. It does not attempt to validate rendering or browser layout.
class FakeElement {
  constructor() {
    this.listeners = new Map();
    this.style = { setProperty() {}, removeProperty() {} };
  }

  addEventListener(type, callback) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(callback);
  }

  removeEventListener(type, callback) {
    this.listeners.get(type)?.delete(callback);
  }

  listenerCount(type) {
    return this.listeners.get(type)?.size || 0;
  }

  emit(type, properties = {}) {
    for (const callback of this.listeners.get(type) || []) {
      callback({ type, preventDefault() {}, stopPropagation() {}, ...properties });
    }
  }

  getBoundingClientRect() { return { left: 0 }; }
  cloneNode() { return new FakeElement(); }
  replaceWith() {}
}

function createCard() {
  const document = new FakeElement();
  document.body = { style: {} };
  const timers = new Map();
  let nextTimer = 0;
  const schedule = callback => {
    const id = ++nextTimer;
    timers.set(id, callback);
    return id;
  };
  const cancel = id => timers.delete(id);
  const flushTimers = () => {
    for (const [id, callback] of timers) {
      timers.delete(id);
      callback();
    }
  };

  let Card;
  const context = {
    console,
    HTMLElement: class extends FakeElement {
      attachShadow() {
        const elements = new Map();
        this.shadowRoot = {
          querySelector(selector) {
            if (!elements.has(selector)) elements.set(selector, new FakeElement());
            return elements.get(selector);
          },
        };
      }
    },
    window: {},
    document,
    customElements: { define(_name, constructor) { Card = constructor; } },
    ResizeObserver: class { observe() {} disconnect() {} },
    setTimeout: schedule,
    clearTimeout: cancel,
    requestAnimationFrame: schedule,
    cancelAnimationFrame: cancel,
  };
  const source = fs.readFileSync(path.join(__dirname, '..', 'compact-light-card.js'), 'utf8');
  vm.runInNewContext(source, context);

  const card = new Card();
  const entity = 'light.example';
  card.setConfig({ entity });
  card._getCardState = () => ({ name: 'Example', displayText: '70', brightnessPercent: 70 });
  card._updateDisplay = () => {};
  card.getUsableWidth = () => 200;
  const calls = [];
  const hass = {
    states: { [entity]: { state: 'on', attributes: { brightness: 178 } } },
    callService(domain, service, data) { calls.push({ domain, service, data }); },
  };
  card.isConnected = true;
  card.connectedCallback();
  card.hass = hass;
  const brightness = card.shadowRoot.querySelector('.brightness');

  return { card, brightness, document, hass, calls, flushTimers };
}

function detach(card) {
  card.isConnected = false;
  card.disconnectedCallback();
}

function attach(card) {
  card.isConnected = true;
  card.connectedCallback();
}

function mouseDrag(brightness, document) {
  brightness.emit('mousedown', { clientX: 166 });
  document.emit('mousemove', { clientX: 206 });
  document.emit('mouseup');
}

test('brightness dragging survives repeated conditional card detachment and reattachment', () => {
  const { card, brightness, document, hass, calls, flushTimers } = createCard();
  mouseDrag(brightness, document);
  flushTimers();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].data.brightness, 179);

  for (let cycle = 0; cycle < 3; cycle++) {
    detach(card);
    assert.equal(brightness.listenerCount('mousedown'), 0);
    assert.equal(document.listenerCount('mousemove'), 0);
    assert.equal(document.listenerCount('touchmove'), 0);

    card.hass = hass;
    assert.equal(document.listenerCount('mousemove'), 0, 'Detached updates must not bind listeners');
    attach(card);
    card.hass = hass;
    assert.equal(brightness.listenerCount('mousedown'), 1);
    assert.equal(document.listenerCount('mousemove'), 1);
    assert.equal(document.listenerCount('touchmove'), 1);

    const before = calls.length;
    mouseDrag(brightness, document);
    flushTimers();
    assert.equal(calls.length, before + 1);
    assert.equal(calls.at(-1).data.brightness, 179);
  }

  const before = calls.length;
  brightness.emit('touchstart', { touches: [{ clientX: 166, clientY: 20 }] });
  document.emit('touchmove', { touches: [{ clientX: 206, clientY: 20 }] });
  document.emit('touchend');
  flushTimers();
  assert.equal(calls.length, before + 1);
  assert.equal(calls.at(-1).data.brightness, 179);
});

test('detaching cancels pending brightness commands and resets an unfinished drag', () => {
  const { card, brightness, document, calls, flushTimers } = createCard();
  mouseDrag(brightness, document);
  detach(card);
  attach(card);
  flushTimers();
  assert.equal(calls.length, 0, 'A brightness command queued before hiding must be cancelled');

  brightness.emit('mousedown', { clientX: 166 });
  assert.equal(card.isDragging, true);
  assert.equal(document.body.style.userSelect, 'none');
  detach(card);
  assert.equal(card.isDragging, false);
  assert.equal(document.body.style.userSelect, '');
  attach(card);
  mouseDrag(brightness, document);
  flushTimers();
  assert.equal(calls.length, 1);
});

test('drag commands use the current Home Assistant connection', () => {
  const { card, brightness, document, hass, calls, flushTimers } = createCard();
  const currentCalls = [];
  card.hass = { ...hass, callService(...args) { currentCalls.push(args); } };
  mouseDrag(brightness, document);
  flushTimers();
  assert.equal(calls.length, 0);
  assert.equal(currentCalls.length, 1);
  assert.equal(currentCalls[0][2].brightness, 179);
});
