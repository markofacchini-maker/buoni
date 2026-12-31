// Archivio locale dei buoni (IndexedDB). I dati restano sul dispositivo.
//
// Ogni buono ha:
// - num: numero permanente, assegnato all'import e mai riutilizzato;
// - log: storico delle modifiche, [{ at, action }] con action imported, used, available.

const DB_NAME = 'buoni';
const DB_VERSION = 1;
const VOUCHERS = 'vouchers';
const META = 'meta';
const BACKUP_VERSION = 2;
const LOG_ACTIONS = new Set(['imported', 'used', 'available']);

export const DEFAULT_SETTINGS = { ordered: 100, usedBeforeApp: 4 };
export const BACKUP_THRESHOLD = 10;

let dbPromise = null;

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore(VOUCHERS, { keyPath: 'code' });
        db.createObjectStore(META);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

function wrap(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
  });
}

// Esegue fn dentro una transazione su entrambi gli archivi e attende il commit.
async function transact(mode, fn) {
  const db = await openDb();
  const tx = db.transaction([VOUCHERS, META], mode);
  const result = await fn(tx.objectStore(VOUCHERS), tx.objectStore(META));
  await done(tx);
  return result;
}

async function bumpChanges(meta, by) {
  const current = (await wrap(meta.get('changesSinceBackup'))) || 0;
  meta.put(current + by, 'changesSinceBackup');
}

function isNum(value) {
  return Number.isInteger(value) && value > 0;
}

function byImport(a, b) {
  return (a.importedAt || '').localeCompare(b.importedAt || '')
    || (a.seq || 0) - (b.seq || 0)
    || a.code.localeCompare(b.code);
}

// Ultimo numero assegnato. Resta memorizzato anche se il buono viene eliminato.
async function readLastNum(meta, list) {
  const stored = (await wrap(meta.get('lastNum'))) || 0;
  return list.reduce((max, v) => (isNum(v.num) ? Math.max(max, v.num) : max), stored);
}

// Storico ricostruito dalle date già presenti, per i buoni salvati senza storico.
function initialLog(v) {
  const log = [];
  if (v.importedAt) log.push({ at: v.importedAt, action: 'imported' });
  if (v.status === 'used') log.push({ at: v.usedAt || null, action: 'used' });
  return log;
}

// Completa i buoni salvati dalla prima versione dell'app. Non cambia stato, date o codici.
export function upgradeRecords() {
  return transact('readwrite', async (vouchers, meta) => {
    const list = await wrap(vouchers.getAll());
    const incomplete = list.filter((v) => !isNum(v.num) || !Array.isArray(v.log)).sort(byImport);
    if (incomplete.length === 0) return 0;
    let last = await readLastNum(meta, list);
    for (const v of incomplete) {
      if (!isNum(v.num)) {
        last += 1;
        v.num = last;
      }
      if (!Array.isArray(v.log)) v.log = initialLog(v);
      vouchers.put(v);
    }
    meta.put(last, 'lastNum');
    return incomplete.length;
  });
}

export function requestPersistence() {
  if (navigator.storage && navigator.storage.persist) {
    return navigator.storage.persist().catch(() => false);
  }
  return Promise.resolve(false);
}

export function getState() {
  return transact('readonly', async (vouchers, meta) => {
    const list = await wrap(vouchers.getAll());
    const ordered = await wrap(meta.get('ordered'));
    const usedBeforeApp = await wrap(meta.get('usedBeforeApp'));
    const changes = await wrap(meta.get('changesSinceBackup'));
    return {
      vouchers: list,
      settings: {
        ordered: ordered ?? DEFAULT_SETTINGS.ordered,
        usedBeforeApp: usedBeforeApp ?? DEFAULT_SETTINGS.usedBeforeApp,
      },
      changesSinceBackup: changes || 0,
      lastNum: await readLastNum(meta, list),
    };
  });
}

export function saveSettings({ ordered, usedBeforeApp }) {
  return transact('readwrite', async (vouchers, meta) => {
    meta.put(ordered, 'ordered');
    meta.put(usedBeforeApp, 'usedBeforeApp');
    await bumpChanges(meta, 1);
  });
}

// Aggiunge i buoni nuovi e ignora quelli già presenti.
export function addVouchers(items, source) {
  return transact('readwrite', async (vouchers, meta) => {
    const list = await wrap(vouchers.getAll());
    const existing = new Set(list.map((v) => v.code));
    let last = await readLastNum(meta, list);
    const now = new Date().toISOString();
    const base = Date.now();
    const added = [];
    let duplicates = 0;
    items.forEach((item, index) => {
      if (existing.has(item.code)) {
        duplicates += 1;
        return;
      }
      existing.add(item.code);
      last += 1;
      const voucher = {
        code: item.code,
        num: last,
        valueCents: item.valueCents,
        expiry: item.expiry,
        status: 'available',
        usedAt: null,
        source,
        importedAt: now,
        seq: base + index,
        log: [{ at: now, action: 'imported' }],
      };
      vouchers.put(voucher);
      added.push(voucher);
    });
    if (added.length) {
      meta.put(last, 'lastNum');
      await bumpChanges(meta, added.length);
    }
    return { added, duplicates };
  });
}

// Restituisce false se il buono era già nello stato richiesto.
function setStatus(code, status, usedAt = null) {
  return transact('readwrite', async (vouchers, meta) => {
    const voucher = await wrap(vouchers.get(code));
    if (!voucher) throw new Error('Buono non trovato');
    if (voucher.status === status) return false;
    const now = new Date().toISOString();
    voucher.status = status;
    voucher.usedAt = status === 'used' ? (usedAt || now) : null;
    voucher.log = [...(voucher.log || []), { at: now, action: status }];
    vouchers.put(voucher);
    await bumpChanges(meta, 1);
    return true;
  });
}

// usedAt serve solo ad annullare una modifica, per conservare la data d'uso originale.
export function markUsed(code, usedAt) {
  return setStatus(code, 'used', usedAt);
}

export function markAvailable(code) {
  return setStatus(code, 'available');
}

export function deleteVoucher(code) {
  return transact('readwrite', async (vouchers, meta) => {
    const list = await wrap(vouchers.getAll());
    meta.put(await readLastNum(meta, list), 'lastNum');
    vouchers.delete(code);
    await bumpChanges(meta, 1);
  });
}

export async function exportBackup() {
  const { vouchers, settings, lastNum } = await getState();
  return {
    app: 'buoni',
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    settings,
    lastNum,
    vouchers: vouchers.sort((a, b) => a.num - b.num),
  };
}

export function clearBackupReminder() {
  return transact('readwrite', async (vouchers, meta) => {
    meta.put(0, 'changesSinceBackup');
  });
}

function isValidVoucher(v) {
  return v
    && typeof v.code === 'string' && /^[0-9A-Za-z]{4,40}$/.test(v.code)
    && Number.isInteger(v.valueCents) && v.valueCents > 0
    && typeof v.expiry === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.expiry)
    && (v.status === 'available' || v.status === 'used')
    && (v.num === undefined || isNum(v.num));
}

function cleanLog(v) {
  if (!Array.isArray(v.log)) return initialLog(v);
  return v.log
    .filter((entry) => entry && LOG_ACTIONS.has(entry.action))
    .map((entry) => ({
      at: typeof entry.at === 'string' && !Number.isNaN(Date.parse(entry.at)) ? entry.at : null,
      action: entry.action,
    }));
}

// Vero se sul telefono il buono è stato rimesso disponibile dopo l'uso indicato nel backup.
function correctedAfter(local, usedAt) {
  const last = (local.log || []).filter((entry) => entry.action === 'available').pop();
  return Boolean(last && last.at && (!usedAt || last.at > usedAt));
}

// Unisce un backup all'archivio. Un buono segnato usato resta usato e i numeri
// già assegnati sul telefono non cambiano.
export function restoreBackup(backup) {
  if (!backup || backup.app !== 'buoni' || ![1, BACKUP_VERSION].includes(backup.version)
    || !Array.isArray(backup.vouchers)) {
    throw new Error('Il file non è un backup di questa app.');
  }
  if (!backup.vouchers.every(isValidVoucher)) {
    throw new Error('Il backup contiene buoni non validi: nessun dato modificato.');
  }
  return transact('readwrite', async (vouchers, meta) => {
    const current = await wrap(vouchers.getAll());
    const byCode = new Map(current.map((v) => [v.code, v]));
    const taken = new Set(current.map((v) => v.num));
    let last = await readLastNum(meta, current);
    let added = 0;
    let markedUsed = 0;
    const fresh = [];
    for (const incoming of backup.vouchers) {
      const local = byCode.get(incoming.code);
      if (!local) {
        const voucher = {
          code: incoming.code,
          num: incoming.num,
          valueCents: incoming.valueCents,
          expiry: incoming.expiry,
          status: incoming.status,
          usedAt: incoming.status === 'used' ? (incoming.usedAt || null) : null,
          source: incoming.source || 'backup',
          importedAt: incoming.importedAt || new Date().toISOString(),
          seq: Number.isFinite(incoming.seq) ? incoming.seq : fresh.length,
          log: cleanLog(incoming),
        };
        byCode.set(voucher.code, voucher);
        fresh.push(voucher);
      } else if (incoming.status === 'used' && local.status !== 'used'
        && !correctedAfter(local, incoming.usedAt)) {
        local.status = 'used';
        local.usedAt = incoming.usedAt || null;
        local.log = [...(local.log || []), { at: local.usedAt, action: 'used' }];
        vouchers.put(local);
        markedUsed += 1;
      }
    }
    // Prima i numeri del backup ancora liberi, poi numeri nuovi per gli altri.
    const unnumbered = [];
    for (const voucher of fresh) {
      if (isNum(voucher.num) && !taken.has(voucher.num)) {
        taken.add(voucher.num);
        last = Math.max(last, voucher.num);
      } else {
        unnumbered.push(voucher);
      }
    }
    if (isNum(backup.lastNum)) last = Math.max(last, backup.lastNum);
    for (const voucher of unnumbered.sort(byImport)) {
      last += 1;
      voucher.num = last;
    }
    for (const voucher of fresh) {
      vouchers.put(voucher);
      added += 1;
    }
    meta.put(last, 'lastNum');
    const s = backup.settings;
    if (s && Number.isInteger(s.ordered) && Number.isInteger(s.usedBeforeApp)) {
      meta.put(s.ordered, 'ordered');
      meta.put(s.usedBeforeApp, 'usedBeforeApp');
    }
    meta.put(0, 'changesSinceBackup');
    return { added, markedUsed };
  });
}
