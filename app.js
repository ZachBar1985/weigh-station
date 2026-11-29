/* Weigh Station - scan a barcode, weigh it N times on an Etekcity ESN00 scale,
 * send every weighing to a shared Google Sheet (which assigns the SKU).
 * Runs in Chrome on Android, or the Bluefy browser on iPhone/iPad. Add ?demo to the URL for a simulated scale.
 */
'use strict';

const CFG = Object.assign({ sheetUrl: '', targetWeighings: 5, packagingLevels: ['each', 'inner', 'case'] },
                          window.APP_CONFIG || {});
const DEMO = new URLSearchParams(location.search).has('demo');
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------ per-device storage (best effort)
const store = {
  get(k, d) { try { const v = localStorage.getItem('ws.' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('ws.' + k, JSON.stringify(v)); } catch (e) { /* private mode */ } },
};
const settings = {
  station: store.get('station', ''),
  sheetUrl: store.get('sheetUrl', '') || CFG.sheetUrl,
  target: store.get('target', CFG.targetWeighings),
  autoSave: store.get('autoSave', true),
  level: store.get('level', CFG.packagingLevels[0] || 'each'),
};

// ------------------------------------------------------------ scale packet decoding (verified on a real ESN00)
// fe ef c0 a2 d0 05 | b6 | b7 b8 = weight, big-endian, 0.1 g | b9 unit (0 = g) | b10 stable | b11 checksum
function parsePacket(b) {
  if (b.length !== 12 || b[0] !== 0xfe || b[1] !== 0xef || b[2] !== 0xc0 || b[3] !== 0xa2 || b[4] !== 0xd0) return null;
  let sum = 0;
  for (let i = 4; i < 11; i++) sum += b[i];
  if ((sum & 0xff) !== b[11]) return null;
  return { grams: ((b[7] << 8) | b[8]) / 10, flag6: b[6], unit: b[9], stable: b[10] === 1 };
}
function makePacket(grams, stable) {           // used by demo mode and self-test
  const raw = Math.max(0, Math.round(grams * 10));
  const b = [0xfe, 0xef, 0xc0, 0xa2, 0xd0, 0x05, 0x00, (raw >> 8) & 0xff, raw & 0xff, 0x00, stable ? 1 : 0, 0];
  let sum = 0;
  for (let i = 4; i < 11; i++) sum += b[i];
  b[11] = sum & 0xff;
  return new Uint8Array(b);
}

const STABLE_PACKETS = 3;
const ZERO_G = 0.5;
const scale = { device: null, connected: false, connecting: false, grams: null, stable: false, stableCount: 0,
                flag6: 0, unit: 0, zeroSeen: true };

function onPacket(bytes) {
  const p = parsePacket(bytes);
  if (!p) return;
  const same = p.stable && scale.stable && p.grams === scale.grams;
  scale.stableCount = same ? scale.stableCount + 1 : (p.stable ? 1 : 0);
  Object.assign(scale, p);
  if (Math.abs(p.grams) < ZERO_G) scale.zeroSeen = true;
  onScaleChange();
}
function readyReading() {
  if (!scale.connected || scale.grams == null) return null;
  if (scale.stableCount < STABLE_PACKETS || scale.grams < ZERO_G) return null;
  if (scale.flag6 || scale.unit || !scale.zeroSeen) return null;
  return scale.grams;
}

// ------------------------------------------------------------ Bluetooth connection
async function connectScale() {
  if (DEMO) { demo.connect(); return; }
  if (!navigator.bluetooth) {
    toast(/iPhone|iPad|iPod|Macintosh/.test(navigator.userAgent)
      ? 'On iPhone/iPad, open this page in the Bluefy browser to use the scale.'
      : 'This browser has no Bluetooth. Use Chrome on Android.');
    return;
  }
  try {
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: 'Etekcity' }, { services: [0x1910] }],
      optionalServices: [0x1910],
    });
    if (scale.device && scale.device !== device) {
      try { scale.device.gatt.disconnect(); } catch (e) { /* ignore */ }
    }
    if (scale.device !== device) scale.label = '';
    scale.device = device;
    device.addEventListener('gattserverdisconnected', onDisconnected);
    await gattConnect();
  } catch (e) {
    if (e && e.name === 'NotFoundError') return;   // user closed the picker
    toast('Scale connection failed: ' + (e && e.message || e));
    setScaleState();
  }
}
async function gattConnect() {
  scale.connecting = true; setScaleState();
  try {
    const server = await scale.device.gatt.connect();
    const svc = await server.getPrimaryService(0x1910);
    const ch = await svc.getCharacteristic(0x2c12);
    ch.addEventListener('characteristicvaluechanged', (ev) => {
      const v = ev.target.value;
      onPacket(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    });
    await ch.startNotifications();
    scale.connected = true;
    if (!scale.label) scale.label = await readScaleLabel(svc);
    announceScale();
  } finally {
    scale.connecting = false; setScaleState(); render();
  }
}
// The scale's own address (read-only characteristic 0x2c10) tells identical scales apart.
// Shown as its last two bytes, e.g. "5F:A8", the same on every phone/tablet. Read only, never written.
async function readScaleLabel(svc) {
  try {
    const v = await (await svc.getCharacteristic(0x2c10)).readValue();
    let b = Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    if (b.length < 6) return '';
    b = b.slice(0, 6);
    // stored either as printed (D0:5C:…) or byte-reversed (…:5C:D0); this model's addresses start D0:5C
    if (b[5] === 0xd0 && b[4] === 0x5c && b[0] !== 0xd0) b.reverse();
    return b.slice(4).map((x) => x.toString(16).toUpperCase().padStart(2, '0')).join(':');
  } catch (e) { return ''; }
}
function announceScale() {
  const label = scale.label;
  const last = store.get('lastScale', '');
  if (label && last && label !== last) {
    toast(`Connected to scale ${label}. Last time this device used scale ${last}. Is this the right one?`, 7000);
  } else {
    toast(label ? `Connected to scale ${label}` : 'Scale connected');
  }
  if (label) store.set('lastScale', label);
}
let reconnectTimer = null;
function onDisconnected() {
  scale.connected = false; scale.grams = null; scale.stableCount = 0;
  setScaleState(); render();
  clearTimeout(reconnectTimer);
  const attempt = async (n) => {
    if (!scale.device || scale.connected) return;
    try { await gattConnect(); } catch (e) { reconnectTimer = setTimeout(() => attempt(n + 1), Math.min(2000 * n, 10000)); }
  };
  reconnectTimer = setTimeout(() => attempt(1), 1000);
}
function setScaleState() {
  const chip = $('scaleChip');
  chip.className = 'chip ' + (scale.connected ? 'ok' : scale.connecting || scale.device ? 'warn' : 'bad');
  $('scaleText').textContent = scale.connected ? (scale.label ? 'Scale ' + scale.label : (scale.device && scale.device.name || 'Scale')) + ' ✓'
    : scale.connecting ? 'Connecting…' : scale.device ? 'Reconnecting… (tap)' : 'Connect scale';
}

// ------------------------------------------------------------ Google Sheet API + offline outbox
class SheetError extends Error {}
async function api(body) {
  if (DEMO) return demo.api(body);
  if (!settings.sheetUrl) throw new SheetError('No Google Sheet link yet. Open Settings (⚙).');
  let res;
  try {
    // no custom headers -> "simple" request, no CORS preflight (Apps Script requirement)
    res = await fetch(settings.sheetUrl, { method: 'POST', body: JSON.stringify(body), redirect: 'follow' });
  } catch (e) {
    throw new Error('offline');                    // network problem: retry later
  }
  if (!res.ok) throw new Error('HTTP ' + res.status);
  let j;
  try { j = await res.json(); } catch (e) { throw new SheetError('The Sheet link did not answer like the weighing script. Check the link in Settings.'); }
  if (!j.ok) { if (j.retry) throw new Error(j.error); throw new SheetError(j.error || 'Sheet error'); }
  return j;
}

let outbox = store.get('outbox', []);              // weighings not yet confirmed by the sheet
let flushing = false, flushTimer = null;
function persistOutbox() { store.set('outbox', outbox); setSyncState(); }
async function flushOutbox() {
  if (flushing) return;
  flushing = true; clearTimeout(flushTimer);
  try {
    while (outbox.length) {
      const rec = outbox[0];
      try {
        const res = await api(rec);
        outbox.shift(); persistOutbox();
        onSaved(rec, res);
      } catch (e) {
        if (e instanceof SheetError) {             // permanent: don't block the queue
          outbox.shift(); persistOutbox();
          onSaveFailed(rec, e.message);
        } else {
          sheetOnline = false; setSyncState();
          flushTimer = setTimeout(flushOutbox, 8000);
          break;
        }
      }
    }
  } finally { flushing = false; }
}
let sheetOnline = null;
function setSyncState() {
  const n = outbox.length;
  const chip = $('syncChip');
  if (DEMO) { chip.className = 'chip warn'; $('syncText').textContent = 'Demo data'; return; }
  if (!settings.sheetUrl) { chip.className = 'chip bad'; $('syncText').textContent = 'No sheet'; return; }
  chip.className = 'chip ' + (n ? 'warn' : sheetOnline === false ? 'bad' : 'ok');
  $('syncText').textContent = n ? n + ' waiting to send' : sheetOnline === false ? 'Offline' : 'Sheet synced';
}

// ------------------------------------------------------------ current product
let cur = null;   // { barcode, sku, isNew, name, baseCount, items:[{id, grams, status}], finished }
let log = store.get('log', []);

function doneCount() { return cur ? cur.baseCount + cur.items.filter((i) => i.status !== 'failed').length : 0; }

async function beginProduct(barcode) {
  stopCamera();
  cur = { barcode, sku: null, isNew: false, name: '', baseCount: 0, items: [], finished: false, lookedUp: false };
  scale.zeroSeen = true;     // an item already on the scale counts as weighing 1
  showView('weigh'); render();
  try {
    const r = await api({ action: 'lookup', barcode });
    if (!cur || cur.barcode !== barcode) return;
    sheetOnline = true; setSyncState();
    cur.sku = r.sku; cur.name = r.product_name || ''; cur.baseCount = r.count || 0; cur.lookedUp = true;
    cur.info = r.info || null;
    cur.isNew = !r.sku;
    if (cur.baseCount >= settings.target) toast(`This product already has ${cur.baseCount} weighings. Extra ones are fine.`);
  } catch (e) {
    if (e instanceof SheetError) toast(e.message);
    else { sheetOnline = false; setSyncState(); }
  }
  render();
}

function saveWeighing(grams) {
  if (!cur) return;
  const rec = {
    action: 'add', id: uid(), barcode: cur.barcode, weight_g: grams, measured_at: localIso(new Date()),
    packaging_level: settings.level, station: settings.station,
  };
  scale.zeroSeen = false;                        // require lifting the item before the next weighing
  cur.items.push({ id: rec.id, grams, status: 'pending' });
  addLog({ id: rec.id, barcode: cur.barcode, sku: cur.sku, grams, n: doneCount(), at: Date.now(), status: 'pending' });
  outbox.push(rec); persistOutbox();
  buzz([60]); beep(1320);
  $('readout').classList.remove('flash'); void $('readout').offsetWidth; $('readout').classList.add('flash');
  if (doneCount() >= settings.target) { cur.finished = true; beep(1760, 0.18); }
  render();
  flushOutbox();
}

function onSaved(rec, res) {
  sheetOnline = true; setSyncState();
  updateLog(rec.id, { status: 'saved', sku: res.sku, n: res.weighing_no });
  if (cur && cur.barcode === rec.barcode) {
    cur.sku = res.sku; cur.isNew = false;
    if (res.product_name) cur.name = res.product_name;
    const it = cur.items.find((i) => i.id === rec.id);
    if (it) it.status = 'saved';
    render();
  }
}
function onSaveFailed(rec, msg) {
  updateLog(rec.id, { status: 'failed' });
  if (cur && cur.barcode === rec.barcode) {
    const it = cur.items.find((i) => i.id === rec.id);
    if (it) it.status = 'failed';
    cur.finished = doneCount() >= settings.target;
    render();
  }
  toast('Not saved: ' + msg);
}

async function undoLast() {
  if (!cur) return;
  const it = [...cur.items].reverse().find((i) => i.status !== 'failed' && i.status !== 'undone');
  if (!it) return;
  const idx = outbox.findIndex((r) => r.id === it.id);
  if (idx >= 0 && !(flushing && idx === 0)) {
    outbox.splice(idx, 1); persistOutbox();
  } else {
    try { await api({ action: 'delete', id: it.id }); }
    catch (e) { toast('Could not undo (offline?). Delete it in the sheet: ' + it.grams.toFixed(1) + ' g'); return; }
  }
  cur.items = cur.items.filter((i) => i !== it);
  cur.finished = doneCount() >= settings.target;
  updateLog(it.id, { status: 'undone' });
  toast('Removed ' + it.grams.toFixed(1) + ' g');
  render();
}

function nextProduct() {
  cur = null;
  showView('scan'); render();
  startCamera();
}

// ------------------------------------------------------------ scale-driven flow
function onScaleChange() {
  renderReadout();
  if (!cur) return;
  if (cur.finished) {
    if (scale.zeroSeen && scale.grams != null && scale.grams < ZERO_G) nextProduct();   // lifted after the last one
    else renderStatus();
    return;
  }
  const g = readyReading();
  if (g != null && settings.autoSave) saveWeighing(g);
  else renderStatus();
}

// ------------------------------------------------------------ camera barcode scanning
const scanner = { running: false, stream: null, detector: null, zx: null };
const FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'itf'];

async function startCamera() {
  if (scanner.running) return;
  const video = $('video');
  try {
    if (!scanner.detector && 'BarcodeDetector' in window) {
      try {
        const supported = await window.BarcodeDetector.getSupportedFormats();
        const use = FORMATS.filter((f) => supported.includes(f));
        if (use.length) scanner.detector = new window.BarcodeDetector({ formats: use });
      } catch (e) { scanner.detector = null; }
    }
    scanner.running = true;
    $('camIdle').hidden = true; $('guide').hidden = false; $('camBtn').textContent = 'Stop camera';
    if (scanner.detector) {
      scanner.stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
      video.srcObject = scanner.stream;
      await video.play();
      detectLoop();
    } else {
      await loadZXing();
      const Z = window.ZXing;
      const hints = new Map();
      hints.set(Z.DecodeHintType.POSSIBLE_FORMATS, [Z.BarcodeFormat.EAN_13, Z.BarcodeFormat.EAN_8, Z.BarcodeFormat.UPC_A,
        Z.BarcodeFormat.UPC_E, Z.BarcodeFormat.CODE_128, Z.BarcodeFormat.CODE_39, Z.BarcodeFormat.ITF]);
      scanner.zx = new Z.BrowserMultiFormatReader(hints, 200);
      await scanner.zx.decodeFromConstraints({ video: { facingMode: { ideal: 'environment' } }, audio: false }, video,
        (result) => { if (result) onDetected(result.getText(), String(Z.BarcodeFormat[result.getBarcodeFormat()]).toLowerCase()); });
    }
  } catch (e) {
    stopCamera();
    toast(e && e.name === 'NotAllowedError' ? 'Camera permission was refused. Allow the camera for this site and try again.'
      : 'Camera could not start: ' + (e && e.message || e));
  }
}
async function detectLoop() {
  const video = $('video');
  while (scanner.running && scanner.detector) {
    try {
      if (video.readyState >= 2) {
        const codes = await scanner.detector.detect(video);
        if (codes.length) { onDetected(codes[0].rawValue, codes[0].format); return; }
      }
    } catch (e) { /* frame not ready */ }
    await sleep(120);
  }
}
function stopCamera() {
  scanner.running = false;
  if (scanner.zx) { try { scanner.zx.reset(); } catch (e) { /* ignore */ } scanner.zx = null; }
  if (scanner.stream) { scanner.stream.getTracks().forEach((t) => t.stop()); scanner.stream = null; }
  const v = $('video'); v.srcObject = null;
  $('camIdle').hidden = false; $('guide').hidden = true; $('camBtn').textContent = 'Start camera';
}
let zxPromise = null;
function loadZXing() {
  if (window.ZXing) return Promise.resolve();
  zxPromise = zxPromise || new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/@zxing/library@0.21.3/umd/index.min.js';
    s.onload = () => resolve(); s.onerror = () => { zxPromise = null; reject(new Error('barcode library did not load (internet?)')); };
    document.head.appendChild(s);
  });
  return zxPromise;
}

// GTIN check digit for EAN-13 / EAN-8 / UPC-A / ITF-14
function gtinValid(code) {
  if (!/^\d+$/.test(code) || ![8, 12, 13, 14].includes(code.length)) return false;
  let sum = 0;
  const digits = code.slice(0, -1).split('').reverse();
  digits.forEach((d, i) => { sum += Number(d) * (i % 2 === 0 ? 3 : 1); });
  return (10 - (sum % 10)) % 10 === Number(code[code.length - 1]);
}
let lastBad = '';
function onDetected(raw, format) {
  if (!scanner.running) return;
  const code = String(raw || '').trim();
  if (!code) return;
  const needsCheck = ['ean_13', 'ean_8', 'upc_a', 'itf'].includes(format);
  if (needsCheck && !gtinValid(code)) {
    if (lastBad !== code) { lastBad = code; }
    if (scanner.detector) setTimeout(detectLoop, 150);   // keep looking
    return;
  }
  buzz([40]); beep(990);
  beginProduct(code);
}

// ------------------------------------------------------------ rendering
function showView(v) {
  $('scanView').hidden = v !== 'scan';
  $('weighView').hidden = v !== 'weigh';
}
function render() {
  setScaleState(); setSyncState();
  $('stationLabel').textContent = settings.station || 'No station name (⚙)';
  if (!cur) { renderLog(); return; }
  $('pCode').textContent = cur.barcode;
  const skuEl = $('pSku');
  skuEl.className = 'sku' + (cur.sku ? '' : ' new');
  skuEl.textContent = cur.sku ? 'SKU ' + cur.sku : (cur.lookedUp ? 'NEW · SKU on save' : 'SKU …');
  $('pName').textContent = cur.name || (cur.lookedUp ? 'Not found online, add the name in the sheet later' : '');
  $('pName').classList.toggle('web', !!cur.name);
  // product info from the web lookup: photo, brand, quantity (all set as text / checked https URL)
  const info = cur.info;
  $('pInfoRow').hidden = !info;
  if (info) {
    const img = $('pImg');
    const url = /^https:\/\//.test(info.image_url || '') ? info.image_url : '';
    if (img.dataset.src !== url) {
      img.dataset.src = url; img.hidden = !url;
      if (url) { img.onerror = () => { img.hidden = true; }; img.src = url; } else img.removeAttribute('src');
    }
    $('pMeta').textContent = [info.brand, info.quantity].filter(Boolean).join(' · ');
    $('pSrc').textContent = info.source ? 'from ' + info.source : '';
  }
  // progress
  const dots = $('dots'); dots.textContent = '';
  const total = Math.max(settings.target, doneCount());
  const pendingIds = new Set(cur.items.filter((i) => i.status === 'pending').map((i) => i.id));
  const live = cur.items.filter((i) => i.status !== 'failed');
  for (let i = 0; i < total; i++) {
    const s = document.createElement('span');
    const localIdx = i - cur.baseCount;
    if (i < cur.baseCount) s.className = 'done';
    else if (localIdx < live.length) s.className = pendingIds.has(live[localIdx].id) ? 'pending' : 'done';
    dots.appendChild(s);
  }
  const b = document.createElement('b'); b.textContent = `${doneCount()}/${settings.target}`; dots.appendChild(b);
  // packaging buttons
  const lv = $('levels');
  lv.querySelectorAll('button').forEach((x) => x.remove());
  CFG.packagingLevels.forEach((name) => {
    const btn = document.createElement('button');
    btn.type = 'button'; btn.textContent = name; btn.setAttribute('aria-pressed', String(name === settings.level));
    btn.onclick = () => { settings.level = name; store.set('level', name); render(); };
    lv.appendChild(btn);
  });
  $('undoBtn').disabled = !cur.items.some((i) => i.status !== 'failed');
  renderReadout(); renderStatus(); renderLog();
}
function renderReadout() {
  const r = $('readout');
  if (!scale.connected || scale.grams == null) {
    $('rNum').textContent = '—'; $('rState').textContent = scale.connected ? 'Waiting for scale…' : 'No scale';
    r.classList.remove('stable'); return;
  }
  $('rNum').textContent = scale.grams.toFixed(1);
  const stable = scale.stableCount >= STABLE_PACKETS;
  r.classList.toggle('stable', stable);
  $('rState').textContent = scale.unit ? 'Not grams' : scale.flag6 ? 'Check tare' : stable ? 'Stable' : 'Settling';
}
function renderStatus() {
  if (!cur) return;
  const st = $('status');
  const set = (cls, text) => { st.className = 'status ' + cls; st.textContent = text; };
  const ready = readyReading();
  $('saveBtn').disabled = cur.finished || ready == null;
  if (!scale.connected) return set('bad', scale.device ? 'Scale disconnected. Switch it on; reconnecting…' : 'Connect the scale (top right).');
  if (cur.finished) return set('ok', `All ${settings.target} weighings done. Lift the item to scan the next product.`);
  if (scale.grams == null) return set('', 'Waiting for the scale…');
  if (scale.unit) return set('warn', 'Switch the scale to grams (unit button).');
  if (scale.flag6) return set('warn', 'Negative reading. Empty the scale and press TARE.');
  if (!scale.zeroSeen) return set('warn', `Lift the item off the scale, then put it back (weighing ${doneCount() + 1} of ${settings.target}).`);
  if (scale.grams < ZERO_G) return set('', `Place the item on the scale (weighing ${doneCount() + 1} of ${settings.target}).`);
  if (!ready) return set('', 'Hold still…');
  return set('ok', settings.autoSave ? 'Saving…' : `Stable at ${ready.toFixed(1)} g. Tap “Save now”.`);
}
function addLog(entry) { log.unshift(entry); log = log.slice(0, 40); store.set('log', log); }
function updateLog(id, patch) {
  const e = log.find((x) => x.id === id);
  if (e) { Object.assign(e, patch); store.set('log', log); renderLog(); }
}
function renderLog() {
  const ul = $('log'); ul.textContent = '';
  const shown = log.filter((e) => e.status !== 'undone').slice(0, 15);
  $('logEmpty').hidden = shown.length > 0;
  shown.forEach((e) => {
    const li = document.createElement('li');
    const t = document.createElement('span'); t.className = 't';
    t.textContent = new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const c = document.createElement('span'); c.className = 'c'; c.textContent = e.barcode;
    const w = document.createElement('span'); w.className = 'w'; w.textContent = e.grams.toFixed(1) + ' g';
    const s = document.createElement('span'); s.className = 's ' + (e.status === 'saved' ? '' : e.status);
    s.textContent = (e.sku ? 'SKU ' + e.sku : 'SKU pending') + ' · #' + (e.n || '?') + ' · ' +
      (e.status === 'saved' ? 'in sheet' : e.status === 'failed' ? 'NOT saved' : 'waiting to send');
    li.append(t, c, w, s); ul.appendChild(li);
  });
}

// ------------------------------------------------------------ small helpers
function uid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (x) => x.toString(16).padStart(2, '0')).join('');
}
// local "YYYY-MM-DD HH:MM:SS" - Google Sheets reads it as a real date/time, so Excel can group by day
function localIso(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
let toastTimer = null;
function toast(msg, ms = 3800) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
function buzz(p) { try { if (navigator.vibrate) navigator.vibrate(p); } catch (e) { /* ignore */ } }
let audioCtx = null;
function beep(freq, dur = 0.09) {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = freq; g.gain.value = 0.08;
    o.connect(g); g.connect(audioCtx.destination); o.start(); o.stop(audioCtx.currentTime + dur);
  } catch (e) { /* no audio */ }
}
let wakeLock = null;
async function keepAwake() {
  try { if ('wakeLock' in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } }
  catch (e) { /* not allowed */ }
}

// ------------------------------------------------------------ demo mode (simulated scale + local "sheet")
const demo = {
  target: 0, shown: 0, timer: null,
  connect() {
    scale.device = { name: 'Demo scale' }; scale.connected = true;
    // fake 0x2c10 read: address D0:5C:00:16:5F:A8 stored byte-reversed, as BLE often does
    const fakeSvc = { getCharacteristic: async () => ({ readValue: async () => new DataView(new Uint8Array([0xa8, 0x5f, 0x16, 0x00, 0x5c, 0xd0]).buffer) }) };
    readScaleLabel(fakeSvc).then((l) => { scale.label = l; announceScale(); setScaleState(); });
    setScaleState(); render();
    clearInterval(this.timer);
    this.timer = setInterval(() => {
      const d = this.target - this.shown;
      this.shown = Math.abs(d) < 0.15 ? this.target : this.shown + d * 0.45;
      onPacket(makePacket(this.shown, this.shown === this.target));
    }, 150);
  },
  place(g) { this.target = Math.round(g * 10) / 10; },
  db() { return store.get('demoDb', { nextSku: 100001, products: {}, rows: [] }); },
  async api(body) {
    await sleep(250);
    const db = this.db();
    if (body.action === 'lookup') {
      const p = db.products[body.barcode];
      const n = db.rows.filter((r) => r.barcode === body.barcode).length;
      // demo: barcodes ending in an even digit "are found online"
      const info = /[02468]$/.test(body.barcode)
        ? { name: 'Demo product ' + body.barcode.slice(-4), brand: 'Demo brand', quantity: '275 g',
            image_url: 'https://images.openfoodfacts.org/images/products/301/762/042/2003/front_en.879.400.jpg', source: 'Open Food Facts (demo)' }
        : null;
      return { ok: true, sku: p ? p.sku : null, product_name: info ? info.name : '', count: n, info };
    }
    if (body.action === 'add') {
      if (db.rows.some((r) => r.id === body.id)) return { ok: true, duplicate: true };
      let isNew = false;
      if (!db.products[body.barcode]) { db.products[body.barcode] = { sku: db.nextSku++ }; isNew = true; }
      db.rows.push({ id: body.id, barcode: body.barcode, g: body.weight_g });
      store.set('demoDb', db);
      const n = db.rows.filter((r) => r.barcode === body.barcode).length;
      return { ok: true, sku: db.products[body.barcode].sku, is_new: isNew, weighing_no: n, count: n };
    }
    if (body.action === 'delete') {
      db.rows = db.rows.filter((r) => r.id !== body.id); store.set('demoDb', db);
      return { ok: true, deleted: true };
    }
    return { ok: false, error: 'unknown' };
  },
};

// ------------------------------------------------------------ settings dialog
function openSettings() {
  $('sStation').value = settings.station; $('sUrl').value = settings.sheetUrl;
  $('sTarget').value = settings.target; $('sAuto').checked = settings.autoSave; $('sMsg').textContent = '';
  $('settings').showModal();
}
$('sTest').addEventListener('click', async () => {
  const url = $('sUrl').value.trim();
  $('sMsg').textContent = 'Testing…';
  try {
    const r = await fetch(url, { method: 'GET', redirect: 'follow' });
    const j = await r.json();
    $('sMsg').textContent = j.ok && j.app === 'product-weighing' ? `Connected to sheet “${j.sheet}”.` : 'That link is not the weighing script.';
  } catch (e) { $('sMsg').textContent = 'Could not reach that link. Check it was deployed with access “Anyone”.'; }
});
$('settingsForm').addEventListener('submit', () => {
  settings.station = $('sStation').value.trim(); store.set('station', settings.station);
  settings.sheetUrl = $('sUrl').value.trim(); store.set('sheetUrl', settings.sheetUrl);
  settings.target = Math.min(20, Math.max(1, parseInt($('sTarget').value, 10) || CFG.targetWeighings)); store.set('target', settings.target);
  settings.autoSave = $('sAuto').checked; store.set('autoSave', settings.autoSave);
  if (cur) cur.finished = doneCount() >= settings.target;
  render(); flushOutbox();
});

// ------------------------------------------------------------ wire up
$('settingsBtn').addEventListener('click', openSettings);
$('scaleChip').addEventListener('click', () => { keepAwake(); connectScale(); });
$('camBtn').addEventListener('click', () => { keepAwake(); scanner.running ? stopCamera() : startCamera(); });
$('manualForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const v = $('manualCode').value.trim();
  if (!v) return;
  if (!/^[\x21-\x7E]{3,64}$/.test(v)) { toast('Barcode can only contain letters, digits and symbols (3–64 characters).'); return; }
  $('manualCode').value = ''; keepAwake(); beginProduct(v);
});
$('saveBtn').addEventListener('click', () => { const g = readyReading(); if (g != null && cur && !cur.finished) saveWeighing(g); });
$('undoBtn').addEventListener('click', undoLast);
$('nextBtn').addEventListener('click', nextProduct);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { wakeLock = null; keepAwake(); flushOutbox(); } });
window.addEventListener('online', flushOutbox);

if (DEMO) {
  $('demoPanel').hidden = false;
  $('demoPlace').onclick = () => demo.place(274 + (Math.random() - 0.5) * 1.2);
  $('demoRandom').onclick = () => demo.place(50 + Math.random() * 900);
  $('demoRemove').onclick = () => demo.place(0);
}
showView('scan'); render(); flushOutbox();
if (!DEMO && !settings.sheetUrl) setTimeout(() => toast('First time here? Open Settings (⚙) and paste the Google Sheet link.'), 600);

// exposed for the self-test
window.__ws = { parsePacket, makePacket, gtinValid, localIso, scale, readyReading };
