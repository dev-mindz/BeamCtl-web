/* ============================================================================
 * 1. PROTOCOL LAYER (Protocol.kt & BLE_PROTOCOL_2.md)
 * ==========================================================================*/
const Protocol = {
  SERVICE_UUID: '0000ff01-0000-1000-8000-00805f9b34fb',
  WRITE_UUID:   '0000ff02-0000-1000-8000-00805f9b34fb',
  NOTIFY_UUID:  '0000ff03-0000-1000-8000-00805f9b34fb',
  V2_PREFIX: 0x60,
  CMD_SET:   0x31,
  CMD_FLASH: 0x33,

  crc8(bytes) {
    let crc = 0x99;
    for (let i = 0; i < bytes.length; i++) {
      crc ^= (bytes[i] & 0xFF);
      for (let b = 0; b < 8; b++) {
        crc = (crc & 0x80) ? (((crc << 1) ^ 0xC9) & 0xFF) : ((crc << 1) & 0xFF);
      }
    }
    return crc;
  },

  duty(percent) {
    const p = Math.max(0, Math.min(100, percent));
    return Math.max(0, Math.min(254, Math.floor(1 + (p * 255) / 100)));
  },

  frame(isMax, ...body) {
    const raw = isMax ? [this.V2_PREFIX, ...body] : [...body];
    raw.push(this.crc8(raw));
    return new Uint8Array(raw);
  },

  setColor(isMax, colorValue, brightness, offByte = 0x00) {
    const ct = this.duty(100 - colorValue);
    const br = brightness <= 0 ? offByte : this.duty(brightness);
    return this.frame(isMax, this.CMD_SET, 0x02, ct, br);
  },

  firmwareFlash(isMax, on) {
    return this.frame(isMax, this.CMD_FLASH, 0x01, on ? 1 : 0);
  },

  hex(bytes) {
    return Array.from(bytes).map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
  }
};
Protocol.QUERY_HIGHLIGHT = Protocol.frame(true, 0x63, 0x01, 0x01);
Protocol.QUERY_MODEL     = Protocol.frame(true, 0x66, 0x00);

/* ============================================================================
 * 2. BLE LINK & FLOW CONTROL (LightConnection.kt & LightBus.kt)
 * ==========================================================================*/
class LampLink {
  constructor(device) {
    this.id = device.id;
    this.device = device;
    this.name = device.name || ('KLightPlus-' + device.id.slice(-4));
    this.state = 'DISCONNECTED';
    this.isMax = Boolean(appState.maxIds[this.id]);
    this.supportsHighLight = false;

    this.writeChar = null;
    this.notifyChar = null;
    this.controlQueue = [];
    this.pendingColor = null;
    this.writing = false;
    this.inFlight = 0;
    this.acksSeen = false;
    this.ackWaiters = [];

    this.device.addEventListener('gattserverdisconnected', () => {
      this.state = 'DISCONNECTED';
      this.writeChar = null;
      this.inFlight = 0;
      bleLog(`[${this.name}] Disconnected`);
      renderAll();
    });
  }

  async connect() {
    if (this.state === 'CONNECTING' || this.state === 'READY') return;
    this.state = 'CONNECTING';
    renderAll();
    try {
      bleLog(`[${this.name}] Connecting...`);
      const server = await this.device.gatt.connect();
      const service = await server.getPrimaryService(Protocol.SERVICE_UUID);
      this.writeChar = await service.getCharacteristic(Protocol.WRITE_UUID);
      try {
        this.notifyChar = await service.getCharacteristic(Protocol.NOTIFY_UUID);
        await this.notifyChar.startNotifications();
        this.notifyChar.addEventListener('characteristicvaluechanged', e => {
          this.handleNotify(new Uint8Array(e.target.value.buffer));
        });
      } catch (e) {
        bleLog(`[${this.name}] Notify unavailable: ${e.message}`);
      }

      this.inFlight = 0;
      this.acksSeen = false;
      this.controlQueue = [];
      this.state = 'READY';
      bleLog(`[${this.name}] READY`);

      this.sendControl(() => Protocol.QUERY_HIGHLIGHT);
      setTimeout(() => this.sendControl(() => Protocol.QUERY_MODEL), 200);

      const slotIdx = appState.slots.findIndex(s => s.deviceId === this.id);
      if (slotIdx >= 0 && !ownsLamp(slotIdx)) {
        const st = getSlotState(slotIdx);
        const br = isSlotOn(slotIdx) ? st.brightness : 0;
        this.sendColor(st.color, br, appState.offByte);
      }
      renderAll();
    } catch (err) {
      this.state = 'DISCONNECTED';
      bleLog(`[${this.name}] Connect failed: ${err.message}`);
      renderAll();
    }
  }

  handleNotify(val) {
    this.acksSeen = true;
    this.inFlight = Math.max(0, this.inFlight - 1);
    const hexStr = Array.from(val).map(b => b.toString(16).padStart(2, '0')).join('');
    if (hexStr === '60660101a2') this.supportsHighLight = true;
    const text = new TextDecoder().decode(val);
    if (text.toLowerCase().includes('150w') && !this.isMax) {
      this.isMax = true;
      appState.maxIds[this.id] = true;
      saveConfig();
      bleLog(`[${this.name}] MAX lamp detected (150W)`);
    }
    while (this.ackWaiters.length && this.inFlight === 0) this.ackWaiters.shift()();
    this.pump();
  }

  awaitIdle(timeoutMs = 300) {
    if (this.controlQueue.length === 0 && !this.pendingColor && (!this.acksSeen || this.inFlight === 0)) {
      return Promise.resolve();
    }
    return new Promise(resolve => {
      const t = setTimeout(resolve, timeoutMs);
      this.ackWaiters.push(() => { clearTimeout(t); resolve(); });
    });
  }

  sendControl(builder) {
    this.controlQueue.push(builder);
    this.pump();
  }

  sendColor(color, brightness, offByte = appState.offByte) {
    this.pendingColor = { color, brightness, offByte };
    this.pump();
  }

  async pump() {
    if (this.writing || this.state !== 'READY' || !this.writeChar) return;
    if (this.acksSeen && this.inFlight >= 2) return;

    let payload = null;
    if (this.controlQueue.length > 0) {
      const fn = this.controlQueue.shift();
      payload = fn(this.isMax);
    } else if (this.pendingColor) {
      const c = this.pendingColor;
      this.pendingColor = null;
      payload = Protocol.setColor(this.isMax, c.color, c.brightness, c.offByte);
    }
    if (!payload) return;

    this.writing = true;
    try {
      this.inFlight++;
      if (this.writeChar.properties.writeWithoutResponse) {
        await this.writeChar.writeValueWithoutResponse(payload);
      } else {
        await this.writeChar.writeValue(payload);
      }
      if (!this.acksSeen) {
        setTimeout(() => { this.inFlight = Math.max(0, this.inFlight - 1); this.pump(); }, 25);
      }
    } catch (e) {
      this.inFlight = Math.max(0, this.inFlight - 1);
      bleLog(`[${this.name}] TX error: ${e.message}`);
    } finally {
      this.writing = false;
      if (this.controlQueue.length > 0 || this.pendingColor) {
        setTimeout(() => this.pump(), 10);
      }
    }
  }
}

/* ============================================================================
 * 3. APP STATE & PERSISTENCE
 * ==========================================================================*/
const ACCENT_PRESETS = [
  ['Amber', '#FACC15'], ['Orange', '#FF8A1F'], ['Red', '#FF4D4D'],
  ['Pink', '#FF5FA2'], ['Purple', '#B57BFF'], ['Blue', '#4DA3FF'],
  ['Cyan', '#22D3EE'], ['Green', '#4ADE80'], ['White', '#E5E7EB']
];

function defaultSlotName(rows, cols, r, c) {
  if (cols === 2 && rows === 1) return ['Left', 'Right'][c];
  if (cols === 2 && rows === 2) return [['Front L', 'Front R'], ['Aux L', 'Aux R']][r][c];
  if (rows === 1) return `Light ${c + 1}`;
  return `R${r + 1} C${c + 1}`;
}

const defaultConfig = () => ({
  rows: 1,
  cols: 2,
  slots: [
    { index: 0, row: 0, col: 0, name: 'Left', customName: false, deviceId: null, color: 100, brightness: 100 },
    { index: 1, row: 0, col: 1, name: 'Right', customName: false, deviceId: null, color: 100, brightness: 100 }
  ],
  offLamps: [],
  offByte: 0x00,
  accent: '#FACC15',
  maxIds: {},
  deviceNames: {},
  presets: [null, null, null, null]
});

let appState = Object.assign(defaultConfig(), JSON.parse(localStorage.getItem('beamctl_web_v1') || '{}'));
function saveConfig() {
  localStorage.setItem('beamctl_web_v1', JSON.stringify(appState));
}

const links = new Map();
let selection = null;
let selectOrder = [];
let lastSelected = 0;
let locked = false;
let targetSlotForAssign = null;
let livePreview = {};
let fadeTimers = {};

function applyAccent(hex) {
  appState.accent = hex;
  document.documentElement.style.setProperty('--accent', hex);
  document.documentElement.style.setProperty('--accent-container', hex + '33');
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  document.documentElement.style.setProperty('--on-accent', lum > 0.45 ? '#000000' : '#FFFFFF');
  saveConfig();
}
applyAccent(appState.accent);

/* ============================================================================
 * 4. COLOR & HELPER MATH
 * ==========================================================================*/
function lampColorCss(colorValue) {
  const t = Math.max(0, Math.min(1, colorValue / 100));
  const r = Math.round(250 + (234 - 250) * t);
  const g = Math.round(204 + (242 - 204) * t);
  const b = Math.round(21  + (255 - 21)  * t);
  return `rgb(${r}, ${g}, ${b})`;
}

function brightnessOpacity(brightness) {
  return brightness > 0 ? 0.25 + 0.75 * (brightness / 100) : 1;
}

function kelvinOf(colorValue) {
  const v = Math.max(0, Math.min(100, colorValue));
  const k = v <= 50 ? 3000 + (v / 50) * 1300 : 4300 + ((v - 50) / 50) * 1700;
  return Math.round(k / 100) * 100;
}

function colorLabel(v) {
  const r = Math.round(v);
  if (r === 100) return '6000K cool white';
  if (r === 50) return '4300K mix';
  if (r === 0) return '3000K yellow';
  return `${kelvinOf(v)}K`;
}

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), 2200);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[char]);
}

function bleLog(msg) {
  const el = document.getElementById('bleLog');
  el.textContent = `${new Date().toLocaleTimeString()} ${msg}\n` + el.textContent.slice(0, 2500);
}

/* ============================================================================
 * 5. CONTROLLER & EFFECTS ENGINE (LightController.kt & EffectsEngine)
 * ==========================================================================*/
const EFFECTS = [
  { id: 'WIG_WAG', title: 'WIG-WAG', subtitle: 'Left / right flash', icon: 'swap_horiz' },
  { id: 'TRIPLE_STROBE', title: 'STROBE', subtitle: '#x left, #x right', icon: 'bolt' },
  { id: 'STACK', title: 'STACK', subtitle: '#x on, then #x off', icon: 'layers' },
  { id: 'COLOR_SHIFT', title: 'COLOR SHIFT', subtitle: 'White to yellow fade', icon: 'contrast' },
  { id: 'RAPID_STROBE', title: 'RAPID STROBE', subtitle: 'All lights', icon: 'bolt' },
  { id: 'PULSE', title: 'PULSE', subtitle: 'Breathing', icon: 'waves' },
  { id: 'GRID_SWEEP', title: 'SWEEP', subtitle: 'Knight Rider', icon: 'linear_scale' },
  { id: 'CHECKERBOARD', title: 'CHECKER', subtitle: 'Diagonal flash', icon: 'grid_on' },
  { id: 'HW_FLASH', title: 'HW FLASH', subtitle: 'Built-in firmware', icon: 'memory' },
  { id: 'DEMO', title: 'DEMO', subtitle: 'Showcase of everything', icon: 'auto_awesome' }
];

const EFFECT_ALIASES = {
  N_STROBE: 'TRIPLE_STROBE',
  SWEEP: 'GRID_SWEEP',
  CHECKER: 'CHECKERBOARD'
};

let runningGroups = [];
let leadGroup = null;
let fxSettings = {
  speed: 0.625,
  mode: 'INDEPENDENT',
  multicolor: false,
  alternate: false,
  invert: false,
  flashCount: 3
};

function speedToMs(speed01) {
  const speed = Math.max(0, Math.min(1, speed01));
  return Math.floor(1500 * Math.pow(80 / 1500, speed));
}

function strobeFlashMs(speed = fxSettings.speed) {
  return Math.max(30, Math.min(400, Math.floor(speedToMs(speed) / 4)));
}

function effectTitle(id, count = fxSettings.flashCount) {
  const fx = EFFECTS.find(item => item.id === id);
  if (!fx) return id;
  return fx.id === 'TRIPLE_STROBE' ? `${count}x STROBE` : fx.title;
}

function canonicalEffectId(id) {
  return EFFECT_ALIASES[id] || id;
}

function selectedIndices() {
  const all = appState.slots.map((_, i) => i);
  if (selection === null) return all;
  return all.filter(i => selection.has(i));
}

function effectTargetIndices() {
  const selected = selectedIndices();
  return selected.length ? selected : appState.slots.map((_, index) => index);
}

function reconcileLeadSelection() {
  if (!leadGroup) return;
  const selected = selectedIndices();
  if (!selected.length) return;
  const leaving = leadGroup.targets.filter(index => !selected.includes(index));
  if (!leaving.length) return;

  const current = leadGroup;
  const staying = current.targets.filter(index => selected.includes(index));
  const id = current.id;
  const settings = { ...current.settings };
  retireGroup(current);
  if (staying.length) launchGroup(createEffectGroup(id, staying, settings), true, false);
  launchGroup(createEffectGroup(id, leaving, settings), false, false);
}

function focusIndex() {
  const sel = selectedIndices();
  const first = selectOrder.find(i => sel.includes(i));
  return first !== undefined ? first : (sel[0] ?? Math.min(lastSelected, appState.slots.length - 1));
}

function getSlotState(idx) {
  const s = appState.slots[idx] || { color: 100, brightness: 100 };
  return { color: s.color, brightness: s.brightness };
}

function isSlotOn(idx) {
  return !appState.offLamps.includes(idx);
}

function ownsLamp(idx) {
  return runningGroups.some(g => g.targets.includes(idx));
}

function sendFrameToSlot(idx, color, brightness) {
  const slot = appState.slots[idx];
  if (!slot || !slot.deviceId) return;
  const link = links.get(slot.deviceId);
  if (link && link.state === 'READY') {
    link.sendColor(color, brightness, appState.offByte);
  }
}

function cancelFade(idx) {
  if (fadeTimers[idx] !== undefined) {
    cancelAnimationFrame(fadeTimers[idx]);
    delete fadeTimers[idx];
  }
}

function fadeSlotTo(idx, targetColor, targetBright, durationMs = 200, smooth = false) {
  const slot = appState.slots[idx];
  if (!slot) return;

  const start = livePreview[idx] || {
    color: slot.color,
    brightness: isSlotOn(idx) ? slot.brightness : 0
  };
  cancelFade(idx);
  const startedAt = performance.now();
  const duration = Math.max(1, durationMs);
  const animate = now => {
    const progress = Math.min(1, (now - startedAt) / duration);
    const t = smooth ? progress * progress * (3 - 2 * progress) : 1 - Math.pow(1 - progress, 3);
    const c = start.color + (targetColor - start.color) * t;
    const b = start.brightness + (targetBright - start.brightness) * t;
    livePreview[idx] = { color: c, brightness: b };
    sendFrameToSlot(idx, c, b);
    renderNowAndGridOnly();
    if (progress >= 1) {
      delete livePreview[idx];
      delete fadeTimers[idx];
      renderNowAndGridOnly();
    } else {
      fadeTimers[idx] = requestAnimationFrame(animate);
    }
  };
  fadeTimers[idx] = requestAnimationFrame(animate);
}

function setColorForSelection(colorVal, final = true) {
  const sel = selectedIndices();
  const baseIdx = focusIndex();
  const baseBright = getSlotState(baseIdx).brightness;

  sel.forEach(i => {
    appState.slots[i].color = colorVal;
    appState.slots[i].brightness = baseBright;
    if (!ownsLamp(i)) {
      const targetBr = isSlotOn(i) ? baseBright : 0;
      if (final) fadeSlotTo(i, colorVal, targetBr);
      else {
        cancelFade(i);
        delete livePreview[i];
        sendFrameToSlot(i, colorVal, targetBr);
      }
    }
  });
  if (final) saveConfig();
  if (final) renderAll();
  else renderNowAndGridOnly();
}

function setBrightnessForSelection(brightVal, final = true) {
  const sel = selectedIndices();
  const baseIdx = focusIndex();
  const baseColor = getSlotState(baseIdx).color;

  sel.forEach(i => {
    appState.slots[i].color = baseColor;
    appState.slots[i].brightness = brightVal;
    if (!ownsLamp(i)) {
      const targetBr = isSlotOn(i) ? brightVal : 0;
      if (final) fadeSlotTo(i, baseColor, targetBr);
      else {
        cancelFade(i);
        delete livePreview[i];
        sendFrameToSlot(i, baseColor, targetBr);
      }
    }
  });
  if (final) saveConfig();
  if (final) renderAll();
  else renderNowAndGridOnly();
}

function togglePower() {
  const sel = selectedIndices();
  if (!sel.length) return;
  sel.forEach(i => {
    cancelFade(i);
    delete livePreview[i];
  });
  const anyOn = sel.some(i => isSlotOn(i));
  const turnOn = !anyOn;

  if (!turnOn) {
    releaseLampsFromEffects(sel);
    appState.offLamps = Array.from(new Set([...appState.offLamps, ...sel]));
  } else {
    appState.offLamps = appState.offLamps.filter(i => !sel.includes(i));
  }
  saveConfig();
  sel.forEach(i => {
    if (!ownsLamp(i)) {
      const st = getSlotState(i);
      sendFrameToSlot(i, st.color, turnOn ? st.brightness : 0);
    }
  });
  renderAll();
}

function releaseLampsFromEffects(indices) {
  runningGroups.forEach(g => {
    const released = g.targets.filter(i => indices.includes(i));
    if (g.id === 'HW_FLASH') released.forEach(i => sendHwFlash(i, false));
    released.forEach(i => {
      cancelFade(i);
      delete livePreview[i];
    });
    g.targets = g.targets.filter(i => !indices.includes(i));
    if (released.length && g.targets.length && g.id !== 'HW_FLASH') {
      if (g.timer) clearTimeout(g.timer);
      g.timer = null;
      if (g.id === 'DEMO') beginDemo(g);
      else initializePattern(g, g.id);
      tickGroup(g);
    }
  });
  runningGroups.filter(g => g.targets.length === 0).forEach(g => clearTimeout(g.timer));
  runningGroups = runningGroups.filter(g => g.targets.length > 0);
  if (leadGroup && !leadGroup.targets.length) leadGroup = null;
}

async function sendHwFlash(slotIdx, on) {
  const mac = appState.slots[slotIdx]?.deviceId;
  const link = mac && links.get(mac);
  if (link && link.state === 'READY') {
    if (on) {
      await link.awaitIdle();
      link.sendControl(max => Protocol.firmwareFlash(max, false));
      await link.awaitIdle();
    }
    link.sendControl(max => Protocol.firmwareFlash(max, on));
  }
}

function slotTargets(group) {
  return group.targets
    .map(index => appState.slots[index])
    .filter(Boolean)
    .map(slot => ({ index: slot.index, row: slot.row, col: slot.col }));
}

function groupEmit(group, index, color, level, allowMulti = true, invertible = true) {
  const slot = appState.slots[index];
  if (!slot) return;
  const settings = group.settings;
  const inputLevel = Math.max(0, Math.min(100, level));
  const outputLevel = invertible && settings.invert ? 100 - inputLevel : inputLevel;
  const baseColor = color ?? group.demoColor ?? slot.color;
  const baseBrightness = group.demoBright ?? slot.brightness;
  let brightness = outputLevel <= 0 ? 0 : Math.max(1, outputLevel / 100 * baseBrightness);
  let outputColor = baseColor;

  if (allowMulti && settings.multicolor && brightness > 0) {
    if ((group.lastLevel[index] ?? 0) <= 0) group.flip[index] = !(group.flip[index] ?? true);
    outputColor = group.flip[index] ? 0 : 100;
  } else if (allowMulti && settings.alternate) {
    outputColor = group.round % 2 === 0 ? 0 : 100;
  }

  group.lastLevel[index] = brightness;
  if (group.blendMs > 0) {
    const progress = Math.min(1, (performance.now() - group.blendStart) / group.blendMs);
    if (progress < 1) {
      const t = progress * progress * (3 - 2 * progress);
      const baseline = group.baseline.get(index);
      if (baseline) {
        outputColor = baseline.color + (outputColor - baseline.color) * t;
        brightness = baseline.brightness + (brightness - baseline.brightness) * t;
      }
    } else {
      group.blendMs = 0;
    }
  }

  livePreview[index] = { color: outputColor, brightness };
  sendFrameToSlot(index, outputColor, brightness);
}

function showGroup(group, indices, on) {
  indices.forEach(index => groupEmit(group, index, null, on ? 100 : 0));
}

function initializePattern(group, id) {
  group.patternId = id;
  group.patternState = {};
  const targets = slotTargets(group);
  if (id === 'PULSE') {
    group.phase = Math.PI;
    group.waveOffsets = waveOffsets(targets, group.settings.mode === 'SYNCED');
  } else if (id === 'COLOR_SHIFT') {
    const color = appState.slots[group.targets[0]]?.color ?? 100;
    group.phase = Math.acos(Math.max(-1, Math.min(1, (color - 50) / 50)));
    group.waveOffsets = waveOffsets(targets, group.settings.mode === 'SYNCED');
  }
}

function waveOffsets(targets, synced) {
  const path = [...targets].sort((a, b) => {
    if (appState.cols <= 1) return a.row - b.row;
    return a.col - b.col || (a.col % 2 === 0 ? a.row - b.row : b.row - a.row);
  });
  return Object.fromEntries(path.map((target, index) => [
    target.index,
    synced || path.length <= 1 ? 0 : 2 * Math.PI * index / path.length
  ]));
}

function sweepPath(indices) {
  return [...indices].sort((a, b) => {
    const x = appState.slots[a];
    const y = appState.slots[b];
    if (!x || !y) return a - b;
    if (appState.cols <= 1) return x.row - y.row;
    return x.col - y.col || (x.col % 2 === 0 ? x.row - y.row : y.row - x.row);
  });
}

function sideGroups(group) {
  if (group.settings.mode === 'SYNCED') return [group.targets.slice(), []];
  const left = [];
  const right = [];
  group.targets.forEach(index => {
    const slot = appState.slots[index];
    if (!slot) return;
    const side = appState.cols > 1
      ? (slot.col < Math.ceil(appState.cols / 2) ? left : right)
      : (slot.row < Math.ceil(appState.rows / 2) ? left : right);
    side.push(index);
  });
  return [left, right];
}

function scheduleGroup(group, delayMs) {
  if (!runningGroups.includes(group)) return;
  let wait = Math.max(0, delayMs);
  if (group.id === 'DEMO' && Number.isFinite(group.demoEndsAt)) {
    wait = Math.min(wait, Math.max(0, group.demoEndsAt - performance.now()));
  }
  group.timer = setTimeout(() => {
    group.timer = null;
    tickGroup(group);
  }, wait);
}

function tickGroup(group) {
  if (!runningGroups.includes(group)) return;
  if (group.id === 'DEMO') tickDemo(group);
  else tickPattern(group, group.id);
  renderNowAndGridOnly();
}

function tickPattern(group, id) {
  const state = group.patternState;
  const targets = group.targets.slice();
  const [left, right] = sideGroups(group);
  const half = Math.max(30, Math.floor(speedToMs(group.settings.speed) / 2));
  const targetsFor = side => side === 0 ? left : right;

  switch (id) {
    case 'WIG_WAG': {
      if ((state.phase ?? 0) === 0) {
        showGroup(group, left, true);
        showGroup(group, right, false);
        state.phase = 1;
      } else {
        showGroup(group, left, false);
        showGroup(group, right, true);
        state.phase = 0;
        group.round++;
      }
      scheduleGroup(group, half);
      break;
    }

    case 'CHECKERBOARD': {
      const synced = group.settings.mode === 'SYNCED';
      const even = synced ? targets : targets.filter(index => {
        const slot = appState.slots[index];
        return slot && (slot.row + slot.col) % 2 === 0;
      });
      const odd = synced ? [] : targets.filter(index => {
        const slot = appState.slots[index];
        return slot && (slot.row + slot.col) % 2 !== 0;
      });
      if ((state.phase ?? 0) === 0) {
        showGroup(group, even, true);
        showGroup(group, odd, false);
        state.phase = 1;
      } else {
        showGroup(group, even, false);
        showGroup(group, odd, true);
        state.phase = 0;
        group.round++;
      }
      scheduleGroup(group, half);
      break;
    }

    case 'TRIPLE_STROBE': {
      if (!state.started) {
        state.started = true;
        state.groups = [left, right].filter(items => items.length);
        state.side = 0;
        state.flashes = 0;
        state.phase = 'on';
        showGroup(group, targets, false);
        const current = targetsFor(state.groups[state.side] === left ? 0 : 1);
        showGroup(group, targets.filter(index => !current.includes(index)), false);
        showGroup(group, current, true);
        scheduleGroup(group, Math.max(35, Math.min(120, Math.floor(speedToMs(group.settings.speed) / 8))));
        break;
      }
      if (state.phase === 'on') {
        showGroup(group, state.groups[state.side], false);
        state.flashes++;
        state.phase = 'off';
        scheduleGroup(group, Math.max(35, Math.min(120, Math.floor(speedToMs(group.settings.speed) / 8))));
      } else if (state.phase === 'off') {
        if (state.flashes < group.settings.flashCount) {
          showGroup(group, state.groups[state.side], true);
          state.phase = 'on';
          scheduleGroup(group, Math.max(35, Math.min(120, Math.floor(speedToMs(group.settings.speed) / 8))));
        } else {
          state.phase = 'pause';
          scheduleGroup(group, half);
        }
      } else {
        state.side++;
        if (state.side >= state.groups.length) {
          state.side = 0;
          group.round++;
        }
        state.flashes = 0;
        state.phase = 'on';
        const current = state.groups[state.side];
        showGroup(group, targets.filter(index => !current.includes(index)), false);
        showGroup(group, current, true);
        scheduleGroup(group, Math.max(35, Math.min(120, Math.floor(speedToMs(group.settings.speed) / 8))));
      }
      break;
    }

    case 'STACK': {
      if (!state.started) {
        state.started = true;
        state.groups = group.settings.mode === 'SYNCED' ? [targets] : targets.slice().sort((a, b) => a - b).map(index => [index]);
        state.group = 0;
        state.stayOn = true;
        state.flashes = 0;
        state.phase = 'off';
        showGroup(group, targets, false);
        showGroup(group, state.groups[0], false);
        scheduleGroup(group, Math.max(35, Math.min(120, Math.floor(speedToMs(group.settings.speed) / 8))));
        break;
      }
      if (state.phase === 'off') {
        showGroup(group, state.groups[state.group], state.stayOn);
        state.flashes++;
        state.phase = 'on';
        scheduleGroup(group, Math.max(35, Math.min(120, Math.floor(speedToMs(group.settings.speed) / 8))));
      } else if (state.phase === 'on') {
        if (state.flashes < group.settings.flashCount) {
          showGroup(group, state.groups[state.group], !state.stayOn);
          state.phase = 'off';
          scheduleGroup(group, Math.max(35, Math.min(120, Math.floor(speedToMs(group.settings.speed) / 8))));
        } else {
          showGroup(group, state.groups[state.group], state.stayOn);
          state.phase = 'pause';
          scheduleGroup(group, half);
        }
      } else {
        state.group++;
        if (state.group >= state.groups.length) {
          state.group = 0;
          if (state.stayOn) state.stayOn = false;
          else {
            state.stayOn = true;
            group.round++;
          }
        }
        state.flashes = 0;
        state.phase = 'off';
        showGroup(group, state.groups[state.group], !state.stayOn);
        scheduleGroup(group, Math.max(35, Math.min(120, Math.floor(speedToMs(group.settings.speed) / 8))));
      }
      break;
    }

    case 'GRID_SWEEP': {
      if (!state.path) {
        state.path = sweepPath(targets);
        const n = state.path.length;
        state.sequence = n <= 1 ? [0] : [...Array(n).keys(), ...Array.from({ length: n - 2 }, (_, index) => n - 2 - index)];
        state.index = 0;
        state.dark = false;
      }
      if (state.dark) {
        showGroup(group, targets, false);
        state.dark = false;
        state.index = 0;
        group.round++;
        scheduleGroup(group, half);
      } else {
        const active = state.path[state.sequence[state.index]];
        showGroup(group, targets.filter(index => index !== active), false);
        if (active !== undefined) showGroup(group, [active], true);
        state.index++;
        if (state.index >= state.sequence.length) {
          if (state.path.length <= 1) state.dark = true;
          else {
            state.index = 0;
            group.round++;
          }
        }
        scheduleGroup(group, half);
      }
      break;
    }

    case 'PULSE': {
      const period = Math.max(600, speedToMs(group.settings.speed) * 4);
      targets.forEach(index => {
        const phase = group.phase + (group.waveOffsets[index] || 0);
        const level = 100 * (0.5 - 0.5 * Math.cos(phase));
        const color = !group.settings.multicolor && !group.settings.alternate
          ? null
          : (Math.floor(phase / (2 * Math.PI)) % 2 === 0 ? 100 : 0);
        groupEmit(group, index, color, level, false);
      });
      group.phase += 2 * Math.PI * 40 / period;
      scheduleGroup(group, 40);
      break;
    }

    case 'COLOR_SHIFT': {
      const period = Math.max(500, speedToMs(group.settings.speed) * 3);
      targets.forEach(index => {
        const phase = group.phase + (group.waveOffsets[index] || 0);
        groupEmit(group, index, 50 + 50 * Math.cos(phase), 100, false, false);
      });
      group.phase += 2 * Math.PI * 40 / period;
      scheduleGroup(group, 40);
      break;
    }

    case 'RAPID_STROBE': {
      if (state.phase !== 'off') {
        showGroup(group, targets, true);
        state.phase = 'off';
      } else {
        showGroup(group, targets, false);
        state.flashes = (state.flashes || 0) + 1;
        if (state.flashes >= group.settings.flashCount) {
          state.flashes = 0;
          group.round++;
        }
        state.phase = 'on';
      }
      scheduleGroup(group, strobeFlashMs(group.settings.speed));
      break;
    }
  }
}

function effectCycle(id, rows, cols, mode) {
  const all = Array.from({ length: rows * cols }, (_, index) => index);
  const rowOf = index => Math.floor(index / cols);
  const colOf = index => index % cols;
  const sideOf = index => mode === 'SYNCED'
    ? 0
    : cols > 1
      ? (colOf(index) < Math.ceil(cols / 2) ? 0 : 1)
      : (rowOf(index) < Math.ceil(rows / 2) ? 0 : 1);
  if (id === 'WIG_WAG') {
    return [all.filter(index => sideOf(index) === 0), all.filter(index => sideOf(index) === 1)];
  }
  if (id === 'CHECKERBOARD') {
    return mode === 'SYNCED'
      ? [all, []]
      : [
          all.filter(index => (rowOf(index) + colOf(index)) % 2 === 0),
          all.filter(index => (rowOf(index) + colOf(index)) % 2 !== 0)
        ];
  }
  if (id === 'GRID_SWEEP') {
    const path = all.sort((a, b) => cols <= 1
      ? rowOf(a) - rowOf(b)
      : colOf(a) - colOf(b) || (colOf(a) % 2 === 0 ? rowOf(a) - rowOf(b) : rowOf(b) - rowOf(a)));
    const n = path.length;
    if (n <= 1) return [[path[0]], []];
    const sequence = n <= 1 ? [0] : [...Array(n).keys(), ...Array.from({ length: n - 2 }, (_, index) => n - 2 - index)];
    return sequence.map(index => [path[index]]);
  }
  return null;
}

function duplicateEffect(id, rows = appState.rows, cols = appState.cols, mode = fxSettings.mode) {
  const candidates = ['WIG_WAG', 'GRID_SWEEP', 'CHECKERBOARD'];
  const index = candidates.indexOf(id);
  if (index < 0) return null;
  const mine = effectCycle(id, rows, cols, mode);
  for (const other of candidates.slice(0, index)) {
    const theirs = effectCycle(other, rows, cols, mode);
    if (theirs.length === mine.length && theirs.some((_, offset) =>
      theirs.every((cycle, i) => cycle.join(',') === mine[(i + offset) % mine.length].join(','))
    )) return other;
  }
  return null;
}

function beginDemo(group) {
  group.demoEffects = ['WIG_WAG', 'TRIPLE_STROBE', 'STACK', 'GRID_SWEEP', 'CHECKERBOARD', 'PULSE', 'COLOR_SHIFT', 'RAPID_STROBE']
    .filter(id => duplicateEffect(id, appState.rows, appState.cols, group.settings.mode) === null);
  group.demoIndex = -1;
  group.demoPhase = 'colors';
  group.demoStartedAt = performance.now();
  group.demoEndsAt = group.demoStartedAt + 6000;
  group.demoColor = null;
  group.demoBright = 100;
  group.demoTitle = 'DEMO · COLORS';
  group.patternState = {};
}

function startDemoEffect(group, index) {
  const looks = [[100, 100], [50, 70], [0, 100], [100, 45], [0, 60], [50, 100]];
  const id = group.demoEffects[index];
  const [color, brightness] = looks[index % looks.length];
  group.demoPhase = 'effect';
  group.demoIndex = index;
  group.demoEffect = id;
  group.demoColor = color;
  group.demoBright = brightness;
  group.demoTitle = `DEMO · ${effectTitle(id, group.settings.flashCount).toUpperCase()}`;
  group.demoEndsAt = performance.now() + (id === 'PULSE' || id === 'COLOR_SHIFT' ? 7000 : 5000);
  initializePattern(group, id);
  group.id = 'DEMO';
}

function tickDemo(group) {
  const now = performance.now();
  if (now >= group.demoEndsAt) {
    if (group.demoPhase === 'colors') {
      startDemoEffect(group, 0);
    } else {
      showGroup(group, group.targets, false);
      const next = group.demoIndex + 1;
      if (next >= group.demoEffects.length) beginDemo(group);
      else startDemoEffect(group, next);
    }
    tickDemo(group);
    return;
  }

  if (group.demoPhase === 'colors') {
    const progress = Math.min(1, (now - group.demoStartedAt) / 6000);
    group.demoColor = 100 - 100 * progress;
    group.demoBright = 100;
    const level = 60 + 40 * Math.cos(2 * Math.PI * progress);
    group.targets.forEach(index => groupEmit(group, index, group.demoColor, level, false, false));
    scheduleGroup(group, 40);
  } else {
    tickPattern(group, group.demoEffect);
  }
}

function createEffectGroup(id, targets, settings = fxSettings) {
  return {
    id,
    targets: targets.slice(),
    settings: { ...settings },
    round: 0,
    timer: null,
    lastLevel: {},
    flip: {},
    baseline: new Map(targets.map(index => [
      index,
      livePreview[index] || { color: getSlotState(index).color, brightness: getSlotState(index).brightness }
    ])),
    blendStart: performance.now(),
    blendMs: id === 'PULSE' || id === 'COLOR_SHIFT' ? 700 : 0
  };
}

function retireGroup(group) {
  clearTimeout(group.timer);
  runningGroups = runningGroups.filter(item => item !== group);
  if (leadGroup === group) leadGroup = null;
  if (group.id === 'HW_FLASH') group.targets.forEach(index => sendHwFlash(index, false));
}

function launchGroup(group, isLead, redraw = true) {
  runningGroups.push(group);
  if (isLead) leadGroup = group;
  if (group.id === 'HW_FLASH') {
    group.targets.forEach(index => {
      const state = getSlotState(index);
      livePreview[index] = { color: state.color, brightness: state.brightness };
      sendFrameToSlot(index, state.color, state.brightness);
      sendHwFlash(index, true);
    });
  } else if (group.id === 'DEMO') {
    beginDemo(group);
    tickDemo(group);
  } else {
    initializePattern(group, group.id);
    tickGroup(group);
  }
  if (redraw) renderAll();
}

function restartGroup(group) {
  startEffect(group.id, group.targets.slice());
}

function startEffect(fxId, targetIndices = null) {
  fxId = canonicalEffectId(fxId);
  if (!EFFECTS.some(effect => effect.id === fxId)) return;
  const targets = targetIndices ? targetIndices.slice() : effectTargetIndices();
  if (!targets.length) return;
  targets.forEach(cancelFade);

  appState.offLamps = appState.offLamps.filter(i => !targets.includes(i));
  saveConfig();

  const previousLead = leadGroup;
  if (previousLead) {
    const detachedTargets = previousLead.targets.filter(index => !targets.includes(index));
    const detachedId = previousLead.id;
    const detachedSettings = { ...previousLead.settings };
    retireGroup(previousLead);
    if (detachedTargets.length) {
      launchGroup(createEffectGroup(detachedId, detachedTargets, detachedSettings), false, false);
    }
  }

  releaseLampsFromEffects(targets);
  launchGroup(createEffectGroup(fxId, targets), true);
}

function bindEffectTile(button, fxId) {
  button.addEventListener('pointerdown', event => {
    if (locked || event.isPrimary === false || (event.button !== undefined && event.button !== 0)) return;
    const targets = effectTargetIndices().slice();
    const wasActive = Boolean(leadGroup && leadGroup.id === fxId);
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    const startedAt = performance.now();
    let moved = false;
    let started = false;
    let holdTimer;

    const removeListeners = () => {
      clearTimeout(holdTimer);
      button.classList.remove('pressed');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
    };
    const stopStartedEffect = () => stopAllEffects();
    const onMove = moveEvent => {
      if (moveEvent.pointerId !== pointerId) return;
      if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) > 10) {
        moved = true;
        if (started && !wasActive) stopStartedEffect();
        removeListeners();
      }
    };
    const onUp = upEvent => {
      if (upEvent.pointerId !== pointerId) return;
      const heldMs = performance.now() - startedAt;
      removeListeners();
      if (moved) return;
      if (wasActive) {
        stopStartedEffect();
      } else if (!started) {
        startEffect(fxId, targets);
      } else if (heldMs >= 300) {
        stopStartedEffect();
      }
    };
    const onCancel = cancelEvent => {
      if (cancelEvent.pointerId !== pointerId) return;
      if (started && !wasActive) stopStartedEffect();
      removeListeners();
    };

    button.classList.add('pressed');
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    holdTimer = setTimeout(() => {
      if (moved || wasActive) return;
      started = true;
      startEffect(fxId, targets);
    }, 180);
  });
}

function stopAllEffects() {
  const groups = runningGroups;
  runningGroups = [];
  leadGroup = null;
  groups.forEach(g => {
    clearTimeout(g.timer);
    if (g.id === 'HW_FLASH') {
      g.targets.forEach(i => sendHwFlash(i, false));
    }
    g.targets.forEach(i => {
      cancelFade(i);
      const st = getSlotState(i);
      fadeSlotTo(i, st.color, isSlotOn(i) ? st.brightness : 0, 700, true);
    });
  });
  renderAll();
}

function panicReset() {
  stopAllEffects();
  appState.slots.forEach((_, i) => {
    cancelFade(i);
    delete livePreview[i];
  });
  appState.offLamps = [];
  saveConfig();
  appState.slots.forEach((s, i) => sendFrameToSlot(i, s.color, s.brightness));
  showToast('Panic reset · normal lights restored');
  renderAll();
}

/* ============================================================================
 * 6. PRESETS (P1 - P4)
 * ==========================================================================*/
function savePreset(n) {
  const activeGroup = leadGroup || runningGroups[0] || null;
  appState.presets[n] = {
    states: appState.slots.map(s => ({ color: s.color, brightness: s.brightness })),
    power: appState.offLamps.length < appState.slots.length,
    effect: activeGroup ? activeGroup.id : null,
    settings: { ...fxSettings }
  };
  saveConfig();
  showToast(`Saved Preset P${n + 1}`);
  renderAll();
}

function applyPreset(n) {
  const p = appState.presets[n];
  if (!p) {
    showToast(`P${n + 1} is empty · hold to save`);
    return;
  }
  stopAllEffects();
  if (p.settings) {
    fxSettings = { ...fxSettings, ...p.settings };
  }
  p.states.forEach((st, i) => {
    if (appState.slots[i]) {
      appState.slots[i].color = st.color;
      appState.slots[i].brightness = st.brightness;
    }
  });
  appState.offLamps = p.power ? [] : appState.slots.map((_, i) => i);
  saveConfig();

  if (p.power && p.effect) {
    selection = null;
    startEffect(p.effect);
  } else {
    appState.slots.forEach((s, i) => fadeSlotTo(i, s.color, p.power ? s.brightness : 0));
  }
  renderAll();
}

/* ============================================================================
 * 7. UI INTERACTIONS & GESTURES
 * ==========================================================================*/
function openView(id) {
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.getElementById(id).classList.add('active');
  renderAll();
}

function toggleTile(idx) {
  if (locked) return;
  const cur = new Set(selectedIndices());
  selectOrder = selectOrder.filter(i => cur.has(i));
  cur.forEach(i => { if (!selectOrder.includes(i)) selectOrder.push(i); });

  if (cur.has(idx)) {
    cur.delete(idx);
    selectOrder = selectOrder.filter(i => i !== idx);
  } else {
    cur.add(idx);
    selectOrder.push(idx);
  }
  lastSelected = cur.has(idx) ? idx : (selectOrder[selectOrder.length - 1] ?? idx);
  selection = (cur.size === appState.slots.length) ? null : cur;
  reconcileLeadSelection();
  renderAll();
}

function selectAll() {
  if (locked) return;
  selection = (selectedIndices().length === appState.slots.length) ? new Set() : null;
  reconcileLeadSelection();
  renderAll();
}

function syncSelection() {
  const sel = selectedIndices();
  if (sel.length < 2) return;
  const ref = focusIndex();
  const refState = getSlotState(ref);
  const others = sel.filter(i => i !== ref);

  others.forEach(i => {
    appState.slots[i].color = refState.color;
    appState.slots[i].brightness = refState.brightness;
  });
  saveConfig();

  const refGroup = runningGroups.find(g => g.targets.includes(ref));
  releaseLampsFromEffects(others);
  if (refGroup) {
    refGroup.targets.push(...others);
    leadGroup = refGroup;
  } else {
    others.forEach(i => fadeSlotTo(i, refState.color, isSlotOn(i) ? refState.brightness : 0));
  }
  showToast('Synced to ' + appState.slots[ref].name);
  renderAll();
}

function bindHold(el, ms, onTap, onHold) {
  let timer = null;
  let fired = false;
  const start = () => {
    if (locked && el.id !== 'btnLock') return;
    fired = false;
    clearTimeout(timer);
    timer = setTimeout(() => { fired = true; timer = null; onHold(); }, ms);
  };
  const cancel = () => {
    clearTimeout(timer);
    timer = null;
    fired = true;
  };
  const end = () => {
    clearTimeout(timer);
    timer = null;
    if (!fired && onTap) onTap();
  };
  el.addEventListener('pointerdown', start);
  el.addEventListener('pointerup', end);
  el.addEventListener('pointerleave', cancel);
  el.addEventListener('pointercancel', cancel);
}

function bindSliderHold(el, ms, input, onTap, onHold, onRelease) {
  let timer = null;
  let pointerId = null;
  let currentX = 0;
  let held = false;
  let cancelled = false;

  const updateFromPointer = event => {
    const rect = input.getBoundingClientRect();
    const min = Number(input.min);
    const max = Number(input.max);
    const position = Math.max(0, Math.min(1, (event.clientX - rect.left) / Math.max(1, rect.width)));
    const progress = 1 - position;
    const value = min + progress * (max - min);
    input.value = String(Math.round(value));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };

  const start = event => {
    if (locked || (event.pointerType === 'mouse' && event.button !== 0)) return;
    pointerId = event.pointerId;
    if (event.isTrusted && typeof document.body.setPointerCapture === 'function') {
      document.body.setPointerCapture(pointerId);
    }
    currentX = event.clientX;
    held = false;
    cancelled = false;
    clearTimeout(timer);
    timer = setTimeout(() => {
      held = true;
      timer = null;
      onHold();
      updateFromPointer({ clientX: currentX });
    }, ms);
  };

  const move = event => {
    if (event.pointerId !== pointerId) return;
    currentX = event.clientX;
    if (held) updateFromPointer(event);
  };

  const end = event => {
    if (event.pointerId !== pointerId) return;
    clearTimeout(timer);
    timer = null;
    if (held) {
      updateFromPointer(event);
      input.dispatchEvent(new Event('change', { bubbles: true }));
      onRelease();
    } else if (!cancelled) {
      onTap();
    }
    pointerId = null;
  };

  const cancel = event => {
    if (event.pointerId !== pointerId) return;
    clearTimeout(timer);
    timer = null;
    if (held) onRelease();
    cancelled = true;
    pointerId = null;
  };

  el.addEventListener('pointerdown', start);
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', cancel);
}

bindHold(
  document.getElementById('btnLock'),
  3000,
  () => showToast('Hold 3 seconds to lock / unlock'),
  () => { locked = !locked; showToast(locked ? 'Controls locked' : 'Controls unlocked'); renderAll(); }
);

let tapCount = 0;
let lastTapAt = 0;
document.getElementById('appRoot').addEventListener('pointerup', (e) => {
  if (e.target.closest('button, input, md-filled-button, md-filled-tonal-button, md-outlined-button, md-text-button, md-icon-button, md-filled-tonal-icon-button, md-outlined-icon-button, .lamp-tile, .slot-map')) return;
  const now = Date.now();
  tapCount = (now - lastTapAt < 500) ? tapCount + 1 : 1;
  lastTapAt = now;
  if (tapCount >= 3) { tapCount = 0; panicReset(); }
});

function toggleCtSlider(show) {
  document.getElementById('ctButtons').style.display = show ? 'none' : 'grid';
  document.getElementById('ctSliderWrap').style.display = show ? 'flex' : 'none';
  document.getElementById('ctHint').textContent = show ? 'Sliding' : 'Hold to slide';
}

function toggleBrSlider(show) {
  document.getElementById('brButtons').style.display = show ? 'none' : 'grid';
  document.getElementById('brSliderWrap').style.display = show ? 'flex' : 'none';
  document.getElementById('brHint').textContent = show ? 'Sliding' : 'Hold to slide';
}

const ctSlider = document.getElementById('ctSlider');
const brSlider = document.getElementById('brSlider');
const ctSliderFill = document.getElementById('ctSliderFill');
const brSliderFill = document.getElementById('brSliderFill');
const ctSliderThumb = document.getElementById('ctSliderThumb');
const ctSliderVal = document.getElementById('ctSliderVal');
const brSliderVal = document.getElementById('brSliderVal');

function updateSliderValue(input, label, text, tint) {
  const min = Number(input.min);
  const max = Number(input.max);
  const value = Number(input.value);
  const percent = input === ctSlider
    ? ((value - min) / (max - min)) * 100
    : (value / max) * 100;
  const fill = document.getElementById(input === ctSlider ? 'ctSliderFill' : 'brSliderFill');
  label.textContent = text;
  fill.style.width = `${percent}%`;
  fill.style.setProperty('--slider-tint', tint);
  if (input === ctSlider) ctSliderThumb.style.left = `${100 - percent}%`;
}

document.querySelectorAll('#ctButtons .seg-btn').forEach(btn => {
  const val = Number(btn.dataset.ct);
  bindSliderHold(
    btn,
    200,
    ctSlider,
    () => setColorForSelection(val, true),
    () => {
      ctSlider.value = getSlotState(focusIndex()).color;
      updateSliderValue(ctSlider, ctSliderVal, `${kelvinOf(Number(ctSlider.value))}K`, lampColorCss(Number(ctSlider.value)));
      toggleCtSlider(true);
    },
    () => toggleCtSlider(false)
  );
});

document.querySelectorAll('#brButtons .seg-btn').forEach(btn => {
  const val = Number(btn.dataset.br);
  bindSliderHold(
    btn,
    200,
    brSlider,
    () => setBrightnessForSelection(val, true),
    () => {
      brSlider.value = getSlotState(focusIndex()).brightness;
      const color = lampColorCss(getSlotState(focusIndex()).color);
      updateSliderValue(brSlider, brSliderVal, `${Number(brSlider.value)}%`, color);
      toggleBrSlider(true);
    },
    () => toggleBrSlider(false)
  );
});

ctSlider.addEventListener('input', e => {
  const v = Number(e.target.value);
  updateSliderValue(ctSlider, ctSliderVal, `${kelvinOf(v)}K`, lampColorCss(v));
  setColorForSelection(v, false);
});
ctSlider.addEventListener('change', e => setColorForSelection(Number(e.target.value), true));

brSlider.addEventListener('input', e => {
  const v = Number(e.target.value);
  updateSliderValue(brSlider, brSliderVal, `${v}%`, lampColorCss(getSlotState(focusIndex()).color));
  setBrightnessForSelection(v, false);
});
brSlider.addEventListener('change', e => setBrightnessForSelection(Number(e.target.value), true));

function toggleFxOpt(key) {
  fxSettings[key] = !fxSettings[key];
  if (key === 'multicolor' && fxSettings.multicolor) fxSettings.alternate = false;
  if (key === 'alternate' && fxSettings.alternate) fxSettings.multicolor = false;
  const group = leadGroup;
  if (group) {
    if (key === 'invert') group.settings.invert = fxSettings.invert;
    else restartGroup(group);
  }
  renderAll();
}

function setFxMode(m) {
  fxSettings.mode = m;
  const group = leadGroup;
  if (group) restartGroup(group);
  renderAll();
}

function changeFlashCount(delta) {
  fxSettings.flashCount = Math.max(1, Math.min(10, fxSettings.flashCount + delta));
  const group = leadGroup;
  if (group) {
    if (group.id === 'TRIPLE_STROBE' || group.id === 'STACK') restartGroup(group);
    else group.settings.flashCount = fxSettings.flashCount;
  }
  renderAll();
}

document.getElementById('fxSpeedSlider').addEventListener('input', e => {
  fxSettings.speed = Number(e.target.value) / 100;
  const progress = ((Number(e.target.value) - Number(e.target.min)) / (Number(e.target.max) - Number(e.target.min))) * 100;
  e.target.style.setProperty('--slider-progress', `${progress}%`);
  const group = leadGroup;
  if (group) group.settings.speed = fxSettings.speed;
  renderAll();
});

/* ============================================================================
 * 8. SETUP & WEB BLUETOOTH PAIRING
 * ==========================================================================*/
async function pairNewLamp() {
  if (!navigator.bluetooth) {
    showToast('Web Bluetooth not supported in this browser');
    return;
  }
  try {
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ services: [Protocol.SERVICE_UUID] }],
      optionalServices: [Protocol.SERVICE_UUID]
    });
    let link = links.get(device.id);
    if (!link) {
      link = new LampLink(device);
      links.set(device.id, link);
    }
    appState.deviceNames[device.id] = link.name;
    await link.connect();

    const alreadyInSlot = appState.slots.some(s => s.deviceId === device.id);
    if (!alreadyInSlot) {
      const idx = targetSlotForAssign ?? appState.slots.findIndex(s => !s.deviceId);
      if (idx >= 0) {
        assignDeviceToSlot(idx, device.id);
        targetSlotForAssign = appState.slots.findIndex(s => !s.deviceId);
      }
    }
    renderAll();
  } catch (e) {
    bleLog(`Pair cancelled/error: ${e.message}`);
  }
}

function assignDeviceToSlot(slotIdx, deviceId) {
  appState.slots.forEach(s => { if (s.deviceId === deviceId) s.deviceId = null; });
  if (appState.slots[slotIdx]) {
    appState.slots[slotIdx].deviceId = deviceId;
    saveConfig();
    const link = links.get(deviceId);
    if (link && link.state === 'READY') {
      const st = getSlotState(slotIdx);
      link.sendColor(st.color, isSlotOn(slotIdx) ? st.brightness : 0, appState.offByte);
    }
  }
  renderAll();
}

function renameSlot(idx) {
  const s = appState.slots[idx];
  const next = prompt(`Rename "${s.name}" (leave empty for default):`, s.name);
  if (next === null) return;
  const trimmed = next.trim();
  if (!trimmed) {
    s.customName = false;
    s.name = defaultSlotName(appState.rows, appState.cols, s.row, s.col);
  } else {
    s.customName = true;
    s.name = trimmed.slice(0, 24);
  }
  saveConfig();
  renderAll();
}

async function blinkDevice(deviceId) {
  const link = links.get(deviceId);
  if (!link || link.state !== 'READY') {
    showToast('Connect lamp first');
    return;
  }
  const slotIdx = appState.slots.findIndex(s => s.deviceId === deviceId);
  const restore = slotIdx >= 0 ? getSlotState(slotIdx) : { color: 100, brightness: 100 };
  const restoreBr = slotIdx >= 0 && !isSlotOn(slotIdx) ? 0 : restore.brightness;
  showToast('Blinking...');
  for (let i = 0; i < 2; i++) {
    link.sendColor(100, 0, appState.offByte);
    await new Promise(r => setTimeout(r, 350));
    link.sendColor(100, 100, appState.offByte);
    await new Promise(r => setTimeout(r, 350));
  }
  link.sendColor(restore.color, restoreBr, appState.offByte);
}

function setGrid(rows, cols) {
  appState.slots.forEach((_, i) => {
    cancelFade(i);
    delete livePreview[i];
  });
  const old = appState.slots;
  const next = [];
  for (let i = 0; i < rows * cols; i++) {
    const r = Math.floor(i / cols);
    const c = i % cols;
    const prev = old[i];
    next.push({
      index: i,
      row: r,
      col: c,
      name: (prev && prev.customName) ? prev.name : defaultSlotName(rows, cols, r, c),
      customName: Boolean(prev && prev.customName),
      deviceId: prev ? prev.deviceId : null,
      color: prev ? prev.color : 100,
      brightness: prev ? prev.brightness : 100
    });
  }
  appState.rows = rows;
  appState.cols = cols;
  appState.slots = next;
  selection = null;
  saveConfig();
  renderAll();
}

function setOffByte(v) {
  appState.offByte = v;
  saveConfig();
  renderAll();
}

/* ============================================================================
 * 9. RENDERING
 * ==========================================================================*/
const DICE_PIPS = {
  0: [4],
  1: [2, 6],
  2: [2, 4, 6],
  3: [0, 2, 6, 8]
};

function renderNowAndGridOnly() {
  const sel = selectedIndices();
  const focus = focusIndex();
  const st = getSlotState(focus);
  const pv = livePreview[focus];
  const activeGroup = leadGroup || runningGroups[0];
  const anyOn = sel.some(i => isSlotOn(i));

  const dispColor = pv ? pv.color : st.color;
  const dispBright = pv ? pv.brightness : (anyOn ? st.brightness : 0);
  const titleEl = document.getElementById('nowTitle');
  if (activeGroup) {
    const fxName = activeGroup.demoTitle || effectTitle(activeGroup.id, activeGroup.settings.flashCount);
    titleEl.textContent = `${fxName} · ${kelvinOf(st.color)}K`;
  } else if (!anyOn) {
    titleEl.textContent = 'Lights off';
  } else {
    titleEl.textContent = `${colorLabel(st.color)} · ${Math.round(st.brightness)}%`;
  }
  const swatch = document.getElementById('nowSwatch');
  swatch.style.background = dispBright > 0 ? lampColorCss(dispColor) : 'var(--surface-highest)';
  swatch.style.opacity = brightnessOpacity(dispBright);

  const grid = document.getElementById('lampGrid');
  grid.style.gridTemplateColumns = `repeat(${appState.cols}, 1fr)`;
  grid.classList.toggle('is-animating', runningGroups.length > 0 || Object.keys(livePreview).length > 0);
  const compact = appState.slots.length > 4;

  appState.slots.forEach((slot, i) => {
    const tile = grid.children[i];
    if (!tile) return;
    const spv = livePreview[i];
    const col = spv ? spv.color : slot.color;
    const br = spv ? spv.brightness : (isSlotOn(i) ? slot.brightness : 0);
    const assigned = Boolean(slot.deviceId);
    const link = assigned ? links.get(slot.deviceId) : null;
    const isSel = sel.includes(i);
    const isOn = br > 0 && (assigned || Boolean(spv) || isSlotOn(i));
    const tint = lampColorCss(col);

    tile.className = 'lamp-tile' + (compact ? ' compact' : '');
    if (isSel) {
      const mix = isOn ? (18 + 17 * (br / 100)) : 12;
      tile.style.background = `color-mix(in srgb, var(--surface-high), ${tint} ${mix.toFixed(0)}%)`;
    } else {
      tile.style.background = 'var(--surface-high)';
    }

    const dotClass = !assigned ? 'unassigned' : (link?.state === 'READY' ? 'green' : (link?.state === 'CONNECTING' ? 'warn' : 'red'));
    tile.querySelector('.dot').className = 'dot ' + dotClass;
    tile.querySelector('.tile-br').textContent = isOn ? `${Math.round(br)}%` : '';

    const bulb = tile.querySelector('.bulb-icon');
    bulb.textContent = isOn ? 'lightbulb' : 'light_off';
    bulb.classList.toggle('filled', isOn);
    bulb.style.color = isOn ? tint : 'var(--muted)';
    bulb.style.opacity = isOn ? '1' : (assigned ? '0.7' : '0.3');
  });

  const fxDots = document.getElementById('fxPreviewDots');
  if (fxDots) {
    fxDots.innerHTML = appState.slots.map((s, i) => {
      const spv = livePreview[i];
      const br = spv ? spv.brightness : (isSlotOn(i) ? s.brightness : 0);
      const col = spv ? spv.color : s.color;
      return `<div style="width:24px;height:24px;border-radius:50%;background:${br > 0 ? lampColorCss(col) : 'var(--surface-highest)'};opacity:${brightnessOpacity(br)}"></div>`;
    }).join('');
  }
  const previewTitle = document.getElementById('fxPreviewTitle');
  if (previewTitle) {
    previewTitle.textContent = activeGroup
      ? (activeGroup.demoTitle || effectTitle(activeGroup.id, activeGroup.settings.flashCount))
      : 'Off (solid light)';
  }
}

function renderAll() {
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
  document.getElementById('iosBanner').style.display = (isIOS && !navigator.bluetooth) ? 'flex' : 'none';

  const assignedSlots = appState.slots.filter(s => s.deviceId);
  const readyCount = assignedSlots.filter(s => links.get(s.deviceId)?.state === 'READY').length;
  const scanChip = document.getElementById('btnScanChip');
  const topDot = document.getElementById('topDot');
  const topStatus = document.getElementById('topStatus');
  if (assignedSlots.length === 0) {
    scanChip.className = 'chip empty';
    topDot.className = 'dot';
    topStatus.textContent = 'Set up · Scan';
  } else {
    scanChip.className = 'chip';
    topDot.className = 'dot ' + (readyCount === assignedSlots.length ? 'green' : 'warn');
    topStatus.textContent = `${readyCount}/${assignedSlots.length} · Scan`;
  }

  const sel = selectedIndices();
  const powerOn = sel.some(i => isSlotOn(i));
  const pBtn = document.getElementById('btnPower');
  pBtn.disabled = sel.length === 0;
  pBtn.selected = powerOn;
  pBtn.className = 'power-btn' + (powerOn ? ' on' : '');

  const grid = document.getElementById('lampGrid');
  if (grid.children.length !== appState.slots.length) {
    grid.innerHTML = '';
    appState.slots.forEach((slot, i) => {
      const tile = document.createElement('div');
      tile.innerHTML = `
        <div class="tile-top">
          <div class="tile-status"><span class="dot"></span><span class="tile-br"></span></div>
          <md-icon-button class="tile-edit" title="Rename" aria-label="Rename">
            <md-icon>edit</md-icon>
          </md-icon-button>
        </div>
        <div class="tile-center">
          <span class="material-symbols-rounded bulb-icon">lightbulb</span>
          <div class="tile-name"></div>
          <div class="tile-sub"></div>
        </div>
      `;
      tile.addEventListener('click', e => {
        if (e.target.closest('.tile-edit')) { renameSlot(i); return; }
        toggleTile(i);
      });
      grid.appendChild(tile);
    });
  }
  appState.slots.forEach((slot, i) => {
    const tile = grid.children[i];
    tile.querySelector('.tile-name').textContent = slot.name;
    tile.querySelector('.tile-name').style.color = slot.deviceId ? 'var(--text)' : 'var(--muted)';
    tile.querySelector('.tile-sub').textContent = slot.deviceId ? '' : 'Not assigned';
  });

  const lockFab = document.getElementById('btnLock');
  lockFab.style.display = appState.slots.length > 1 ? 'grid' : 'none';
  lockFab.className = 'lock-fab' + (locked ? ' locked' : '');

  const allSel = sel.length === appState.slots.length;
  const selAllBtn = document.getElementById('btnSelectAll');
  selAllBtn.className = 'chip' + (allSel ? ' tonal' : ' empty');
  selAllBtn.toggleAttribute('has-icon', allSel);
  selAllBtn.innerHTML = (allSel ? '<md-icon slot="icon">check</md-icon>' : '') + '<span>Select all</span>';
  selAllBtn.disabled = locked;
  document.getElementById('selCount').textContent = `${sel.length} of ${appState.slots.length}`;

  const outOfSync = sel.length > 1 && sel.some(i => {
    const a = getSlotState(sel[0]);
    const b = getSlotState(i);
    const gA = runningGroups.findIndex(g => g.targets.includes(sel[0]));
    const gB = runningGroups.findIndex(g => g.targets.includes(i));
    return Math.abs(a.color - b.color) > 0.5 || Math.abs(a.brightness - b.brightness) > 0.5 || gA !== gB;
  });
  document.getElementById('btnSync').style.display = outOfSync ? 'inline-flex' : 'none';

  document.getElementById('stateDot').className = 'dot ' + (locked ? 'warn' : (powerOn ? 'green' : 'red'));
  document.getElementById('stateText').textContent = locked ? 'Locked' : (powerOn ? 'On' : 'Off');

  const pRow = document.getElementById('presetRow');
  pRow.innerHTML = '';
  for (let n = 0; n < 4; n++) {
    const p = appState.presets[n];
    const btn = document.createElement('md-filled-tonal-button');
    btn.className = 'seg-btn' + (p ? '' : ' preset-empty');
    btn.disabled = locked;
    if (p && p.states[0]) {
      const c = lampColorCss(p.states[0].color);
      btn.style.border = `1.5px solid ${c}66`;
    }
    const pipsHtml = Array.from({ length: 9 }, (_, k) =>
      `<span class="pip" style="visibility:${DICE_PIPS[n].includes(k) ? 'visible' : 'hidden'}"></span>`
    ).join('');
    btn.innerHTML = `<div class="pips">${pipsHtml}</div>` + (p?.effect ? `<span class="preset-badge">FX</span>` : '');
    bindHold(btn, 450, () => applyPreset(n), () => savePreset(n));
    pRow.appendChild(btn);
  }

  const fState = getSlotState(focusIndex());
  const colorButtons = Array.from(document.querySelectorAll('#ctButtons .seg-btn'));
  const nearestColor = colorButtons.reduce((nearest, button) => {
    const value = Number(button.dataset.ct);
    return Math.abs(value - fState.color) < Math.abs(nearest - fState.color) ? value : nearest;
  }, Number(colorButtons[0]?.dataset.ct ?? 100));
  colorButtons.forEach(button => {
    button.disabled = locked;
    const value = Number(button.dataset.ct);
    const active = value === nearestColor;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
    button.querySelector('span').textContent = `${kelvinOf(active ? fState.color : value)}K`;
  });
  const brightnessButtons = Array.from(document.querySelectorAll('#brButtons .seg-btn'));
  brightnessButtons.forEach(button => { button.disabled = locked; });
  const nearestBrightness = brightnessButtons.reduce((nearest, button) => {
    const value = Number(button.dataset.br);
    return Math.abs(value - fState.brightness) < Math.abs(nearest - fState.brightness) ? value : nearest;
  }, Number(brightnessButtons[0]?.dataset.br ?? 100));
  brightnessButtons.forEach(button => {
    const value = Number(button.dataset.br);
    const active = value === nearestBrightness;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
    button.textContent = `${active ? Math.round(fState.brightness) : value}%`;
  });

  const activeGroup = leadGroup || runningGroups[0];
  const openFxBtn = document.getElementById('btnOpenEffects');
  const stopMainBtn = document.getElementById('btnMainStop');
  if (activeGroup) {
    const fxName = activeGroup.demoTitle || effectTitle(activeGroup.id, activeGroup.settings.flashCount);
    openFxBtn.textContent = `${fxName} running · Open`;
    stopMainBtn.style.display = 'flex';
  } else {
    openFxBtn.textContent = 'Effects & strobe';
    stopMainBtn.style.display = 'none';
  }

  document.getElementById('optMulti').classList.toggle('active', fxSettings.multicolor);
  document.getElementById('optAlt').classList.toggle('active', fxSettings.alternate);
  document.getElementById('optInv').classList.toggle('active', fxSettings.invert);
  document.getElementById('optMulti').setAttribute('aria-pressed', String(fxSettings.multicolor));
  document.getElementById('optAlt').setAttribute('aria-pressed', String(fxSettings.alternate));
  document.getElementById('optInv').setAttribute('aria-pressed', String(fxSettings.invert));
  document.getElementById('lblFlashCount').textContent = fxSettings.flashCount;
  document.getElementById('modeIndep').classList.toggle('active', fxSettings.mode === 'INDEPENDENT');
  document.getElementById('modeSync').classList.toggle('active', fxSettings.mode === 'SYNCED');
  document.getElementById('modeIndep').setAttribute('aria-pressed', String(fxSettings.mode === 'INDEPENDENT'));
  document.getElementById('modeSync').setAttribute('aria-pressed', String(fxSettings.mode === 'SYNCED'));

  const ms = speedToMs(fxSettings.speed);
  document.getElementById('lblSpeedInfo').textContent = `${(1000 / ms).toFixed(1)} Hz · ${ms} ms`;
  document.getElementById('fxSpeedSlider').value = Math.round(fxSettings.speed * 100);
  const speedSlider = document.getElementById('fxSpeedSlider');
  speedSlider.style.setProperty('--slider-progress', `${speedSlider.value}%`);
  document.getElementById('fxPreviewTitle').textContent = activeGroup
    ? (activeGroup.demoTitle || effectTitle(activeGroup.id, activeGroup.settings.flashCount))
    : 'Off (solid light)';

  const fxGrid = document.getElementById('fxGrid');
  fxGrid.innerHTML = '';
  EFFECTS.forEach(fx => {
    const btn = document.createElement('md-filled-tonal-button');
    const isRunning = leadGroup?.id === fx.id;
    btn.className = 'fx-tile' + (isRunning ? ' active' : '');
    const duplicate = duplicateEffect(fx.id);
    const subtitle = duplicate
      ? `= ${effectTitle(duplicate)} · ${appState.rows}×${appState.cols}`
      : (fx.subtitle || '').replace(/#/g, fxSettings.flashCount);
    if (duplicate) btn.classList.add('duplicate');
    btn.setAttribute('aria-pressed', String(isRunning));
    btn.setAttribute('aria-label', `${effectTitle(fx.id)}${subtitle ? `, ${subtitle}` : ''}`);
    btn.title = subtitle;
    btn.innerHTML = `<span class="fx-content"><md-icon>${fx.icon}</md-icon><span>${effectTitle(fx.id)}</span></span>`;
    bindEffectTile(btn, fx.id);
    fxGrid.appendChild(btn);
  });

  // Grid layout preset highlight
  const layoutLabels = ['1x2', '2x2', '1x4', '2x4'];
  const curLayout = `${appState.rows}x${appState.cols}`;
  document.querySelectorAll('#gridPresets .seg-btn').forEach((b, idx) => {
    b.classList.toggle('active', layoutLabels[idx] === curLayout);
  });

  const setupGrid = document.getElementById('setupGrid');
  setupGrid.style.gridTemplateColumns = `repeat(${appState.cols}, 1fr)`;
  setupGrid.innerHTML = '';
  appState.slots.forEach((slot, i) => {
    const dev = slot.deviceId ? links.get(slot.deviceId) : null;
    const div = document.createElement('div');
    div.className = 'slot-map' + (slot.deviceId ? ' filled' : '') + (targetSlotForAssign === i ? ' targeted' : '');
    div.innerHTML = `
      <div style="display:flex;align-items:center;gap:10px;">
        <span class="dot ${dev?.state === 'READY' ? 'green' : (slot.deviceId ? 'warn' : '')}"></span>
        <div>
          <div style="font-weight:500;font-size:0.95rem;">${escapeHtml(slot.name)}</div>
          <div style="font-size:0.76rem;color:var(--muted);">${escapeHtml(dev ? dev.name : (slot.deviceId ? (appState.deviceNames[slot.deviceId] || 'Paired') : 'Tap to target'))}</div>
        </div>
      </div>
      <span class="material-symbols-rounded" style="font-size:18px;color:var(--muted);">edit</span>
    `;
    div.onclick = () => { targetSlotForAssign = (targetSlotForAssign === i) ? null : i; renderAll(); };
    setupGrid.appendChild(div);
  });

  document.getElementById('setupTargetHint').textContent =
    targetSlotForAssign !== null ? `Target: ${appState.slots[targetSlotForAssign]?.name}` : '';

  const devList = document.getElementById('deviceList');
  devList.innerHTML = '';
  const knownIds = new Set([...links.keys(), ...Object.keys(appState.deviceNames)]);
  if (knownIds.size === 0) {
    devList.innerHTML = `<div class="sec-hint">No lamps paired yet. Tap "Scan" above while your headlights are powered on.</div>`;
  } else {
    knownIds.forEach(id => {
      const link = links.get(id);
      const name = link?.name || appState.deviceNames[id] || 'KLightPlus Lamp';
      const slot = appState.slots.find(s => s.deviceId === id);
      const row = document.createElement('div');
      row.className = 'dev-row';
      row.innerHTML = `
        <div style="display:flex;align-items:center;gap:12px;">
          <span class="material-symbols-rounded" style="color:var(--muted);">bluetooth</span>
          <span class="dot ${link?.state === 'READY' ? 'green' : 'warn'}"></span>
          <div style="flex:1;">
            <div style="font-weight:500;">${escapeHtml(name)} ${link?.isMax ? '· MAX' : ''}</div>
            <div style="font-size:0.78rem;color:var(--muted);">${slot ? escapeHtml(slot.name) : 'Unassigned'}</div>
          </div>
        </div>
        <div class="dev-actions">
          <span class="badge-lamp">Lamp</span>
          <md-outlined-button class="mini-btn" style="margin-left:auto;" data-action="blink">Blink</md-outlined-button>
          ${!link || link.state !== 'READY'
            ? `<md-filled-tonal-button class="mini-btn fill" onclick="pairNewLamp()">Connect</md-filled-tonal-button>`
            : `<span class="badge-ok">Connected</span>`}
          <md-filled-tonal-button class="mini-btn fill" data-action="assign">
            Assign${targetSlotForAssign !== null ? ' → ' + escapeHtml(appState.slots[targetSlotForAssign]?.name || '') : ''}
          </md-filled-tonal-button>
        </div>
      `;
      row.querySelector('[data-action="blink"]').addEventListener('click', () => blinkDevice(id));
      row.querySelector('[data-action="assign"]').addEventListener('click', () => {
        assignDeviceToSlot(targetSlotForAssign ?? 0, id);
      });
      devList.appendChild(row);
    });
  }

  const accDots = document.getElementById('accentDots');
  accDots.innerHTML = '';
  ACCENT_PRESETS.forEach(([label, hex]) => {
    const d = document.createElement('button');
    d.className = 'acc-dot' + (appState.accent.toLowerCase() === hex.toLowerCase() ? ' active' : '');
    d.style.background = hex;
    d.title = label;
    d.onclick = () => { applyAccent(hex); renderAll(); };
    accDots.appendChild(d);
  });

  document.getElementById('offByte0').classList.toggle('active', appState.offByte === 0);
  document.getElementById('offByte1').classList.toggle('active', appState.offByte === 1);

  renderNowAndGridOnly();
}

Object.assign(window, {
  openView,
  togglePower,
  selectAll,
  syncSelection,
  stopAllEffects,
  toggleFxOpt,
  changeFlashCount,
  setFxMode,
  setGrid,
  setOffByte,
  pairNewLamp,
});

renderAll();
