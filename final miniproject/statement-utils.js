// statement-utils.js
// Pure helpers for bank-statement import (no DOM, no Firebase) so they can be tested on their own.
// Everything here works on a "matrix": an array of rows, each row an array of cell values.
// CSV files are turned into a matrix by parseCSV(); XLSX files are turned into one in script.js via SheetJS.

export const EXPENSE_CATEGORIES = ["Food", "Transport", "Shopping", "Utilities", "Health", "Entertainment", "Others"];
export const INCOME_CATEGORIES = ["Salary", "Interest", "Refund", "Rent", "Other Income"];

/* ------------------------------------------------------------------ */
/* Category suggestion                                                  */
/* ------------------------------------------------------------------ */
// Keywords are matched as whole words. A leading "~" means "match anywhere inside the text"
// (useful for brand names that banks glue together, e.g. "ZOMATOLTD").
// When several keywords match, the longest (most specific) one wins:
// "amazon prime" beats "amazon", so Amazon Prime becomes Entertainment, not Shopping.
const EXPENSE_KEYWORDS = {
  Food: ["~swiggy", "~zomato", "~blinkit", "~bigbasket", "~zepto", "~dominos", "~mcdonald", "~starbucks",
    "~jiomart", "~eatsure", "~faasos", "kfc", "pizza", "burger", "restaurant", "food", "cafe", "coffee", "chai",
    "lunch", "dinner", "breakfast", "bakery", "biryani", "grocery", "groceries", "dmart", "mess", "canteen", "instamart"],
  Transport: ["~olacabs", "~rapido", "~irctc", "~redbus", "~fastag", "uber", "ola", "petrol", "diesel", "fuel", "bus",
    "train", "metro", "taxi", "cab", "toll", "parking", "rickshaw", "indian oil", "hpcl", "bpcl", "indigo", "air india"],
  Shopping: ["~amazon", "~flipkart", "~myntra", "~ajio", "~meesho", "~nykaa", "~snapdeal", "~tatacliq", "mall",
    "shopping", "clothes", "lifestyle", "decathlon", "croma", "ikea", "pantaloons", "reliance retail"],
  Utilities: ["~bescom", "electricity", "wifi", "internet", "broadband", "rent", "bill", "recharge", "airtel", "jio",
    "vodafone idea", "bsnl", "gas", "water", "dth", "tata power", "tata play", "mseb", "insurance premium"],
  Health: ["~pharmeasy", "~netmeds", "~medplus", "~apollo", "pharmacy", "medicine", "medicines", "doctor", "hospital",
    "clinic", "diagnostic", "dental", "practo", "1mg", "lab", "health"],
  Entertainment: ["~netflix", "~spotify", "~hotstar", "~bookmyshow", "movie", "game", "concert", "prime video",
    "amazon prime", "youtube", "disney", "sony liv", "zee5", "gaana", "inox", "pvr", "steam", "playstation"]
};
const INCOME_KEYWORDS = {
  Salary: ["salary", "sal", "payroll", "stipend"],
  Interest: ["interest", "int pd", "int credit", "int cr", "sb int"],
  Refund: ["refund", "reversal", "cashback"],
  Rent: ["rent"]
};

function normText(s) {
  return String(s == null ? "" : s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}
function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

function compileRules(map) {
  const rules = [];
  for (const [category, kws] of Object.entries(map)) {
    for (const raw of kws) {
      const sub = raw.startsWith("~");
      const kw = normText(sub ? raw.slice(1) : raw);
      if (!kw) continue;
      rules.push({ category, kw, sub, re: new RegExp("(^| )" + escapeRe(kw) + "( |$)") });
    }
  }
  return rules;
}
const EXPENSE_RULES = compileRules(EXPENSE_KEYWORDS);
const INCOME_RULES = compileRules(INCOME_KEYWORDS);

export function suggestCategory(description, type = "debit") {
  const text = normText(description);
  const rules = type === "credit" ? INCOME_RULES : EXPENSE_RULES;
  let best = null;
  for (const r of rules) {
    const hit = r.sub ? text.includes(r.kw) : r.re.test(text);
    if (hit && (!best || r.kw.length > best.kw.length)) best = r;
  }
  if (best) return { category: best.category, matched: true, keyword: best.kw };
  return { category: type === "credit" ? "Other Income" : "Others", matched: false, keyword: null };
}
// Same name/behaviour the manual "Add Expense" form already used (returns just the category).
export function autoCategory(description) {
  return suggestCategory(description, "debit").category;
}

/* ------------------------------------------------------------------ */
/* CSV parsing                                                          */
/* ------------------------------------------------------------------ */
function detectDelimiter(text) {
  const candidates = [",", ";", "\t", "|"];
  const lines = text.split(/\r\n|\n|\r/).filter(l => l.trim() !== "").slice(0, 15);
  let best = ",", bestCount = 0;
  for (const d of candidates) {
    let total = 0;
    for (const line of lines) {
      let inQ = false;
      for (const ch of line) {
        if (ch === '"') inQ = !inQ;
        else if (ch === d && !inQ) total++;
      }
    }
    if (total > bestCount) { best = d; bestCount = total; }
  }
  return best;
}

export function parseCSV(text) {
  text = String(text).replace(/^\uFEFF/, "");
  const delim = detectDelimiter(text);
  const rows = [];
  let row = [], field = "", inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false;
      } else field += c;
    } else if (c === '"') inQ = true;
    else if (c === delim) { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += c;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows.map(r => r.map(x => x.trim())).filter(r => r.some(x => x !== ""));
}

/* ------------------------------------------------------------------ */
/* Header / column detection                                            */
/* ------------------------------------------------------------------ */
const SYNONYMS = {
  date: ["date", "txn date", "transaction date", "tran date", "trans date", "posting date", "post date",
    "date of transaction", "txn dt", "value date", "value dt"],
  desc: ["description", "narration", "particulars", "transaction details", "transaction description",
    "transaction remarks", "transaction particulars", "details", "remarks", "narrative"],
  debit: ["debit", "debits", "withdrawal", "withdrawals", "withdrawal amt", "withdrawal amount", "debit amount",
    "dr amount", "dr", "paid out", "amount debited"],
  credit: ["credit", "credits", "deposit", "deposits", "deposit amt", "deposit amount", "credit amount",
    "cr amount", "cr", "paid in", "amount credited"],
  balance: ["balance", "closing balance", "running balance", "available balance", "ledger balance", "balance amt", "bal"]
};
export const FIELDS = ["date", "desc", "debit", "credit", "balance"];

function normHeader(s) { return String(s == null ? "" : s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(); }

function headerScore(cell, field) {
  const h = normHeader(cell);
  if (!h) return 0;
  const syns = SYNONYMS[field];
  const exact = syns.indexOf(h);
  if (exact >= 0) return 100 - exact;
  for (let i = 0; i < syns.length; i++) {
    if (syns[i].length >= 4 && h.startsWith(syns[i] + " ")) return 60 - i;
  }
  for (let i = 0; i < syns.length; i++) {
    if (syns[i].length >= 4 && (" " + h + " ").includes(" " + syns[i] + " ")) return 30 - i;
  }
  return 0;
}

// Work out which column holds which field, looking only at one header row.
export function mapColumnsFromRow(headerRow) {
  const mapping = { date: null, desc: null, debit: null, credit: null, balance: null };
  const used = new Set();
  for (const field of FIELDS) {
    let bestCol = null, bestScore = 0;
    headerRow.forEach((cell, col) => {
      if (used.has(col)) return;
      const s = headerScore(cell, field);
      if (s > bestScore) { bestScore = s; bestCol = col; }
    });
    if (bestCol !== null) { mapping[field] = bestCol; used.add(bestCol); }
  }
  return mapping;
}

// Bank statements often start with a few lines of account info, so look through the first rows for the header.
export function findHeader(matrix) {
  const limit = Math.min(matrix.length, 40);
  for (let i = 0; i < limit; i++) {
    const mapping = mapColumnsFromRow(matrix[i]);
    if (mapping.date !== null && mapping.desc !== null && (mapping.debit !== null || mapping.credit !== null)) {
      return { headerIndex: i, mapping };
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Date and amount parsing                                              */
/* ------------------------------------------------------------------ */
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function pad(n) { return String(n).padStart(2, "0"); }
function makeISO(y, m, d) {
  if (y < 100) y += 2000;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null; // e.g. 31/02
  return `${y}-${pad(m)}-${pad(d)}`;
}

// Returns "YYYY-MM-DD" or null. Day-first (dd/mm/yyyy) is assumed for slash/dash dates, as Indian banks use.
export function parseDateCell(v) {
  if (v == null || v === "") return null;
  if (v instanceof Date) {
    if (isNaN(v)) return null;
    const d = new Date(v.getTime() + 12 * 3600 * 1000); // +12h guards against SheetJS time-zone drift
    return makeISO(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }
  if (typeof v === "number") {
    if (v > 20000 && v < 80000) { // Excel serial date
      const d = new Date(Math.round((v - 25569) * 86400 * 1000));
      return makeISO(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
    }
    return null;
  }
  let s = String(v).trim();
  if (!s) return null;
  s = s.replace(/[T\s]+\d{1,2}:\d{2}(:\d{2})?(\.\d+)?\s*([AaPp][Mm])?\s*(Z|[+-]\d{2}:?\d{2})?$/, "").trim();
  let m;
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/))) return makeISO(+m[1], +m[2], +m[3]);
  if ((m = s.match(/^(\d{1,2})[-/.\s](\d{1,2})[-/.\s](\d{2}|\d{4})$/))) return makeISO(+m[3], +m[2], +m[1]);
  if ((m = s.match(/^(\d{1,2})[-/.\s]*([A-Za-z]{3,9})[-/.,\s]*(\d{2}|\d{4})$/))) {
    const mon = MONTHS[m[2].slice(0, 3).toLowerCase()];
    return mon ? makeISO(+m[3], mon, +m[1]) : null;
  }
  return null;
}

// -> { empty:true } | { invalid:true } | { value:Number, suffix:"dr"|"cr"|null }
export function parseAmountCell(v) {
  if (v == null) return { empty: true };
  if (typeof v === "number") return isFinite(v) ? { value: Math.round(v * 100) / 100, suffix: null } : { invalid: true };
  let s = String(v).trim();
  if (s === "" || /^(-+|nil|n\/a|na|null)$/i.test(s)) return { empty: true };
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  let suffix = null;
  const sm = s.match(/\s*(dr|cr)\.?\s*$/i);
  if (sm) { suffix = sm[1].toLowerCase(); s = s.slice(0, sm.index); }
  s = s.replace(/₹|rs\.?|inr/gi, "").replace(/,/g, "").replace(/\s+/g, "");
  if (s.startsWith("-")) { neg = !neg; s = s.slice(1); }
  else if (s.startsWith("+")) s = s.slice(1);
  if (!/^(\d+\.?\d*|\.\d+)$/.test(s)) return { invalid: true };
  const n = parseFloat(s);
  return { value: Math.round((neg ? -n : n) * 100) / 100, suffix };
}

/* ------------------------------------------------------------------ */
/* Turning the matrix into transactions                                 */
/* ------------------------------------------------------------------ */
function cell(row, idx) { return idx == null || idx < 0 ? "" : (row[idx] == null ? "" : row[idx]); }
function isBlank(v) { return v == null || (typeof v === "string" && v.trim() === ""); }

export function isoToday(today = new Date()) {
  return `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
}
export function isoToLocalNoon(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d, 12, 0, 0);
}

export function extractTransactions(matrix, headerIndex, mapping, opts = {}) {
  const today = opts.today || new Date();
  const todayISO = isoToday(today);
  const tomorrow = new Date(today.getTime() + 86400000);
  const maxISO = isoToday(tomorrow);
  const rows = [];
  let ignored = 0;
  let prev = null;

  for (let i = headerIndex + 1; i < matrix.length; i++) {
    const row = matrix[i];
    if (!row || row.every(isBlank)) continue;

    const rawDate = cell(row, mapping.date);
    const rawDesc = cell(row, mapping.desc);
    const descStr = rawDesc instanceof Date ? "" : String(rawDesc).trim();
    const dRes = parseAmountCell(cell(row, mapping.debit));
    const cRes = parseAmountCell(cell(row, mapping.credit));
    const bRes = parseAmountCell(cell(row, mapping.balance));
    const noDate = isBlank(rawDate);
    const noAmounts = dRes.empty && cRes.empty;

    // Repeated header lines (page breaks) and other non-transaction lines
    if (!noDate && SYNONYMS.date.includes(normHeader(rawDate))) { ignored++; continue; }
    const hasValidDate = !noDate && parseDateCell(rawDate) !== null;
    if (noAmounts && !hasValidDate && !noDate) { ignored++; continue; } // e.g. "Opening Balance", "*****", page footers
    if (noDate && noAmounts) {
      const looksLikeSummary = /^(opening|closing|total|page|statement|generated|end of|balance)/i.test(descStr);
      // A line with only text (no date, no amounts, no balance) is narration that wrapped from the row above.
      const isWrappedNarration = descStr && bRes.empty && !looksLikeSummary && prev &&
        prev.errors.length === 0 && descStr.length < 200;
      if (isWrappedNarration) {
        prev.desc += " " + descStr;
        prev._needsRecat = true; // category is re-suggested once the full text is known
      } else ignored++;
      continue;
    }

    const errors = [], warnings = [];
    let date = null;
    if (noDate) errors.push("Missing date");
    else {
      date = parseDateCell(rawDate);
      if (!date) errors.push(`Unrecognised date "${rawDate instanceof Date ? rawDate.toDateString() : rawDate}"`);
      else if (date < "2000-01-01") errors.push("Date is out of range");
      else if (date > maxISO) errors.push("Date is in the future");
    }
    if (!descStr) errors.push("Missing description");

    let debit = 0, credit = 0;
    if (dRes.invalid) errors.push("Debit amount is not a number");
    else if (!dRes.empty) debit = Math.abs(dRes.value);
    if (cRes.invalid) errors.push("Credit amount is not a number");
    else if (!cRes.empty) credit = Math.abs(cRes.value);

    let type = null, amount = null;
    if (!dRes.invalid && !cRes.invalid) {
      if (debit > 0 && credit > 0) errors.push("Both debit and credit have a value");
      else if (debit > 0) { type = "debit"; amount = debit; }
      else if (credit > 0) { type = "credit"; amount = credit; }
      else errors.push("No debit or credit amount");
    }

    let balance = null;
    if (bRes.invalid) warnings.push("Balance could not be read");
    else if (!bRes.empty) balance = bRes.suffix === "dr" ? -Math.abs(bRes.value) : bRes.value;

    const tx = {
      rowNum: i + 1, date, desc: descStr, debit: debit || null, credit: credit || null,
      balance, type, amount, errors, warnings
    };
    if (!errors.length) {
      const s = suggestCategory(descStr, type);
      tx.category = s.category; tx.categoryMatched = s.matched;
    } else { tx.category = null; tx.categoryMatched = false; }
    rows.push(tx);
    prev = tx;
  }

  for (const r of rows) {
    if (r._needsRecat && r.type) {
      const s = suggestCategory(r.desc, r.type);
      r.category = s.category; r.categoryMatched = s.matched;
    }
    delete r._needsRecat;
  }
  return { rows, ignored, todayISO };
}

/* ------------------------------------------------------------------ */
/* Duplicate detection                                                  */
/* ------------------------------------------------------------------ */
export function cyrb53(str, seed = 0) {
  let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
  for (let i = 0, ch; i < str.length; i++) {
    ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507); h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507); h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

// Every valid row gets a stable id (row.hash). It is built from user + account + date + description + type + amount,
// plus "which occurrence" of that identical combination it is within the file. Same file (or an overlapping
// statement) imported again therefore gives the same ids, and the app can recognise what is already saved.
// Balance is deliberately NOT part of the id, so a re-export without a Balance column still matches.
export function assignHashes(rows, { uid, accountId }) {
  const seenBase = new Map();
  const seenFull = new Map();
  for (const r of rows) {
    if (r.errors.length) continue;
    const base = [uid, accountId, r.date, normText(r.desc), r.type, r.amount.toFixed(2)].join("|");
    const n = seenBase.get(base) || 0;
    seenBase.set(base, n + 1);
    const full = base + "|" + (r.balance == null ? "" : r.balance.toFixed(2));
    const f = seenFull.get(full) || 0;
    seenFull.set(full, f + 1);
    const key = base + "#" + n;
    r.hash = "imp_" + cyrb53(key, 0).toString(36) + cyrb53(key, 7).toString(36);
    r.repeatInFile = f > 0; // identical in every column (incl. balance) to an earlier row of this file
  }
  return rows;
}

// Sets r.status: invalid | duplicate | dup-file | manual-match | new, and whether it is selected / locked.
export function classifyRows(rows, { knownHashes = new Set(), manualCounts = new Map() } = {}) {
  const manual = new Map(manualCounts); // copy, so each manual entry can only match one row
  for (const r of rows) {
    r.locked = false; r.selected = false;
    if (r.errors.length) { r.status = "invalid"; r.statusLabel = r.errors[0]; r.locked = true; continue; }
    if (knownHashes.has(r.hash)) { r.status = "duplicate"; r.statusLabel = "Already imported"; r.locked = true; continue; }
    if (r.repeatInFile) { r.status = "dup-file"; r.statusLabel = "Repeated row in file"; continue; }
    if (r.type === "debit") {
      const key = `${r.date}|${r.amount.toFixed(2)}`;
      const left = manual.get(key) || 0;
      if (left > 0) { manual.set(key, left - 1); r.status = "manual-match"; r.statusLabel = "Looks like a manual entry"; continue; }
    }
    r.status = "new"; r.statusLabel = "New"; r.selected = true;
  }
  return rows;
}

export function summarizeRows(rows) {
  const s = { total: rows.length, newCount: 0, duplicate: 0, dupFile: 0, manualMatch: 0, invalid: 0,
    selected: 0, selDebit: 0, selCredit: 0, selDebitTotal: 0, selCreditTotal: 0 };
  for (const r of rows) {
    if (r.status === "new") s.newCount++;
    else if (r.status === "duplicate") s.duplicate++;
    else if (r.status === "dup-file") s.dupFile++;
    else if (r.status === "manual-match") s.manualMatch++;
    else if (r.status === "invalid") s.invalid++;
    if (r.selected && !r.locked) {
      s.selected++;
      if (r.type === "debit") { s.selDebit++; s.selDebitTotal += r.amount; }
      else { s.selCredit++; s.selCreditTotal += r.amount; }
    }
  }
  s.selDebitTotal = Math.round(s.selDebitTotal * 100) / 100;
  s.selCreditTotal = Math.round(s.selCreditTotal * 100) / 100;
  s.net = Math.round((s.selCreditTotal - s.selDebitTotal) * 100) / 100;
  return s;
}