/* swimiq-core.js — SWIM IQ 共通部品（window.SwimIQ）
   名簿（roster.json）の読み込み・選手選択の共通保存・未対応名前の記録・
   データの控え（自動バックアップ／書き出し／読み戻し）をまとめたもの。
   方針: ここで例外が起きても各アプリを壊さない。読み込み系は失敗しても
   空・キャッシュで返し、Promise は原則 reject しない。
   例外は restoreSnapshot の「形式が違う／書き戻せない」場合だけ
   （呼び出し側で利用者に知らせるため）。 */
(function () {
  'use strict';

  var ROSTER_URL = 'roster.json';
  var ROSTER_CACHE_KEY = 'swimiq_roster_cache_v1';
  var SELECTION_KEY = 'swimiq_selected_athlete';
  var UNMATCHED_KEY = 'swimiq_unmatched_names';
  var BACKUP_DB = 'swimiqBackup_v1';
  var BACKUP_STORE = 'snapshots';
  var BACKUP_MAX_GENERATIONS = 7;

  /* 控えに含める既知のアプリキー。'swimiq_' で始まるキーも含める。
     ドリル動画本体（IndexedDB swimiqDrillsVideo_v1 の Blob）は容量のため
     含めない。動画のメタ情報は swimiqDrills_v1 に含まれる。 */
  var KNOWN_KEYS = [
    'swimiqKarte_v1', 'swimiqNote_v1', 'swimWtMock_v2',
    'cust_menu_studio_v1', 'cust_menu_lib_v1', 'swimiqDrills_v1',
    'swimiq_selected_athlete', 'swimiq_home_last',
    'swimiq_roster_cache_v1', 'swimiq_unmatched_names'
  ];
  /* 秘密キー（APIキー・トークン・パスワード等）は絶対に控えへ含めない */
  var SECRET_KEY_RE = /apikey|api_key|token|password|passwd|secret/i;

  var memoryRoster = null;   /* localStorage に書けなかった場合の控え */
  var rosterPromise = null;  /* loadRoster の二重呼び出し防止 */

  function lsGet(key) {
    try { return window.localStorage.getItem(key); } catch (e) { return null; }
  }
  function lsSet(key, value) {
    try { window.localStorage.setItem(key, value); return true; } catch (e) { return false; }
  }
  function lsRemove(key) {
    try { window.localStorage.removeItem(key); } catch (e) {}
  }
  function parseJSON(text, fallback) {
    try { var v = JSON.parse(text); return (v === null || v === undefined) ? fallback : v; }
    catch (e) { return fallback; }
  }

  /* ---------- 名前の表記ゆれ正規化（照合専用。表示名は変えない） ---------- */
  var VARIANT_MAP = {
    '邊': '辺', '邉': '辺', '﨑': '崎', '齋': '斎', '齊': '斎',
    '濵': '浜', '濱': '浜', '髙': '高', '嶋': '島', '嶌': '島',
    '塚': '塚', '惠': '恵', '遙': '遥', '𠮷': '吉', '德': '徳',
    '廣': '広', '澤': '沢', '櫻': '桜', '龍': '竜', '龜': '亀'
  };
  function normalizeName(name) {
    var s = String(name === null || name === undefined ? '' : name);
    try { s = s.normalize('NFKC'); } catch (e) {}
    s = s.replace(/[\s　]+/g, '');
    var out = '';
    for (var i = 0; i < s.length; i++) {
      var ch = s.charAt(i);
      out += VARIANT_MAP[ch] || ch;
    }
    return out;
  }

  /* ---------- 名簿 ---------- */
  function cachedAthletes() {
    var cache = parseJSON(lsGet(ROSTER_CACHE_KEY), null);
    if (cache && Array.isArray(cache.athletes)) return cache.athletes;
    if (Array.isArray(memoryRoster)) return memoryRoster;
    return [];
  }

  function rosterSync() {
    try { return cachedAthletes(); } catch (e) { return []; }
  }

  function loadRoster() {
    if (rosterPromise) return rosterPromise;
    var p;
    try {
      if (typeof window.fetch !== 'function') throw new Error('fetch unavailable');
      p = window.fetch(ROSTER_URL, { cache: 'no-cache' }).then(function (res) {
        if (!res || !res.ok) throw new Error('roster fetch failed');
        return res.json();
      }).then(function (data) {
        var athletes = Array.isArray(data) ? data : (data && data.athletes);
        if (!Array.isArray(athletes) || athletes.length === 0) {
          throw new Error('roster empty');
        }
        memoryRoster = athletes;
        lsSet(ROSTER_CACHE_KEY, JSON.stringify({ at: new Date().toISOString(), athletes: athletes }));
        return athletes;
      }).catch(function () {
        return cachedAthletes();
      });
    } catch (e) {
      p = Promise.resolve(cachedAthletes());
    }
    rosterPromise = p.then(function (athletes) {
      rosterPromise = null;
      return athletes;
    }, function () {
      rosterPromise = null;
      return cachedAthletes();
    });
    return rosterPromise;
  }

  function byId(id) {
    if (!id) return null;
    var list = rosterSync();
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].id === id) return list[i];
    }
    return null;
  }

  function byName(name) {
    if (!name) return null;
    var target = normalizeName(name);
    if (!target) return null;
    var list = rosterSync();
    for (var i = 0; i < list.length; i++) {
      if (list[i] && normalizeName(list[i].name) === target) return list[i];
    }
    return null;
  }

  /* ---------- 選手選択（共通キー） ---------- */
  function getSelection() {
    try {
      var o = parseJSON(lsGet(SELECTION_KEY), null);
      if (!o || (!o.id && !o.name)) return null;
      if (o.id) {
        var found = byId(o.id);
        return {
          id: o.id,
          name: o.name || (found ? found.name : ''),
          grade: (o.grade !== undefined && o.grade !== null) ? o.grade
            : (found ? found.grade : undefined)
        };
      }
      /* 旧形式 {name, grade}: 名簿で引いて id を補い、保存し直す。
         引けなければ旧形式のまま返す（捨てない）。 */
      var hit = byName(o.name);
      if (hit) {
        var migrated = { id: hit.id, name: hit.name, grade: hit.grade };
        lsSet(SELECTION_KEY, JSON.stringify(migrated));
        return migrated;
      }
      return o;
    } catch (e) { return null; }
  }

  function setSelection(athleteOrNull) {
    try {
      if (!athleteOrNull) { lsRemove(SELECTION_KEY); return null; }
      var id = athleteOrNull.id || null;
      var name = athleteOrNull.name || '';
      var grade = athleteOrNull.grade;
      if (!id && name) {
        var hit = byName(name);
        if (hit) { id = hit.id; name = hit.name; grade = hit.grade; }
      }
      var sel = { id: id, name: name, grade: grade };
      lsSet(SELECTION_KEY, JSON.stringify(sel));
      return sel;
    } catch (e) { return null; }
  }

  /* ---------- 未対応の名前（名簿で引けなかった名前の記録） ---------- */
  function getUnmatched() {
    try {
      var o = parseJSON(lsGet(UNMATCHED_KEY), null);
      return (o && typeof o === 'object' && !Array.isArray(o)) ? o : {};
    } catch (e) { return {}; }
  }

  function reportUnmatched(app, names) {
    try {
      if (!app || !Array.isArray(names)) return getUnmatched();
      var all = getUnmatched();
      /* アプリ側は毎回その時点の全件を報告するので、古い名前が残らないよう置き換える */
      var cur = [];
      names.forEach(function (n) {
        var name = String(n === null || n === undefined ? '' : n).trim();
        if (name && cur.indexOf(name) < 0) cur.push(name);
      });
      if (cur.length) all[app] = cur; else delete all[app];
      lsSet(UNMATCHED_KEY, JSON.stringify(all));
      return all;
    } catch (e) { return {}; }
  }

  function clearUnmatched(app) {
    try {
      if (!app) { lsRemove(UNMATCHED_KEY); return {}; }
      var all = getUnmatched();
      delete all[app];
      lsSet(UNMATCHED_KEY, JSON.stringify(all));
      return all;
    } catch (e) { return {}; }
  }

  /* ---------- データの控え（バックアップ） ---------- */
  function isBackupKey(key) {
    if (!key || SECRET_KEY_RE.test(key)) return false;
    return KNOWN_KEYS.indexOf(key) >= 0 || key.indexOf('swimiq_') === 0;
  }

  function collectSnapshot() {
    var data = {};
    try {
      var ls = window.localStorage;
      for (var i = 0; i < ls.length; i++) {
        var key = ls.key(i);
        if (!isBackupKey(key)) continue;
        var value = ls.getItem(key);
        if (value !== null && value !== undefined) data[key] = value;
      }
    } catch (e) {}
    return {
      format: 'swimiq-backup',
      version: 1,
      exportedAt: new Date().toISOString(),
      localStorage: data
    };
  }

  /* 内容ハッシュ。名簿キャッシュは読み込みのたびに日時が変わるだけなので
     変化判定から外す（控え自体には含める）。 */
  function contentHash(data) {
    var keys = Object.keys(data).filter(function (k) { return k !== ROSTER_CACHE_KEY; }).sort();
    var text = keys.map(function (k) { return k + '=' + data[k]; }).join('\n');
    var h = 0x811c9dc5;
    for (var i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = (h * 0x01000193) >>> 0;
    }
    return h.toString(16) + ':' + text.length;
  }

  function idbOpen() {
    return new Promise(function (resolve, reject) {
      var idb;
      try { idb = window.indexedDB; } catch (e) { idb = null; }
      if (!idb) { reject(new Error('IndexedDB unavailable')); return; }
      var req;
      try { req = idb.open(BACKUP_DB, 1); } catch (e) { reject(e); return; }
      req.onupgradeneeded = function () {
        try {
          var db = req.result;
          if (!db.objectStoreNames.contains(BACKUP_STORE)) {
            db.createObjectStore(BACKUP_STORE, { keyPath: 'at' });
          }
        } catch (e) {}
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error('IndexedDB open failed')); };
      req.onblocked = function () { reject(new Error('IndexedDB blocked')); };
    });
  }

  function idbRequest(req) {
    return new Promise(function (resolve, reject) {
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error('IndexedDB request failed')); };
    });
  }

  function idbStore(db, mode) {
    return db.transaction(BACKUP_STORE, mode).objectStore(BACKUP_STORE);
  }

  function readAllBackups(db) {
    return idbRequest(idbStore(db, 'readonly').getAll()).then(function (records) {
      var list = Array.isArray(records) ? records.slice() : [];
      list.sort(function (a, b) { return a.at < b.at ? 1 : (a.at > b.at ? -1 : 0); });
      return list;
    });
  }

  function closeDb(db) { try { if (db && db.close) db.close(); } catch (e) {} }

  /* 自動バックアップ。内容が直近の控えと同じなら保存しない（force 時は除く）。
     世代は最大7件。IndexedDB が使えない環境では false を返す。 */
  function autoBackup(force) {
    var db = null;
    return idbOpen().then(function (opened) {
      db = opened;
      return readAllBackups(db);
    }).then(function (records) {
      var snapshot = collectSnapshot();
      var hash = contentHash(snapshot.localStorage);
      if (!force && records.length && records[0].hash === hash) return false;
      var atMs = Date.now();
      var used = {};
      records.forEach(function (r) { used[r.at] = true; });
      while (used[new Date(atMs).toISOString()]) atMs += 1;
      var record = {
        at: new Date(atMs).toISOString(),
        hash: hash,
        bytes: JSON.stringify(snapshot).length,
        snapshot: snapshot
      };
      return idbRequest(idbStore(db, 'readwrite').put(record)).then(function () {
        return readAllBackups(db);
      }).then(function (after) {
        /* 上限を超えたら古いものから1件ずつ消す */
        var excess = after.slice(BACKUP_MAX_GENERATIONS).reverse();
        var chain = Promise.resolve();
        excess.forEach(function (old) {
          chain = chain.then(function () {
            return idbRequest(idbStore(db, 'readwrite').delete(old.at));
          });
        });
        return chain.then(function () { return true; });
      });
    }).catch(function () {
      return false;
    }).then(function (result) {
      closeDb(db);
      return result;
    });
  }

  function listBackups() {
    var db = null;
    return idbOpen().then(function (opened) {
      db = opened;
      return readAllBackups(db);
    }).then(function (records) {
      return records.map(function (r) {
        return {
          at: r.at,
          bytes: (typeof r.bytes === 'number') ? r.bytes
            : JSON.stringify(r.snapshot || {}).length
        };
      });
    }).catch(function () {
      return [];
    }).then(function (result) {
      closeDb(db);
      return result;
    });
  }

  function getBackup(at) {
    var db = null;
    return idbOpen().then(function (opened) {
      db = opened;
      return idbRequest(idbStore(db, 'readonly').get(at));
    }).then(function (record) {
      return record ? record.snapshot : null;
    }).catch(function () {
      return null;
    }).then(function (result) {
      closeDb(db);
      return result;
    });
  }

  /* 復元。前に現在の控えを残してから書き戻す。
     snapshot に無い対象キーは消さない（安全側）。
     形式が違うものは例外を投げる（呼び出し側で知らせる）。 */
  function restoreSnapshot(snapshot) {
    if (!snapshot || snapshot.format !== 'swimiq-backup' || snapshot.version !== 1 ||
        !snapshot.localStorage || typeof snapshot.localStorage !== 'object') {
      return Promise.reject(new Error('控えファイルの形式が違います'));
    }
    return autoBackup(true).then(function () {
      var data = snapshot.localStorage;
      Object.keys(data).forEach(function (key) {
        if (!isBackupKey(key)) return;          /* 秘密キー・対象外は書き戻さない */
        if (typeof data[key] !== 'string') return;
        window.localStorage.setItem(key, data[key]);
      });
      return true;
    });
  }

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  function exportFile() {
    try {
      var snapshot = collectSnapshot();
      var now = new Date();
      var filename = 'swimiq-backup-' + now.getFullYear() + pad2(now.getMonth() + 1) +
        pad2(now.getDate()) + '-' + pad2(now.getHours()) + pad2(now.getMinutes()) + '.json';
      var blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { try { URL.revokeObjectURL(url); } catch (e) {} }, 1000);
      return filename;
    } catch (e) {
      return null;
    }
  }

  window.SwimIQ = {
    version: 1,
    loadRoster: loadRoster,
    rosterSync: rosterSync,
    byId: byId,
    byName: byName,
    normalizeName: normalizeName,
    getSelection: getSelection,
    setSelection: setSelection,
    reportUnmatched: reportUnmatched,
    getUnmatched: getUnmatched,
    clearUnmatched: clearUnmatched,
    collectSnapshot: collectSnapshot,
    autoBackup: autoBackup,
    listBackups: listBackups,
    getBackup: getBackup,
    restoreSnapshot: restoreSnapshot,
    exportFile: exportFile
  };
})();
