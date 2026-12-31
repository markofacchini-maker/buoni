import {
  BACKUP_THRESHOLD,
  addVouchers,
  clearBackupReminder,
  deleteVoucher,
  exportBackup,
  getState,
  markAvailable,
  markUsed,
  requestPersistence,
  restoreBackup,
  saveSettings,
  upgradeRecords,
} from './store.js';
import { extractVouchers } from './pdf-import.js';

const $ = (id) => document.getElementById(id);

// Zona di rispetto del barcode, in moduli, per lato.
const QUIET_MODULES = 10;

// Taglio a cui si riferiscono i conteggi inseriti a mano, in centesimi.
const BASE_SIZE = 1000;

const TAP_GUARD_MS = 700;

const state = {
  vouchers: [],
  settings: { ordered: 0, usedBeforeApp: 0 },
  changesSinceBackup: 0,
  tab: 'all',
  size: null, // filtro per taglio in centesimi, null = tutti
  search: '',
};

const pay = {
  open: false,
  busy: false,
  size: null,
  current: null,
  skipped: new Set(),
  history: [], // buoni segnati usati in questa sessione, per Annulla
  wakeLock: null,
};

// --- Formattazione e calcoli ---

function euro(cents) {
  const whole = cents % 100 === 0;
  return new Intl.NumberFormat('it-IT', {
    style: 'currency',
    currency: 'EUR',
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(cents / 100);
}

function formatDate(iso) {
  const [year, month, day] = iso.split('-');
  return `${day}/${month}/${year}`;
}

function formatDateTime(iso) {
  if (!iso) return 'data non disponibile';
  return new Intl.DateTimeFormat('it-IT', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(iso));
}

function todayIso() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

function byNum(a, b) {
  return a.num - b.num;
}

function byExpiry(a, b) {
  return a.expiry.localeCompare(b.expiry) || byNum(a, b);
}

function isSpendable(voucher, today = todayIso()) {
  return voucher.status === 'available' && voucher.expiry >= today;
}

function isExpired(voucher, today = todayIso()) {
  return voucher.status === 'available' && voucher.expiry < today;
}

// Buoni spendibili, dal più vicino alla scadenza. Senza taglio, tutti.
function spendable(size = null) {
  const today = todayIso();
  return state.vouchers
    .filter((v) => isSpendable(v, today) && (size === null || v.valueCents === size))
    .sort(byExpiry);
}

function sizesOf(vouchers) {
  return [...new Set(vouchers.map((v) => v.valueCents))].sort((a, b) => a - b);
}

function sumCents(vouchers) {
  return vouchers.reduce((sum, v) => sum + v.valueCents, 0);
}

function findVoucher(code) {
  return state.vouchers.find((v) => v.code === code) || null;
}

function plural(count, one, many) {
  return `${count} ${count === 1 ? one : many}`;
}

// --- Stato e schermata principale ---

async function refresh() {
  const next = await getState();
  state.vouchers = next.vouchers;
  state.settings = next.settings;
  state.changesSinceBackup = next.changesSinceBackup;
  renderHome();
}

function renderHome() {
  const available = spendable();
  const lapsed = state.vouchers.filter((v) => isExpired(v)).sort(byNum);

  $('count-available').textContent = available.length;
  $('value-available').textContent = euro(sumCents(available));
  $('btn-use').disabled = available.length === 0;
  renderTotals();

  const noticeExpired = $('notice-expired');
  noticeExpired.hidden = lapsed.length === 0;
  noticeExpired.textContent = `Buoni scaduti, esclusi dai rimasti: ${lapsed.map((v) => `N. ${v.num}`).join(', ')}.`;

  const noticeBackup = $('notice-backup');
  noticeBackup.hidden = state.changesSinceBackup < BACKUP_THRESHOLD;
  noticeBackup.textContent = `${state.changesSinceBackup} modifiche senza backup. Tocca per salvarlo.`;

  renderList();
}

// Una riga per taglio. I conteggi inseriti a mano riguardano i buoni da 10 €.
function renderTotals() {
  const { ordered, usedBeforeApp } = state.settings;
  const sizes = sizesOf(state.vouchers);
  if (usedBeforeApp > 0 && !sizes.includes(BASE_SIZE)) sizes.unshift(BASE_SIZE);
  $('totals-body').replaceChildren(...sizes.map((size) => {
    const before = size === BASE_SIZE ? usedBeforeApp : 0;
    const all = state.vouchers.filter((v) => v.valueCents === size);
    const used = all.filter((v) => v.status === 'used').length + before;
    const row = document.createElement('tr');
    const head = element('th', '', euro(size));
    head.scope = 'row';
    row.append(head, ...[all.length + before, used, spendable(size).length].map((count) => {
      const cell = document.createElement('td');
      cell.append(element('b', '', String(count)), element('small', '', euro(count * size)));
      return cell;
    }));
    return row;
  }));

  const received = usedBeforeApp + state.vouchers.filter((v) => v.valueCents === BASE_SIZE).length;
  const missing = Math.max(0, ordered - received);
  const notes = [];
  if (usedBeforeApp > 0) notes.push(`Compresi ${usedBeforeApp} da ${euro(BASE_SIZE)} usati prima dell'app, senza numero.`);
  if (missing > 0) notes.push(`Ancora da ricevere: ${missing} da ${euro(BASE_SIZE)}.`);
  $('totals-note').hidden = notes.length === 0;
  $('totals-note').textContent = notes.join(' ');
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function chip(label, active, onClick) {
  const button = element('button', active ? 'chip is-active' : 'chip', label);
  button.type = 'button';
  button.setAttribute('aria-pressed', String(active));
  button.addEventListener('click', onClick);
  return button;
}

// Fino a 3 cifre cerca il numero del buono, da 4 in poi una parte del codice.
function matchesSearch(voucher, query) {
  if (!query) return true;
  if (/^\d{1,3}$/.test(query)) return voucher.num === Number(query);
  return voucher.num === Number(query) || voucher.code.toLowerCase().includes(query);
}

function renderList() {
  for (const tab of document.querySelectorAll('.tab')) {
    const active = tab.dataset.tab === state.tab;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', String(active));
  }

  const sizes = sizesOf(state.vouchers);
  if (state.size !== null && !sizes.includes(state.size)) state.size = null;
  $('list-sizes').hidden = sizes.length < 2;
  $('list-sizes').replaceChildren(...[null, ...sizes].map((size) => chip(
    size === null ? 'Tutti i tagli' : euro(size),
    state.size === size,
    () => { state.size = size; renderList(); },
  )));

  const query = state.search.replace(/\s+/g, '').toLowerCase();
  const rows = state.vouchers.filter((v) => (state.tab === 'all' || v.status === state.tab)
    && (state.size === null || v.valueCents === state.size)
    && matchesSearch(v, query));
  rows.sort(state.tab === 'used'
    ? (a, b) => (b.usedAt || '').localeCompare(a.usedAt || '') || byNum(a, b)
    : byNum);

  $('list-count').textContent = rows.length ? `${plural(rows.length, 'buono', 'buoni')} - ${euro(sumCents(rows))}` : '';
  const empty = $('empty');
  empty.hidden = rows.length > 0;
  empty.textContent = state.vouchers.length === 0
    ? 'Nessun buono. Importa un PDF per iniziare.'
    : 'Nessun buono corrisponde alla ricerca.';
  $('list').replaceChildren(...rows.map(listRow));
}

function statusText(voucher) {
  if (voucher.status === 'used') return `usato ${formatDateTime(voucher.usedAt)}`;
  return `${isExpired(voucher) ? 'scaduto il' : 'scade il'} ${formatDate(voucher.expiry)}`;
}

function sourceText(voucher) {
  return voucher.source === 'manuale' ? 'Aggiunto a mano' : voucher.source;
}

function listRow(voucher) {
  const used = voucher.status === 'used';
  const li = element('li', used ? 'is-used' : '');

  const open = element('button', 'list-open');
  open.type = 'button';
  const text = element('span', 'list-text', `${euro(voucher.valueCents)} - …${voucher.code.slice(-4)}`);
  text.append(
    element('span', 'list-meta', statusText(voucher)),
    element('span', 'list-meta list-source', sourceText(voucher)),
  );
  open.append(element('span', 'list-num', String(voucher.num)), text);
  open.addEventListener('click', () => openDetail(voucher.code));

  const tick = element('label', 'list-tick');
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.checked = used;
  box.setAttribute('aria-label', `Buono N. ${voucher.num} usato`);
  box.addEventListener('change', () => {
    box.disabled = true; // La riga viene ridisegnata dopo il salvataggio.
    changeStatus(voucher.code, box.checked);
  });
  tick.append(box, element('span', '', 'Usato'));

  li.append(open, tick);
  return li;
}

// Cambia lo stato dal registro e propone Annulla.
async function changeStatus(code, used, { undoable = true, usedAt = null } = {}) {
  const before = findVoucher(code).usedAt;
  try {
    await (used ? markUsed(code, usedAt) : markAvailable(code));
  } catch (error) {
    console.error(error);
    await refresh();
    showMessage('Modifica non salvata', 'Non è stato possibile salvare lo stato del buono. Riprova.');
    return;
  }
  await refresh();
  const { num } = findVoucher(code);
  showToast(
    `N. ${num} segnato ${used ? 'usato' : 'non usato'}`,
    undoable ? () => changeStatus(code, !used, { undoable: false, usedAt: before }) : null,
  );
}

let toastTimer = null;

function showToast(text, onUndo) {
  clearTimeout(toastTimer);
  $('toast-text').textContent = text;
  $('toast-undo').hidden = !onUndo;
  $('toast-undo').onclick = () => { hideToast(); onUndo(); };
  $('toast').hidden = false;
  toastTimer = setTimeout(hideToast, 7000);
}

function hideToast() {
  clearTimeout(toastTimer);
  $('toast').hidden = true;
}

// --- Dettaglio di un buono ---

const LOG_LABELS = {
  imported: 'Aggiunto all\'app',
  used: 'Segnato usato',
  available: 'Segnato non usato',
};

let detailCode = null;

function openDetail(code) {
  const voucher = findVoucher(code);
  if (!voucher) return;
  detailCode = code;
  const used = voucher.status === 'used';
  $('detail-title').textContent = `Buono N. ${voucher.num} - ${euro(voucher.valueCents)}`;
  $('detail-code').textContent = voucher.code;
  const info = [
    ['Stato', used ? 'Usato' : (isExpired(voucher) ? 'Scaduto' : 'Disponibile')],
    ['Scadenza', formatDate(voucher.expiry)],
    ['Acquisto', sourceText(voucher)],
  ];
  $('detail-info').replaceChildren(...info.flatMap(([label, value]) => [element('dt', '', label), element('dd', '', value)]));
  $('detail-log').replaceChildren(...voucher.log.map((entry) => element('li', '', `${LOG_LABELS[entry.action]}: ${formatDateTime(entry.at)}`)));
  $('detail-show').hidden = !isSpendable(voucher);
  $('detail-toggle').textContent = used ? 'Segna come non usato' : 'Segna come usato';
  $('detail-delete').hidden = voucher.source !== 'manuale';
  $('dlg-detail').showModal();
}

async function removeVoucher(code) {
  const { num } = findVoucher(code);
  const ok = await confirmAction(`Eliminare il buono N. ${num} aggiunto a mano? Il numero non verrà riutilizzato.`);
  if (!ok) return;
  await deleteVoucher(code);
  await refresh();
}

// --- Finestre di dialogo ---

function showMessage(title, body, items = []) {
  $('message-title').textContent = title;
  $('message-body').textContent = body;
  $('message-list').replaceChildren(...items.map((item) => {
    const li = document.createElement('li');
    li.textContent = item;
    return li;
  }));
  $('dlg-message').showModal();
}

function confirmAction(text) {
  const dialog = $('dlg-confirm');
  $('confirm-body').textContent = text;
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'yes'), { once: true });
  });
}

// --- Schermata di pagamento ---

function nextCandidate() {
  const queue = spendable(pay.size);
  if (queue.length === 0) return null;
  const fresh = queue.find((v) => !pay.skipped.has(v.code));
  if (fresh) return fresh;
  // Tutti saltati: ricomincia dall'inizio della coda.
  pay.skipped.clear();
  return queue[0];
}

// Con più tagli disponibili chiede quale usare, altrimenti apre subito il barcode.
function choosePay() {
  const sizes = sizesOf(spendable());
  if (sizes.length === 0) return;
  if (sizes.length === 1) {
    openPay({ size: sizes[0] });
    return;
  }
  $('size-options').replaceChildren(...sizes.map((size) => {
    const button = element('button', 'btn');
    button.type = 'button';
    button.append(element('b', '', euro(size)), element('span', '', plural(spendable(size).length, 'rimasto', 'rimasti')));
    button.addEventListener('click', () => {
      $('dlg-size').close();
      openPay({ size });
    });
    return button;
  }));
  $('dlg-size').showModal();
}

function openPay({ size, code }) {
  hideToast();
  pay.open = true;
  pay.busy = false;
  pay.skipped.clear();
  pay.history = [];
  pay.current = code ? findVoucher(code) : null;
  pay.size = pay.current ? pay.current.valueCents : size;
  if (!pay.current) pay.current = nextCandidate();
  $('pay').hidden = false;
  history.pushState({ pay: true }, '');
  acquireWakeLock();
  renderPay();
}

function closePay() {
  if (!pay.open) return;
  pay.open = false;
  pay.current = null;
  $('pay').hidden = true;
  releaseWakeLock();
  renderHome();
}

function setPaySize(size) {
  if (pay.busy || size === pay.size) return;
  pay.size = size;
  pay.current = nextCandidate();
  renderPay();
}

// Esempio: "3 buoni = 70 € (2 × 10 €, 1 × 50 €)".
function sessionText() {
  if (pay.history.length === 0) return '';
  const total = `${plural(pay.history.length, 'buono', 'buoni')} = ${euro(sumCents(pay.history))}`;
  const sizes = sizesOf(pay.history);
  if (sizes.length < 2) return total;
  const parts = sizes.map((size) => `${pay.history.filter((v) => v.valueCents === size).length} × ${euro(size)}`);
  return `${total} (${parts.join(', ')})`;
}

function renderPay() {
  const voucher = pay.current;
  $('pay-session').textContent = sessionText();

  // Restano visibili anche i tagli esauriti durante questo pagamento.
  const sizes = sizesOf([...spendable(), ...pay.history, ...(voucher ? [voucher] : [])]);
  $('pay-sizes').hidden = sizes.length < 2;
  $('pay-sizes').replaceChildren(...sizes.map((size) => {
    const left = spendable(size).length;
    const button = chip(`${euro(size)} (${left})`, size === pay.size, () => setPaySize(size));
    button.disabled = left === 0 && size !== pay.size;
    return button;
  }));

  const last = pay.history[pay.history.length - 1];
  $('pay-last').classList.toggle('is-empty', !last);
  $('pay-last-text').textContent = last ? `N. ${last.num} (${euro(last.valueCents)}) segnato usato` : '';
  $('pay-undo').disabled = !last || pay.busy;

  $('pay-next').disabled = !voucher || pay.busy;
  $('pay-skip').disabled = !voucher || pay.busy || spendable(pay.size).length < 2;
  $('pay-body').hidden = !voucher;
  $('pay-finished').hidden = Boolean(voucher);
  if (!voucher) {
    $('pay-finished-title').textContent = `Nessun altro buono da ${euro(pay.size)} disponibile`;
    return;
  }

  $('pay-num').textContent = `N. ${voucher.num} - ${euro(voucher.valueCents)}`;
  $('pay-code').textContent = voucher.code;
  $('pay-meta').textContent = `Scade il ${formatDate(voucher.expiry)}`;
  $('pay-copy').textContent = 'Copia codice';
  drawBarcode(voucher.code);
}

// Disegna con moduli di larghezza intera in pixel fisici, per barre nitide.
function drawBarcode(code) {
  const canvas = $('barcode');
  const dpr = window.devicePixelRatio || 1;
  const encoded = {};
  window.JsBarcode(encoded, code, { format: 'CODE128' });
  const modules = encoded.encodings[0].data.length + QUIET_MODULES * 2;
  const area = $('pay-body');
  const availableWidth = Math.floor(area.clientWidth * dpr);
  const moduleWidth = Math.max(1, Math.floor(availableWidth / modules));
  // Spazio occupato da numero, codice e scadenza: il barcode usa quello che resta.
  const texts = [...area.children].filter((node) => node !== canvas).reduce((sum, node) => {
    const style = getComputedStyle(node);
    return sum + node.offsetHeight + parseFloat(style.marginTop) + parseFloat(style.marginBottom);
  }, 0);
  const free = (area.clientHeight - texts) * dpr - QUIET_MODULES * moduleWidth * 2;
  const height = Math.max(40 * dpr, Math.round(Math.min(free, area.clientHeight * dpr * 0.55, moduleWidth * modules * 0.5)));

  window.JsBarcode(canvas, code, {
    format: 'CODE128',
    width: moduleWidth,
    height,
    margin: QUIET_MODULES * moduleWidth,
    displayValue: false,
    background: '#ffffff',
    lineColor: '#000000',
  });
  canvas.style.width = `${canvas.width / dpr}px`;
  canvas.style.height = `${canvas.height / dpr}px`;
}

// Esegue un'operazione di pagamento alla volta. I pulsanti restano bloccati ancora
// per un attimo, così un doppio tocco non segna due buoni.
async function payAction(action) {
  if (pay.busy) return;
  pay.busy = true;
  try {
    await action();
  } catch (error) {
    console.error(error);
    showMessage('Modifica non salvata', 'Non è stato possibile salvare lo stato del buono. Riprova.');
  }
  if (pay.open) renderPay();
  setTimeout(() => {
    pay.busy = false;
    if (pay.open) renderPay();
  }, TAP_GUARD_MS);
}

function payNext() {
  return payAction(async () => {
    const voucher = pay.current;
    if (!voucher) return;
    await markUsed(voucher.code);
    pay.history.push(voucher);
    await refresh();
    pay.current = nextCandidate();
  });
}

function payUndo() {
  return payAction(async () => {
    const last = pay.history[pay.history.length - 1];
    if (!last) return;
    await markAvailable(last.code);
    pay.history.pop();
    await refresh();
    pay.current = findVoucher(last.code);
    pay.size = last.valueCents;
  });
}

function paySkip() {
  if (!pay.current || pay.busy) return;
  pay.skipped.add(pay.current.code);
  pay.current = nextCandidate();
  renderPay();
}

async function acquireWakeLock() {
  if (!('wakeLock' in navigator)) return;
  try {
    pay.wakeLock = await navigator.wakeLock.request('screen');
  } catch {
    pay.wakeLock = null; // Non bloccante: lo schermo segue le impostazioni del telefono.
  }
}

function releaseWakeLock() {
  if (pay.wakeLock) pay.wakeLock.release().catch(() => {});
  pay.wakeLock = null;
}

// --- Import PDF ---

let pdfjsPromise = null;

function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import('./vendor/pdf.min.mjs').then((pdfjs) => {
      pdfjs.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdf.worker.min.mjs', import.meta.url).href;
      return pdfjs;
    });
  }
  return pdfjsPromise;
}

// I numeri sono consecutivi, salvo quando un import contiene più tagli mescolati.
function numRange(nums) {
  const first = nums[0];
  const last = nums[nums.length - 1];
  if (nums.length === 1) return `N. ${first}`;
  return last - first === nums.length - 1 ? `dal N. ${first} al N. ${last}` : `N. ${nums.join(', ')}`;
}

async function importPdfFiles(files) {
  const button = $('btn-import');
  button.disabled = true;
  button.textContent = 'Lettura...';
  const lines = [];
  const details = [];
  const added = [];
  let totals = { pages: 0, duplicates: 0, errors: 0 };
  try {
    const pdfjs = await loadPdfjs();
    for (const file of files) {
      try {
        const data = new Uint8Array(await file.arrayBuffer());
        const result = await extractVouchers(data, pdfjs);
        const saved = await addVouchers(result.vouchers, file.name);
        totals = {
          pages: totals.pages + result.pages,
          duplicates: totals.duplicates + saved.duplicates + result.repeated,
          errors: totals.errors + result.errors.length,
        };
        added.push(...saved.added);
        for (const error of result.errors) {
          details.push(`${file.name}, pagina ${error.page}: ${error.reason}`);
        }
      } catch (error) {
        totals.errors += 1;
        details.push(`${file.name}: file non leggibile`);
        console.error(error);
      }
    }
  } catch (error) {
    console.error(error);
    showMessage('Import non riuscito', 'Non è stato possibile avviare la lettura dei PDF.');
    return;
  } finally {
    button.disabled = false;
    button.textContent = 'Importa PDF';
  }
  lines.push(`Pagine: ${totals.pages}. Importati: ${added.length}. Duplicati: ${totals.duplicates}. Errori: ${totals.errors}.`);
  for (const size of sizesOf(added)) {
    const nums = added.filter((v) => v.valueCents === size).map((v) => v.num);
    lines.push(`Da ${euro(size)}: ${plural(nums.length, 'buono', 'buoni')}, ${numRange(nums)}.`);
  }
  await refresh();
  showMessage(totals.errors ? 'Import con errori' : 'Import completato', lines.join(' '), details);
}

// --- Inserimento manuale ---

async function submitManual(event) {
  event.preventDefault();
  const code = $('manual-code').value.trim();
  const valueCents = Math.round(Number($('manual-value').value.replace(',', '.')) * 100);
  const expiry = $('manual-expiry').value;
  if (!(valueCents > 0) || !expiry) return;
  const { added } = await addVouchers([{ code, valueCents, expiry }], 'manuale');
  $('dlg-manual').close();
  $('form-manual').reset();
  await refresh();
  if (added.length) showToast(`Aggiunto come N. ${added[0].num}`, null);
  else showMessage('Già presente', `Il buono ${code} è già in archivio.`);
}

// --- Backup ---

async function exportBackupFile() {
  const backup = await exportBackup();
  const json = JSON.stringify(backup, null, 2);
  const stamp = todayIso();
  const candidates = [
    new File([json], `buoni-backup-${stamp}.json`, { type: 'application/json' }),
    new File([json], `buoni-backup-${stamp}.txt`, { type: 'text/plain' }),
  ];
  const shareable = navigator.canShare && candidates.find((file) => navigator.canShare({ files: [file] }));
  if (shareable) {
    try {
      await navigator.share({ files: [shareable], title: 'Backup buoni' });
    } catch (error) {
      if (error.name === 'AbortError') return; // Condivisione annullata: il promemoria resta.
      downloadFile(candidates[0]);
    }
  } else {
    downloadFile(candidates[0]);
  }
  await clearBackupReminder();
  await refresh();
  $('dlg-backup').close();
}

function downloadFile(file) {
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function restoreBackupFile(file) {
  $('dlg-backup').close();
  try {
    const backup = JSON.parse(await file.text());
    const result = await restoreBackup(backup);
    await refresh();
    showMessage('Ripristino completato', `Buoni aggiunti: ${result.added}. Segnati come usati: ${result.markedUsed}.`);
  } catch (error) {
    const known = error instanceof SyntaxError ? 'Il file non è un backup di questa app.' : error.message;
    showMessage('Ripristino non riuscito', known);
  }
}

function openBackupDialog() {
  $('setting-ordered').value = state.settings.ordered;
  $('setting-used').value = state.settings.usedBeforeApp;
  $('dlg-backup').showModal();
}

async function submitSettings(event) {
  event.preventDefault();
  await saveSettings({
    ordered: Number($('setting-ordered').value),
    usedBeforeApp: Number($('setting-used').value),
  });
  $('dlg-backup').close();
  await refresh();
}

// --- Collegamento eventi ---

function bindEvents() {
  $('btn-use').addEventListener('click', choosePay);
  for (const tab of document.querySelectorAll('.tab')) {
    tab.addEventListener('click', () => { state.tab = tab.dataset.tab; renderList(); });
  }
  $('search').addEventListener('input', () => { state.search = $('search').value; renderList(); });

  $('size-cancel').addEventListener('click', () => $('dlg-size').close());
  $('detail-close').addEventListener('click', () => $('dlg-detail').close());
  $('detail-show').addEventListener('click', () => {
    $('dlg-detail').close();
    openPay({ code: detailCode });
  });
  $('detail-toggle').addEventListener('click', () => {
    $('dlg-detail').close();
    changeStatus(detailCode, findVoucher(detailCode).status !== 'used');
  });
  $('detail-delete').addEventListener('click', () => {
    $('dlg-detail').close();
    removeVoucher(detailCode);
  });

  $('pay-close').addEventListener('click', () => history.back());
  $('pay-next').addEventListener('click', payNext);
  $('pay-undo').addEventListener('click', payUndo);
  $('pay-skip').addEventListener('click', paySkip);
  $('pay-copy').addEventListener('click', async () => {
    if (!pay.current) return;
    try {
      await navigator.clipboard.writeText(pay.current.code);
      $('pay-copy').textContent = 'Copiato';
    } catch {
      $('pay-copy').textContent = 'Copia non riuscita';
    }
  });
  // Il tasto Indietro di Android chiude il pagamento senza uscire dall'app.
  window.addEventListener('popstate', closePay);
  window.addEventListener('resize', () => {
    if (pay.open && pay.current) drawBarcode(pay.current.code);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && pay.open) acquireWakeLock();
  });

  $('btn-import').addEventListener('click', () => $('file-pdf').click());
  $('file-pdf').addEventListener('change', async (event) => {
    const files = [...event.target.files];
    event.target.value = '';
    if (files.length) await importPdfFiles(files);
  });

  $('btn-manual').addEventListener('click', () => $('dlg-manual').showModal());
  $('manual-cancel').addEventListener('click', () => $('dlg-manual').close());
  $('form-manual').addEventListener('submit', submitManual);

  $('btn-backup').addEventListener('click', openBackupDialog);
  $('notice-backup').addEventListener('click', openBackupDialog);
  $('backup-close').addEventListener('click', () => $('dlg-backup').close());
  $('backup-export').addEventListener('click', exportBackupFile);
  $('backup-restore').addEventListener('click', () => $('file-backup').click());
  $('file-backup').addEventListener('change', async (event) => {
    const [file] = event.target.files;
    event.target.value = '';
    if (file) await restoreBackupFile(file);
  });
  $('form-settings').addEventListener('submit', submitSettings);
}

async function start() {
  bindEvents();
  await upgradeRecords();
  await refresh();
  requestPersistence();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch((error) => console.error(error));
  }
}

start();
