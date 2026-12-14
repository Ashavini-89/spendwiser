import { auth, db } from "./firebase-config.js";
import {
  createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut, onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  collection, addDoc, query, where, onSnapshot, serverTimestamp, orderBy, doc, setDoc,
  increment, writeBatch, Timestamp
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import {
  EXPENSE_CATEGORIES, INCOME_CATEGORIES, FIELDS, autoCategory, parseCSV, findHeader, mapColumnsFromRow,
  extractTransactions, assignHashes, classifyRows, summarizeRows, isoToLocalNoon
} from "./statement-utils.js";

/* =====================================================================
   CONFIG
   ===================================================================== */
// Optional: paste a Zylalabs "Real-Time Amazon Data" API key to get live Amazon prices on the Price Compare page.
// Left as-is, the page keeps showing the reference prices.
const ZYLA_API_KEY = "PASTE_YOUR_KEY_HERE";
const LIVE_PRICES_ENABLED = ZYLA_API_KEY && !ZYLA_API_KEY.startsWith("PASTE");

const CATEGORY_COLORS = {
  Food: "#2ee6a8", Transport: "#4d8dff", Shopping: "#ffb648",
  Utilities: "#a06cff", Health: "#ff5c6c", Entertainment: "#ff5ca8", Others: "#8891a8"
};
const INCOME_COLORS = {
  "Property Rent": "#2ee6a8", "FD Interest": "#4d8dff",
  "Dividend": "#ffb648", "SIP/Mutual Fund Payout": "#a06cff", "Other": "#8891a8"
};

/* =====================================================================
   SMALL HELPERS
   ===================================================================== */
const $ = (id) => document.getElementById(id);
function val(id) { return $(id).value; }
function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function round2(n) { return Math.round(n * 100) / 100; }
function inr(n, { sign = false } = {}) {
  const v = round2(n || 0);
  const abs = Math.abs(v).toLocaleString("en-IN", { minimumFractionDigits: Number.isInteger(v) ? 0 : 2, maximumFractionDigits: 2 });
  return (v < 0 ? "-" : sign && v > 0 ? "+" : "") + "₹" + abs;
}
function toDate(ts) { return ts && ts.toDate ? ts.toDate() : new Date(); }
function fmtDate(ts) {
  const d = toDate(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function sameMonth(a, b) { return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth(); }
function inMonth(ts, y, m) { const d = toDate(ts); return d.getFullYear() === y && d.getMonth() === m; }
function sumAmount(list) { return round2(list.reduce((s, e) => s + (Number(e.amount) || 0), 0)); }
function groupSum(arr, keyFn) {
  const out = {};
  arr.forEach(item => { const k = keyFn(item); out[k] = round2((out[k] || 0) + (Number(item.amount) || 0)); });
  return out;
}
function monthName(y, m, long = true) { return new Date(y, m, 1).toLocaleString("default", { month: long ? "long" : "short", year: long ? "numeric" : undefined }); }
function prevMonth(y, m) { return m === 0 ? { y: y - 1, m: 11 } : { y, m: m - 1 }; }
function monthsEnding(y, m, n) {
  const out = [];
  for (let i = n - 1; i >= 0; i--) { const d = new Date(y, m - i, 1); out.push({ y: d.getFullYear(), m: d.getMonth() }); }
  return out;
}
function safe(fn) { try { fn(); } catch (e) { console.error(`[SpendWise] ${fn.name} failed:`, e); } }

function showAppError(message) {
  let box = $("app-error");
  if (!box) {
    box = document.createElement("div");
    box.id = "app-error";
    box.className = "notice error";
    document.querySelector("main").prepend(box);
  }
  box.textContent = message;
}
function clearAppError() { const box = $("app-error"); if (box) box.remove(); }

/* =====================================================================
   STATE
   ===================================================================== */
let currentUid = null;
let allTransactions = [];   // every document in "expenses": manual + imported, debits and credits
let allExpenses = [];       // debits only (older documents without a "type" count as debits)
let allCredits = [];        // credits (income) from imported statements
let budgets = {};           // category -> monthly limit
let accounts = [];
let passiveIncomes = [];
let knownHashes = new Set();     // ids of already-imported statement rows
const localImported = new Set(); // same, but added the instant a batch commits (before the listener catches up)
let unsubscribers = [];
let viewMonth = { y: new Date().getFullYear(), m: new Date().getMonth() };
let monthPickedAutomatically = false;
const imp = { matrix: null, workbook: null, fileName: "", headerIndex: 0, mapping: {}, rows: [], ignored: 0, importing: false };

/* =====================================================================
   AUTH
   ===================================================================== */
const authScreen = $("auth-screen");
const appShell = $("app-shell");
const authError = $("auth-error");

$("signup-btn").onclick = async () => {
  try { await createUserWithEmailAndPassword(auth, val("auth-email"), val("auth-password")); }
  catch (e) { authError.textContent = e.message; }
};
$("login-btn").onclick = async () => {
  try { await signInWithEmailAndPassword(auth, val("auth-email"), val("auth-password")); }
  catch (e) { authError.textContent = e.message; }
};
$("logout-btn").onclick = () => signOut(auth);

function stopListeners() { unsubscribers.forEach(u => { try { u(); } catch (e) { /* already stopped */ } }); unsubscribers = []; }
function resetState() {
  allTransactions = []; allExpenses = []; allCredits = []; budgets = {}; accounts = []; passiveIncomes = [];
  knownHashes = new Set(); localImported.clear(); monthPickedAutomatically = false;
  viewMonth = { y: new Date().getFullYear(), m: new Date().getMonth() };
  resetImport();
}

onAuthStateChanged(auth, (user) => {
  stopListeners();
  resetState();
  if (user) {
    currentUid = user.uid;
    authScreen.classList.add("hidden");
    appShell.classList.remove("hidden");
    $("user-email-label").textContent = user.email;
    $("user-initials").textContent = (user.email || "U").slice(0, 2).toUpperCase();
    authError.textContent = "";
    listenExpenses(user.uid);
    listenBudgets(user.uid);
    listenAccounts(user.uid);
    listenPassiveIncome(user.uid);
  } else {
    currentUid = null;
    authScreen.classList.remove("hidden");
    appShell.classList.add("hidden");
    renderAll();
  }
});

/* =====================================================================
   NAVIGATION
   ===================================================================== */
document.querySelectorAll(".nav-item[data-page]").forEach(btn => {
  btn.onclick = () => {
    document.querySelectorAll(".nav-item[data-page]").forEach(b => b.classList.remove("active"));
    btn.classList.add("active");
    document.querySelectorAll(".page").forEach(p => p.classList.add("hidden"));
    $("page-" + btn.dataset.page).classList.remove("hidden");
    $("page-title").textContent = btn.textContent.trim().replace(/^\S+\s/, "");
    if (btn.dataset.page === "advisor") initAdvisor();
    if (btn.dataset.page === "import") populateImportAccounts();
    if (btn.dataset.page === "pricecompare" && LIVE_PRICES_ENABLED && !livePricesTried) renderPriceCompare(true);
  };
});
function showPage(name) { document.querySelector(`.nav-item[data-page="${name}"]`).click(); }
$("dash-import-btn").onclick = () => showPage("import");
$("bal-import-btn").onclick = () => showPage("import");
$("imp-go-accounts").onclick = (e) => { e.preventDefault(); showPage("balance"); };

/* =====================================================================
   FIRESTORE LISTENERS
   ===================================================================== */
function onListenError(label) {
  return (err) => {
    console.error(`[SpendWise] ${label} listener error:`, err);
    showAppError(`Could not load ${label}: ${err.message}`);
  };
}

function listenExpenses(uid) {
  const q = query(collection(db, "expenses"), where("uid", "==", uid), orderBy("createdAt", "desc"));
  unsubscribers.push(onSnapshot(q, (snap) => {
    clearAppError();
    allTransactions = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    allExpenses = allTransactions.filter(t => t.type !== "credit");
    allCredits = allTransactions.filter(t => t.type === "credit");
    knownHashes = new Set(allTransactions.filter(t => t.importHash).map(t => t.importHash));
    // First load: if this month is empty but other months have data (typical after importing an old statement), jump to the latest month with data.
    if (!monthPickedAutomatically && allTransactions.length) {
      monthPickedAutomatically = true;
      if (!allTransactions.some(t => inMonth(t.createdAt, viewMonth.y, viewMonth.m))) {
        const latest = toDate(allTransactions[0].createdAt);
        viewMonth = { y: latest.getFullYear(), m: latest.getMonth() };
      }
    }
    renderAll();
    if (imp.matrix) safe(buildPreview);
  }, onListenError("transactions")));
}

function listenBudgets(uid) {
  const q = query(collection(db, "budgets"), where("uid", "==", uid));
  unsubscribers.push(onSnapshot(q, (snap) => {
    budgets = {};
    snap.docs.forEach(d => { const data = d.data(); if (data.limit) budgets[data.category] = data.limit; });
    renderAll();
  }, onListenError("budgets")));
}

function listenAccounts(uid) {
  const q = query(collection(db, "accounts"), where("uid", "==", uid));
  unsubscribers.push(onSnapshot(q, (snap) => {
    accounts = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    populateAccountDropdown();
    populateImportAccounts();
    renderAll();
    if (imp.matrix) safe(renderPreview);
  }, onListenError("accounts")));
}

function listenPassiveIncome(uid) {
  const q = query(collection(db, "passiveIncome"), where("uid", "==", uid));
  unsubscribers.push(onSnapshot(q, (snap) => {
    passiveIncomes = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    safe(renderPassiveIncomePage);
  }, onListenError("passive income")));
}

/* =====================================================================
   MONTH SELECTORS (Dashboard, Budget Limits and Monthly Report share one selected month)
   ===================================================================== */
const MONTH_SELECTS = ["dash-month-select", "report-month-select", "budget-month-select"];
function availableMonths() {
  const found = new Map();
  const add = (y, m) => found.set(y * 12 + m, { y, m });
  monthsEnding(new Date().getFullYear(), new Date().getMonth(), 6).forEach(x => add(x.y, x.m));
  allTransactions.forEach(t => { const d = toDate(t.createdAt); add(d.getFullYear(), d.getMonth()); });
  add(viewMonth.y, viewMonth.m);
  return [...found.entries()].sort((a, b) => b[0] - a[0]).map(e => e[1]);
}
function refreshMonthSelects() {
  const html = availableMonths().map(({ y, m }) => `<option value="${y}-${m}">${esc(monthName(y, m))}</option>`).join("");
  MONTH_SELECTS.forEach(id => { $(id).innerHTML = html; $(id).value = `${viewMonth.y}-${viewMonth.m}`; });
}
function setViewMonth(y, m) { viewMonth = { y, m }; renderAll(); }
MONTH_SELECTS.forEach(id => {
  $(id).onchange = () => { const [y, m] = $(id).value.split("-").map(Number); setViewMonth(y, m); };
});

/* =====================================================================
   DATA HELPERS: monthly totals and budgets
   ===================================================================== */
function monthData(y, m) {
  const exp = allExpenses.filter(e => inMonth(e.createdAt, y, m));
  const cred = allCredits.filter(e => inMonth(e.createdAt, y, m));
  const spent = sumAmount(exp), income = sumAmount(cred);
  const savings = round2(income - spent);
  return { exp, cred, spent, income, savings, rate: income > 0 ? (savings / income) * 100 : null };
}

function budgetStatus(y, m) {
  const exp = allExpenses.filter(e => inMonth(e.createdAt, y, m));
  const spentByCat = groupSum(exp, e => e.category || "Others");
  const rows = Object.entries(budgets).map(([category, limit]) => {
    const spent = spentByCat[category] || 0;
    const pct = limit ? Math.round((spent / limit) * 100) : 0;
    return { category, limit, spent, remaining: round2(limit - spent), pct, state: pct >= 100 ? "over" : pct >= 90 ? "warn" : "ok" };
  }).sort((a, b) => b.pct - a.pct);
  const totalLimit = round2(rows.reduce((s, r) => s + r.limit, 0));
  const totalSpent = round2(rows.reduce((s, r) => s + r.spent, 0));
  const unbudgeted = Object.entries(spentByCat).filter(([c]) => !(c in budgets)).map(([category, spent]) => ({ category, spent })).sort((a, b) => b.spent - a.spent);
  return { rows, totalLimit, totalSpent, unbudgeted, spentByCat };
}

/* =====================================================================
   DRAWING CHARTS (Chart.js is optional: the app still works if it failed to load)
   ===================================================================== */
const charts = {};
function drawChart(canvasId, config) {
  if (charts[canvasId]) { charts[canvasId].destroy(); delete charts[canvasId]; }
  if (typeof Chart === "undefined" || !config) return;
  charts[canvasId] = new Chart($(canvasId), config);
}
function baseChartOptions() {
  return {
    responsive: true,
    plugins: { legend: { labels: { color: "#e8eaf0" } } },
    scales: {
      x: { ticks: { color: "#8891a8" }, grid: { color: "#263049" } },
      y: { ticks: { color: "#8891a8" }, grid: { color: "#263049" }, beginAtZero: true }
    }
  };
}

/* =====================================================================
   RENDER ALL
   ===================================================================== */
function renderAll() {
  safe(refreshMonthSelects);
  safe(renderDashboard);
  safe(renderBalancePage);
  safe(renderReportsPage);
  safe(renderBudgetsPage);
  safe(renderLocationsPage);
  safe(renderPassiveIncomePage);
}

/* =====================================================================
   SMART SAVINGS TIPS (rule-based, from the user's real data)
   ===================================================================== */
function generateSmartTips() {
  const b = budgetStatus(viewMonth.y, viewMonth.m);
  const tips = [];
  b.rows.forEach(r => {
    if (r.pct >= 100) tips.push(`🔴 You've gone ${r.pct - 100}% OVER your ${r.category} budget (${inr(r.spent)} of ${inr(r.limit)}). Consider pausing non-essential ${r.category.toLowerCase()} spending for the rest of the month.`);
    else if (r.pct >= 90) tips.push(`🟠 You've used ${r.pct}% of your ${r.category} budget (${inr(r.spent)} of ${inr(r.limit)}). Consider cutting back to avoid going over.`);
    else if (r.pct >= 75) tips.push(`🟡 You're at ${r.pct}% of your ${r.category} budget — keep an eye on ${r.category.toLowerCase()} spending this month.`);
  });
  if (tips.length === 0) {
    if (b.rows.length === 0) tips.push("Set a few budget limits on the Budget Limits page to unlock personalized savings tips here.");
    else tips.push("✅ You're within budget across all categories this month. Nice work!");
  }
  return tips;
}

/* =====================================================================
   DASHBOARD
   ===================================================================== */
function setStat(id, text, deltaId, deltaText, deltaClass = "") {
  $(id).textContent = text;
  if (deltaId) { $(deltaId).textContent = deltaText || ""; $(deltaId).className = "delta " + deltaClass; }
}

function renderDashboard() {
  const { y, m } = viewMonth;
  const d = monthData(y, m);
  const p = prevMonth(y, m);
  const prev = monthData(p.y, p.m);
  const b = budgetStatus(y, m);

  const totalBalance = round2(accounts.reduce((s, a) => s + (Number(a.balance) || 0), 0));
  setStat("stat-balance", inr(totalBalance), "stat-balance-delta",
    accounts.length ? `${accounts.length} account${accounts.length === 1 ? "" : "s"} linked` : "Add an account to get started");

  setStat("stat-income", inr(d.income), "stat-income-delta",
    d.cred.length ? `${d.cred.length} credit${d.cred.length === 1 ? "" : "s"} in ${monthName(y, m, false)}` : "No income recorded — import a statement", d.cred.length ? "up" : "");

  let spendDelta = `${d.exp.length} transaction${d.exp.length === 1 ? "" : "s"}`;
  if (prev.spent > 0) {
    const change = Math.round(((d.spent - prev.spent) / prev.spent) * 100);
    spendDelta = `${change >= 0 ? "▲" : "▼"} ${Math.abs(change)}% vs ${monthName(p.y, p.m, false)}`;
  }
  setStat("stat-spend", inr(d.spent), "stat-spend-delta", spendDelta);

  setStat("stat-savings-amt", d.income > 0 ? inr(d.savings) : "—", "stat-savings-amt-delta",
    d.income > 0 ? "Income minus expenses" : "Needs income data", d.income > 0 && d.savings >= 0 ? "up" : "");

  if (d.rate !== null) setStat("stat-savings", `${Math.round(d.rate)}%`, "stat-savings-delta", "of income saved", d.rate >= 0 ? "up" : "");
  else setStat("stat-savings", "—", "stat-savings-delta", "Needs income data");

  if (b.totalLimit > 0) {
    const pct = Math.round((b.totalSpent / b.totalLimit) * 100);
    setStat("stat-budget", `${pct}%`, "stat-budget-delta", `${inr(Math.max(b.totalLimit - b.totalSpent, 0))} remaining`);
  } else setStat("stat-budget", "—", "stat-budget-delta", "Set budgets in Budget Limits");

  $("smart-tips-list").innerHTML = generateSmartTips().map(t => `<li>${esc(t)}</li>`).join("");

  // Income vs expenses, last 6 months ending at the selected month (real figures)
  const months = monthsEnding(y, m, 6);
  drawChart("chart-income-expense", {
    type: "line",
    data: {
      labels: months.map(x => monthName(x.y, x.m, false)),
      datasets: [
        { label: "Expenses", data: months.map(x => monthData(x.y, x.m).spent), borderColor: "#ff5c6c", backgroundColor: "transparent", tension: 0.3 },
        { label: "Income", data: months.map(x => monthData(x.y, x.m).income), borderColor: "#2ee6a8", backgroundColor: "transparent", tension: 0.3 }
      ]
    },
    options: baseChartOptions()
  });

  // Category donut for the selected month
  const byCat = groupSum(d.exp, e => e.category || "Others");
  const cats = Object.keys(byCat);
  if (cats.length) {
    drawChart("chart-category-donut", {
      type: "doughnut",
      data: { labels: cats, datasets: [{ data: Object.values(byCat), backgroundColor: cats.map(c => CATEGORY_COLORS[c] || "#8891a8") }] },
      options: { plugins: { legend: { display: false } } }
    });
  } else drawChart("chart-category-donut", null);
  $("category-legend").innerHTML = cats.length
    ? cats.map(cat => `<li><span><span class="legend-dot" style="background:${CATEGORY_COLORS[cat] || "#8891a8"}"></span>${esc(cat)}</span><span>${inr(byCat[cat])}</span></li>`).join("")
    : `<li class="muted">No spending recorded in ${esc(monthName(y, m))}.</li>`;

  // Recent transactions: manual and imported, expenses and credits together
  $("recent-tx-list").innerHTML = allTransactions.slice(0, 8).map(t => {
    const credit = t.type === "credit";
    return `<li><div><div>${esc(t.description)}${t.source === "import" ? '<span class="tx-tag">imported</span>' : ""}</div>
      <span class="tx-cat">${esc(t.category || "")} · ${fmtDate(t.createdAt)}${t.location && t.location !== "Unspecified" ? " · " + esc(t.location) : ""}</span></div>
      <span class="amt ${credit ? "credit" : ""}">${credit ? "+" : "-"}${inr(t.amount)}</span></li>`;
  }).join("") || "<li class='muted'>No transactions yet — add an expense or import a bank statement.</li>";
}

/* =====================================================================
   ACCOUNT BALANCE
   ===================================================================== */
let networthRevealed = false;
let networthValue = 0;
$("reveal-networth").onclick = () => {
  networthRevealed = !networthRevealed;
  renderBalancePage();
};

function renderBalancePage() {
  networthValue = round2(accounts.reduce((s, a) => s + (Number(a.balance) || 0), 0));
  $("networth-value").textContent = networthRevealed ? inr(networthValue) : "₹••,•••";
  $("reveal-networth").textContent = networthRevealed ? "🙈 Hide" : "👁 Reveal";
  $("networth-delta").textContent = `${accounts.length} linked account${accounts.length === 1 ? "" : "s"}`;

  const TAGS = ["savings", "salary", "rd"], COLORS = ["green", "blue", "purple"];
  $("account-cards").innerHTML = accounts.map((a, i) => `
    <div class="card account-card">
      <span class="tag ${TAGS[i % 3]}">${esc(a.type)}</span>
      <h4>${esc(a.name)}</h4>
      <span class="muted">${a.last4 ? "XXXX " + esc(a.last4) : "&nbsp;"}</span>
      <span class="big-value ${COLORS[i % 3]}">${inr(a.balance)}</span>
    </div>`).join("") || "<p class='muted'>No accounts added yet — click + Add Account to get started.</p>";

  const LIMIT = 300;
  $("balance-tx-table").querySelector("tbody").innerHTML = allTransactions.slice(0, LIMIT).map(t => {
    const credit = t.type === "credit";
    return `<tr><td>${fmtDate(t.createdAt)}</td><td>${esc(t.description)}</td><td>${esc(t.category || "")}</td><td>${esc(t.location || "-")}</td>
      <td class="amt ${credit ? "credit" : ""}">${credit ? "+" : "-"}${inr(t.amount)}</td></tr>`;
  }).join("") || `<tr><td colspan="5" class="muted">No transactions yet</td></tr>`;
}

const accountModal = $("account-modal");
$("open-add-account").onclick = () => accountModal.classList.remove("hidden");
$("cancel-account-btn").onclick = () => accountModal.classList.add("hidden");
$("save-account-btn").onclick = async () => {
  if (!currentUid) return;
  const name = val("acc-name").trim();
  const type = val("acc-type");
  const last4 = val("acc-last4").trim();
  const balance = parseFloat(val("acc-balance"));
  if (!name || isNaN(balance)) return;
  await addDoc(collection(db, "accounts"), { uid: currentUid, name, type, last4, balance, createdAt: serverTimestamp() });
  $("acc-name").value = ""; $("acc-last4").value = ""; $("acc-balance").value = "";
  accountModal.classList.add("hidden");
};

/* =====================================================================
   MANUAL EXPENSE ENTRY (unchanged behaviour, plus: choose the account to pay from)
   ===================================================================== */
const expenseModal = $("expense-modal");
function populateAccountDropdown() {
  const sel = $("exp-account");
  const keep = sel.value;
  sel.innerHTML = `<option value="">No account (don't change a balance)</option>` +
    accounts.map(a => `<option value="${esc(a.id)}">${esc(a.name)} (${inr(a.balance)})</option>`).join("");
  if (keep && accounts.some(a => a.id === keep)) sel.value = keep;
}
$("open-add-expense").onclick = () => { populateAccountDropdown(); expenseModal.classList.remove("hidden"); };
$("cancel-expense-btn").onclick = () => expenseModal.classList.add("hidden");
$("save-expense-btn").onclick = async () => {
  if (!currentUid) return;
  const desc = val("exp-desc").trim();
  const amount = parseFloat(val("exp-amount"));
  const manualCat = val("exp-category");
  const location = val("exp-location").trim() || "Unspecified";
  const accountId = val("exp-account");
  if (!desc || !amount || amount <= 0) return;

  const batch = writeBatch(db);
  batch.set(doc(collection(db, "expenses")), {
    uid: currentUid, description: desc, amount, category: manualCat || autoCategory(desc), type: "debit",
    source: "manual", location, accountId: accountId || null, createdAt: serverTimestamp()
  });
  // The expense and the balance change are saved together, so one can never happen without the other.
  if (accountId) batch.update(doc(db, "accounts", accountId), { balance: increment(-amount) });
  await batch.commit();

  $("exp-desc").value = ""; $("exp-amount").value = ""; $("exp-category").value = ""; $("exp-location").value = "";
  expenseModal.classList.add("hidden");
};

/* =====================================================================
   BUDGET LIMITS (category-wise spending vs monthly budget, with alerts)
   ===================================================================== */
const budgetModal = $("budget-modal");
function openBudgetModal(category, limit) {
  if (category) $("budget-category").value = category;
  $("budget-limit").value = limit || "";
  budgetModal.classList.remove("hidden");
}
$("open-new-budget").onclick = () => openBudgetModal();
$("cancel-budget-btn").onclick = () => budgetModal.classList.add("hidden");
$("save-budget-btn").onclick = async () => {
  if (!currentUid) return;
  const category = val("budget-category");
  const limit = parseFloat(val("budget-limit"));
  if (!limit || limit <= 0) return;
  await setDoc(doc(db, "budgets", currentUid + "_" + category), { uid: currentUid, category, limit });
  $("budget-limit").value = "";
  budgetModal.classList.add("hidden");
};
["budget-grid", "budget-unbudgeted"].forEach(id => {
  $(id).addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-cat]");
    if (btn) openBudgetModal(btn.dataset.cat, budgets[btn.dataset.cat]);
  });
});

function renderBudgetsPage() {
  const { y, m } = viewMonth;
  const b = budgetStatus(y, m);

  $("budget-summary").innerHTML = `
    <div class="stat-card"><span class="label">TOTAL BUDGET</span><span class="value">${inr(b.totalLimit)}</span><span class="delta">${b.rows.length} categor${b.rows.length === 1 ? "y" : "ies"}</span></div>
    <div class="stat-card"><span class="label">SPENT (BUDGETED CATEGORIES)</span><span class="value">${inr(b.totalSpent)}</span><span class="delta">${esc(monthName(y, m))}</span></div>
    <div class="stat-card"><span class="label">${b.totalSpent > b.totalLimit ? "OVER BUDGET BY" : "REMAINING"}</span><span class="value" style="${b.totalSpent > b.totalLimit ? "color:var(--red)" : ""}">${inr(Math.abs(b.totalLimit - b.totalSpent))}</span></div>`;

  $("budget-alerts").innerHTML = b.rows.filter(r => r.pct >= 90).map(r => r.pct >= 100
    ? `<div class="alert-banner red">🔴 <b>${esc(r.category)}</b> budget exceeded by ${inr(r.spent - r.limit)} (${inr(r.spent)} spent of ${inr(r.limit)}).</div>`
    : `<div class="alert-banner amber">🟠 <b>${esc(r.category)}</b> is at ${r.pct}% of its budget — only ${inr(r.remaining)} left.</div>`).join("");

  $("budget-grid").innerHTML = b.rows.map(r => {
    const color = r.pct >= 100 ? "#ff5c6c" : r.pct >= 80 ? "#ffb648" : "#2ee6a8";
    return `
      <div class="card budget-card">
        <div class="row-between"><h4 style="margin:0">${esc(r.category)}</h4><span class="budget-pct" style="background:${color}22;color:${color}">${r.pct}%</span></div>
        <span class="muted">Limit: ${inr(r.limit)}</span>
        <div class="budget-bar-bg"><div class="budget-bar-fill" style="width:${Math.min(r.pct, 100)}%;background:${color}"></div></div>
        <div class="row-between" style="margin:0">
          <span class="muted">Spent: ${inr(r.spent)}</span>
          <span style="${r.spent > r.limit ? "color:#ff5c6c" : "color:var(--muted)"}">${r.spent > r.limit ? "Over by " + inr(r.spent - r.limit) : inr(r.remaining) + " left"}</span>
        </div>
        <button class="small-btn secondary" data-cat="${esc(r.category)}">Edit limit</button>
      </div>`;
  }).join("") || "<p class='muted'>No budgets set yet — click + New Budget to set a monthly limit for a category.</p>";

  $("budget-unbudgeted").innerHTML = b.unbudgeted.length ? `
    <div class="card"><h3>Spending without a budget — ${esc(monthName(y, m))}</h3>
      <ul class="tx-list">${b.unbudgeted.map(u => `<li><span>${esc(u.category)}</span><span>${inr(u.spent)} <button class="small-btn secondary" style="margin-left:10px" data-cat="${esc(u.category)}">Set budget</button></span></li>`).join("")}</ul>
    </div>` : "";
}

/* =====================================================================
   MONTHLY REPORT
   ===================================================================== */
function buildInsights(y, m) {
  const d = monthData(y, m);
  if (!d.exp.length && !d.cred.length) return ["No transactions in this month yet. Add expenses or import a bank statement to see insights."];
  const out = [];
  const p = prevMonth(y, m);
  const prev = monthData(p.y, p.m);
  const b = budgetStatus(y, m);

  if (d.spent > 0) {
    const byCat = Object.entries(b.spentByCat).sort((a, c) => c[1] - a[1]);
    const [topCat, topAmt] = byCat[0];
    out.push(`🏷️ ${topCat} was your biggest category: ${inr(topAmt)} (${Math.round((topAmt / d.spent) * 100)}% of spending).`);
    const biggest = d.exp.reduce((a, c) => (c.amount > a.amount ? c : a));
    out.push(`💸 Largest single expense: ${inr(biggest.amount)} — ${biggest.description} on ${fmtDate(biggest.createdAt)}.`);
    const now = new Date();
    const days = sameMonth(now, new Date(y, m, 1)) ? now.getDate() : new Date(y, m + 1, 0).getDate();
    out.push(`📅 You spent about ${inr(d.spent / days)} per day on average.`);
    if (prev.spent > 0) {
      const diff = d.spent - prev.spent;
      out.push(`${diff > 0 ? "📈" : "📉"} Spending is ${diff > 0 ? "up" : "down"} ${inr(Math.abs(diff))} (${Math.abs(Math.round((diff / prev.spent) * 100))}%) compared with ${monthName(p.y, p.m)}.`);
    }
    if ((b.spentByCat.Others || 0) / d.spent > 0.3) out.push("🔎 Over 30% of your spending is in \"Others\". Re-categorise those transactions for clearer insights.");
  }
  if (d.income > 0) {
    out.push(d.savings >= 0
      ? `💰 You saved ${Math.round(d.rate)}% of your income (${inr(d.savings)}).`
      : `⚠️ You spent ${inr(-d.savings)} more than you earned this month.`);
  } else if (d.spent > 0) {
    out.push("ℹ️ No income (credits) recorded this month, so savings can't be calculated. Import a statement that includes your salary credit.");
  }
  b.rows.filter(r => r.state === "over").forEach(r => out.push(`🔴 Over budget in ${r.category} by ${inr(r.spent - r.limit)}.`));
  b.rows.filter(r => r.state === "warn").forEach(r => out.push(`🟠 ${r.category} is at ${r.pct}% of its budget.`));
  return out;
}

function renderReportsPage() {
  const { y, m } = viewMonth;
  const d = monthData(y, m);
  const p = prevMonth(y, m);
  const prev = monthData(p.y, p.m);
  const b = budgetStatus(y, m);

  $("rep-total-spent").textContent = inr(d.spent);
  $("rep-spent-sub").textContent = prev.spent > 0 ? `${d.spent >= prev.spent ? "▲" : "▼"} ${Math.abs(Math.round(((d.spent - prev.spent) / prev.spent) * 100))}% vs ${monthName(p.y, p.m, false)}` : "";
  $("rep-income").textContent = inr(d.income);
  $("rep-income-sub").textContent = d.cred.length ? `${d.cred.length} credit${d.cred.length === 1 ? "" : "s"}` : "No income recorded";
  $("rep-savings").textContent = d.income > 0 ? inr(d.savings) : "—";
  $("rep-savings-rate").textContent = d.rate !== null ? `${Math.round(d.rate)}%` : "—";
  $("rep-tx-count").textContent = d.exp.length + d.cred.length;
  $("rep-tx-sub").textContent = `${d.exp.length} expenses · ${d.cred.length} credits`;
  $("rep-chart-title").textContent = "Daily Spending — " + monthName(y, m);

  const daysInMonth = new Date(y, m + 1, 0).getDate();
  const daily = Array(daysInMonth).fill(0);
  d.exp.forEach(e => { daily[toDate(e.createdAt).getDate() - 1] += Number(e.amount) || 0; });
  drawChart("chart-daily-spend", {
    type: "bar",
    data: { labels: daily.map((_, i) => i + 1), datasets: [{ data: daily.map(round2), backgroundColor: "#4d8dff" }] },
    options: { ...baseChartOptions(), plugins: { legend: { display: false } } }
  });

  const byCat = b.spentByCat;
  const maxVal = Math.max(...Object.values(byCat), 1);
  $("rep-category-bars").innerHTML = Object.entries(byCat).sort((a, c) => c[1] - a[1]).map(([cat, amt]) => `
    <div style="margin-bottom:12px">
      <div class="row-between" style="margin:0 0 4px"><strong>${esc(cat)}</strong><span>${inr(amt)}${d.spent ? ` · ${Math.round((amt / d.spent) * 100)}%` : ""}</span></div>
      <div class="budget-bar-bg"><div class="budget-bar-fill" style="width:${(amt / maxVal) * 100}%;background:${CATEGORY_COLORS[cat] || "#8891a8"}"></div></div>
    </div>`).join("") || "<p class='muted'>No spending recorded this month.</p>";

  // Budget performance: chart + table
  if (b.rows.length) {
    drawChart("chart-budget-perf", {
      type: "bar",
      data: {
        labels: b.rows.map(r => r.category),
        datasets: [
          { label: "Budget", data: b.rows.map(r => r.limit), backgroundColor: "#4d8dff" },
          { label: "Spent", data: b.rows.map(r => r.spent), backgroundColor: b.rows.map(r => r.state === "over" ? "#ff5c6c" : r.state === "warn" ? "#ffb648" : "#2ee6a8") }
        ]
      },
      options: baseChartOptions()
    });
    $("rep-budget-table").innerHTML = `<table class="budget-table"><thead><tr><th>Category</th><th>Budget</th><th>Spent</th><th>Left</th><th>Status</th></tr></thead><tbody>` +
      b.rows.map(r => `<tr><td>${esc(r.category)}</td><td>${inr(r.limit)}</td><td>${inr(r.spent)}</td><td>${r.remaining < 0 ? "-" + inr(-r.remaining) : inr(r.remaining)}</td>
        <td><span class="pill ${r.state === "over" ? "over" : r.state === "warn" ? "warn" : "ok"}">${r.state === "over" ? "Over budget" : r.state === "warn" ? "Near limit" : "On track"}</span></td></tr>`).join("") +
      `</tbody></table>`;
  } else {
    drawChart("chart-budget-perf", null);
    $("rep-budget-table").innerHTML = "<p class='muted'>No budgets set. Add some on the Budget Limits page to see how you performed against them.</p>";
  }

  $("rep-insights").innerHTML = buildInsights(y, m).map(t => `<li>${esc(t)}</li>`).join("");
}

/* =====================================================================
   LOCATIONS
   ===================================================================== */
function renderLocationsPage() {
  const byLoc = {};
  allExpenses.forEach(e => {
    const loc = e.location || "Unspecified";
    byLoc[loc] = byLoc[loc] || { count: 0, total: 0 };
    byLoc[loc].count++;
    byLoc[loc].total += Number(e.amount) || 0;
  });
  $("location-cards").innerHTML = Object.entries(byLoc).map(([loc, data]) => `
    <div class="card"><h4 style="margin:0 0 4px">📍 ${esc(loc)}</h4>
      <div class="row-between" style="margin:0"><span class="muted">${data.count} transactions</span><span>${inr(data.total)}</span></div>
    </div>`).join("") || "<p class='muted'>No location data yet.</p>";

  $("location-tx-table").querySelector("tbody").innerHTML = allExpenses.slice(0, 300).map(e => `
    <tr><td>${fmtDate(e.createdAt)}</td><td>${esc(e.description)}</td><td>${esc(e.location || "-")}</td><td>${esc(e.category || "")}</td><td class="amt">-${inr(e.amount)}</td></tr>`).join("")
    || `<tr><td colspan="5" class="muted">No transactions yet</td></tr>`;
}

/* =====================================================================
   PASSIVE INCOME
   ===================================================================== */
const incomeModal = $("income-modal");
$("open-add-income").onclick = () => incomeModal.classList.remove("hidden");
$("cancel-income-btn").onclick = () => incomeModal.classList.add("hidden");
$("save-income-btn").onclick = async () => {
  if (!currentUid) return;
  const type = val("income-type");
  const desc = val("income-desc").trim();
  const amount = parseFloat(val("income-amount"));
  const frequency = val("income-frequency");
  if (!amount) return;
  await addDoc(collection(db, "passiveIncome"), { uid: currentUid, type, description: desc || type, amount, frequency, createdAt: serverTimestamp() });
  $("income-desc").value = ""; $("income-amount").value = "";
  incomeModal.classList.add("hidden");
};

function renderPassiveIncomePage() {
  const monthly = (i) => i.frequency === "yearly" ? i.amount / 12 : i.frequency === "quarterly" ? i.amount / 3 : i.amount;
  const total = passiveIncomes.reduce((s, i) => s + monthly(i), 0);
  $("pi-monthly-total").textContent = "₹" + Math.round(total).toLocaleString("en-IN");
  $("pi-yearly-total").textContent = "₹" + Math.round(total * 12).toLocaleString("en-IN");
  $("pi-count").textContent = passiveIncomes.length;

  const bySource = {};
  passiveIncomes.forEach(i => { bySource[i.type] = (bySource[i.type] || 0) + monthly(i); });
  drawChart("chart-income-donut", Object.keys(bySource).length ? {
    type: "doughnut",
    data: { labels: Object.keys(bySource), datasets: [{ data: Object.values(bySource), backgroundColor: Object.keys(bySource).map(k => INCOME_COLORS[k] || "#8891a8") }] },
    options: { plugins: { legend: { position: "bottom", labels: { color: "#e8eaf0" } } } }
  } : null);

  $("income-source-list").innerHTML = passiveIncomes.map(i => `
    <li><div><div>${esc(i.description)}</div><span class="tx-cat">${esc(i.type)} · ${esc(i.frequency)}</span></div>
    <span class="amt credit">+₹${Number(i.amount).toLocaleString("en-IN")}/${i.frequency === "monthly" ? "mo" : i.frequency === "yearly" ? "yr" : "qtr"}</span></li>`).join("")
    || "<li class='muted'>No income sources added yet.</li>";
}

/* =====================================================================
   PRICE COMPARE (reference prices; Amazon is live only when an API key is configured above)
   ===================================================================== */

/* =====================================================================
   PRICE COMPARE - LIVE GOOGLE SHOPPING RESULTS
   ===================================================================== */

async function searchProducts() {
  const input = $("product-search");
  const tbody = $("price-table").querySelector("tbody");
  const status = $("price-search-status");
  const query = input.value.trim();

  if (!query) {
    status.textContent = "Please enter a product name.";
    return;
  }

  status.textContent = "Searching for products...";
  tbody.innerHTML = `
    <tr><td colspan="5">Please wait...</td></tr>
  `;

  try {
   const response = await fetch(`https://spendwiser.onrender.com/api/products?q=${encodeURIComponent(query)}`);

    if (!response.ok) {
      throw new Error("Request failed: " + response.status);
    }

    const data = await response.json();

    const products = Array.isArray(data)
      ? data
      : (data.shopping_results || []);

    if (!products.length) {
      tbody.innerHTML = `
        <tr><td colspan="5">No products found.</td></tr>
      `;
      status.textContent = "Try another product name.";
      return;
    }

    tbody.innerHTML = products.map(product => {
      const title = esc(product.title || "Product");
      const price = esc(product.price || "Not available");
      const store = esc(product.source || "Store not listed");
      const rating = product.rating
        ? esc(String(product.rating))
        : "—";

      const productUrl =
        product.product_link || product.link || "";

      const safeUrl =
        /^https?:\/\//i.test(productUrl) ? productUrl : "";

      return `
        <tr>
          <td>${title}</td>
          <td>${price}</td>
          <td>${store}</td>
          <td>${rating}</td>
          <td>
            ${
              safeUrl
                ? `<a href="${esc(safeUrl)}"
                     target="_blank"
                     rel="noopener noreferrer">View Product</a>`
                : "—"
            }
          </td>
        </tr>
      `;
    }).join("");

    status.textContent =
      `${products.length} products found for "${query}".`;

  } catch (error) {
    console.error("Product search error:", error);

    tbody.innerHTML = `
      <tr>
        <td colspan="5">Unable to load products. Please try again.</td>
      </tr>
    `;

    status.textContent =
      "Check that your backend server is running.";
  }
}

// Search button
$("product-search-btn").addEventListener("click", searchProducts);

// Search when Enter is pressed
$("product-search").addEventListener("keydown", event => {
  if (event.key === "Enter") {
    searchProducts();
  }
});


/* =====================================================================
   INVESTMENTS (illustrative data, unchanged)
   ===================================================================== */
drawChart("chart-portfolio-donut", {
  type: "doughnut",
  data: { labels: ["SIP", "Gold", "Property", "LIC"], datasets: [{ data: [9, 5, 69, 17], backgroundColor: ["#4d8dff", "#ffb648", "#2ee6a8", "#a06cff"] }] },
  options: { plugins: { legend: { position: "bottom" } } }
});

/* =====================================================================
   AI ADVISOR (rule-based chat + live tips from the user's own budgets)
   ===================================================================== */
const ADVISOR_PROMPTS = {
  "How to start investing?": "Great first step! Generally people start with:\n1. An emergency fund (3-6 months expenses)\n2. A SIP in a diversified mutual fund\n3. Gradually adding gold/property once basics are covered.\n\n(This is general educational info, not personalized financial advice.)",
  "Tell me about SIP": "A SIP (Systematic Investment Plan) lets you invest a fixed amount regularly into a mutual fund, which averages out market ups and downs over time (rupee cost averaging).",
  "Is gold a good investment?": "Gold is often used as an inflation hedge and a stable store of value, though it typically grows slower than equity over the long run. Many portfolios keep a small allocation (5-15%) in gold for diversification.",
  "Compare all investment options": "Here's a quick comparison:\n• SIP/Mutual Funds — higher growth potential, higher volatility\n• Gold — stable, inflation hedge, lower growth\n• Property — high value, low liquidity\n• LIC/Insurance — guaranteed but lower returns, mainly for protection",
  "Which option is best for me?": "That depends on your goals, timeline, and risk comfort — there's no single 'best' option for everyone. As a general pattern: shorter-term goals favor safer options (LIC, gold), while longer-term goals can typically afford more SIP/equity exposure.",
  "Tax saving options under 80C": "Common 80C options include ELSS mutual funds, PPF, life insurance premiums, and 5-year tax-saving FDs, up to a combined limit of ₹1.5 lakh per year."
};
const advisorMessages = $("advisor-messages");
const advisorPrompts = $("advisor-prompts");
function addAdvisorMsg(text, who) {
  const div = document.createElement("div");
  div.className = "adv-msg " + who;
  div.textContent = text;
  advisorMessages.appendChild(div);
  advisorMessages.scrollTop = advisorMessages.scrollHeight;
}
function initAdvisor() {
  advisorMessages.innerHTML = "";
  addAdvisorMsg(`Hello! I'm your SpendWise AI Advisor 👋\n\nBased on your actual spending in ${monthName(viewMonth.y, viewMonth.m)}:\n${generateSmartTips().join("\n")}\n\nI can also guide you on SIPs, Gold, Property, and LIC/Insurance basics (general education only — not personalized financial advice). Ask me anything, or pick a quick prompt below!`, "bot");
  advisorPrompts.innerHTML = Object.keys(ADVISOR_PROMPTS).map(p => `<button data-prompt="${esc(p)}">${esc(p)}</button>`).join("");
  advisorPrompts.querySelectorAll("button").forEach(b => { b.onclick = () => handleAdvisorPrompt(b.dataset.prompt); });
}
function handleAdvisorPrompt(text) {
  addAdvisorMsg(text, "user");
  const reply = ADVISOR_PROMPTS[text] || "That's a great question — for personalized advice, I'd recommend speaking with a certified financial advisor. In general, diversifying across SIPs, gold, and safer instruments like LIC/FDs is a reasonable starting principle.";
  setTimeout(() => addAdvisorMsg(reply, "bot"), 300);
}
$("advisor-send").onclick = () => {
  const input = $("advisor-input");
  if (!input.value.trim()) return;
  handleAdvisorPrompt(input.value.trim());
  input.value = "";
};
initAdvisor();

/* =====================================================================
   BANK STATEMENT IMPORT
   ===================================================================== */
function resetImport(keepFileInput = false) {
  imp.matrix = null; imp.workbook = null; imp.fileName = ""; imp.headerIndex = 0; imp.mapping = {}; imp.rows = []; imp.ignored = 0; imp.importing = false;
  if (!keepFileInput && $("imp-file")) $("imp-file").value = "";
  if ($("imp-update-balance")) $("imp-update-balance").checked = true; // every new import starts with "update balance" ON
  if ($("imp-preview")) { $("imp-preview").classList.add("hidden"); $("imp-sheet-wrap").classList.add("hidden"); }
}

function showImportMessage(kind, text, actions = []) {
  const box = $("imp-message");
  box.className = "notice " + kind;
  box.textContent = text;
  actions.forEach(a => {
    const b = document.createElement("button");
    b.className = "small-btn secondary"; b.style.marginRight = "8px"; b.style.marginTop = "8px"; b.textContent = a.label;
    b.onclick = a.run;
    box.appendChild(document.createElement("br")); box.appendChild(b);
  });
}
function hideImportMessage() { $("imp-message").className = "notice hidden"; $("imp-message").textContent = ""; }

function populateImportAccounts() {
  const sel = $("imp-account");
  const keep = sel.value;
  sel.innerHTML = accounts.map(a => `<option value="${esc(a.id)}">${esc(a.name)}${a.last4 ? " (XXXX " + esc(a.last4) + ")" : ""} — ${inr(a.balance)}</option>`).join("");
  if (keep && accounts.some(a => a.id === keep)) sel.value = keep;
  $("imp-no-account").classList.toggle("hidden", accounts.length > 0);
  $("imp-file").disabled = accounts.length === 0;
}
$("imp-account").onchange = () => { if (imp.matrix) { hideImportMessage(); buildPreview(); } };

function sheetToMatrix(ws) {
  const raw = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: "" });
  return raw.map(r => r.map(c => (typeof c === "string" ? c.trim() : c))).filter(r => r.some(c => c !== "" && c != null));
}

$("imp-file").onchange = async (e) => {
  const file = e.target.files[0];
  hideImportMessage();
  resetImport(true);
  if (!file) return;
  const ext = file.name.split(".").pop().toLowerCase();
  if (!["csv", "xlsx", "xls"].includes(ext)) { showImportMessage("error", "Please choose a .csv, .xlsx or .xls file."); return; }
  if (file.size > 10 * 1024 * 1024) { showImportMessage("error", "That file is larger than 10 MB. Download a shorter date range from your bank and try again."); return; }
  try {
    if (ext === "csv") {
      imp.matrix = parseCSV(await file.text());
    } else {
      if (typeof XLSX === "undefined") {
        showImportMessage("error", "The Excel reader could not load (check your internet connection or ad-blocker). Save the statement as CSV from Excel and upload that file instead.");
        return;
      }
      imp.workbook = XLSX.read(await file.arrayBuffer(), { type: "array", cellDates: true });
      const names = imp.workbook.SheetNames;
      $("imp-sheet").innerHTML = names.map((n, i) => `<option value="${i}">${esc(n)}</option>`).join("");
      $("imp-sheet-wrap").classList.toggle("hidden", names.length < 2);
      imp.matrix = sheetToMatrix(imp.workbook.Sheets[names[0]]);
    }
  } catch (err) {
    showImportMessage("error", "Couldn't read that file: " + err.message);
    return;
  }
  imp.fileName = file.name;
  startFromMatrix();
};
$("imp-sheet").onchange = () => {
  imp.matrix = sheetToMatrix(imp.workbook.Sheets[imp.workbook.SheetNames[+$("imp-sheet").value]]);
  startFromMatrix();
};

function startFromMatrix() {
  if (!imp.matrix || !imp.matrix.length) {
    showImportMessage("error", "No rows were found in that file/sheet.");
    $("imp-preview").classList.add("hidden");
    return;
  }
  const found = findHeader(imp.matrix);
  if (found) {
    imp.headerIndex = found.headerIndex; imp.mapping = found.mapping;
    hideImportMessage();
  } else {
    imp.headerIndex = 0; imp.mapping = mapColumnsFromRow(imp.matrix[0]);
    showImportMessage("warn", "Couldn't detect the columns automatically. Set the header row and pick the Date, Description and Debit/Credit columns below.");
  }
  renderMappingControls();
  buildPreview();
}

function renderMappingControls() {
  $("imp-file-label").textContent = `${imp.fileName} · ${imp.matrix.length} rows read`;
  const header = imp.matrix[imp.headerIndex] || [];
  const opts = `<option value="">— none —</option>` + header.map((h, i) => `<option value="${i}">${esc(String(h === "" ? "(blank)" : h))} (col ${i + 1})</option>`).join("");
  FIELDS.forEach(f => { const sel = $("map-" + f); sel.innerHTML = opts; sel.value = imp.mapping[f] == null ? "" : String(imp.mapping[f]); });
  $("imp-header-row").value = imp.headerIndex + 1;
  $("imp-header-row").max = imp.matrix.length;
}
FIELDS.forEach(f => {
  $("map-" + f).onchange = () => { imp.mapping[f] = $("map-" + f).value === "" ? null : +$("map-" + f).value; buildPreview(); };
});
$("imp-header-row").onchange = () => {
  const n = Math.min(Math.max(parseInt($("imp-header-row").value, 10) || 1, 1), imp.matrix.length);
  imp.headerIndex = n - 1;
  imp.mapping = mapColumnsFromRow(imp.matrix[imp.headerIndex] || []);
  renderMappingControls();
  buildPreview();
};

function buildPreview() {
  if (!imp.matrix) return;
  $("imp-preview").classList.remove("hidden");
  const accountId = $("imp-account").value;
  const m = imp.mapping;
  const missing = [];
  if (m.date == null) missing.push("Date");
  if (m.desc == null) missing.push("Description");
  if (m.debit == null && m.credit == null) missing.push("Debit or Credit");
  $("imp-map-hint").textContent = missing.length ? `Still needed: ${missing.join(", ")}.` : "Check the preview below, then import.";
  if (missing.length || !accountId) {
    imp.rows = []; imp.ignored = 0;
    if (!accountId && !missing.length) showImportMessage("warn", "Choose the account this statement belongs to (step 1).");
    renderPreview();
    return;
  }
  const { rows, ignored } = extractTransactions(imp.matrix, imp.headerIndex, imp.mapping);
  assignHashes(rows, { uid: currentUid, accountId });
  // Manual entries already counted in this account's balance: flag statement rows that look like the same purchase.
  const manualCounts = new Map();
  allExpenses.filter(e => e.source !== "import" && (e.accountId === accountId || !e.accountId)).forEach(e => {
    const key = `${fmtDate(e.createdAt)}|${Number(e.amount).toFixed(2)}`;
    manualCounts.set(key, (manualCounts.get(key) || 0) + 1);
  });
  classifyRows(rows, { knownHashes: new Set([...knownHashes, ...localImported]), manualCounts });
  const before = new Map(imp.rows.filter(r => r.hash).map(r => [r.hash, r]));
  rows.forEach(r => {
    const old = before.get(r.hash);
    if (old && !r.locked) { r.selected = old.selected; if (old.category) { r.category = old.category; r.categoryMatched = old.categoryMatched; } }
  });
  imp.rows = rows; imp.ignored = ignored;
  renderPreview();
}

function categorySelect(r, i) {
  const list = r.type === "credit" ? INCOME_CATEGORIES : EXPENSE_CATEGORIES;
  const cur = r.category || list[list.length - 1];
  return `<select data-act="cat" ${r.locked ? "disabled" : ""} class="${r.categoryMatched ? "" : "needs-review"}" title="${r.categoryMatched ? "Suggested from the description" : "No match found — please check this category"}">` +
    list.map(c => `<option ${c === cur ? "selected" : ""}>${esc(c)}</option>`).join("") + `</select>`;
}

function renderPreview() {
  const tbody = $("imp-table").querySelector("tbody");
  tbody.innerHTML = imp.rows.map((r, i) => `
    <tr class="${r.locked ? "row-locked" : ""}" data-i="${i}">
      <td><input type="checkbox" data-act="sel" ${r.selected ? "checked" : ""} ${r.locked ? "disabled" : ""} aria-label="Import row ${r.rowNum}" /></td>
      <td>${r.rowNum}</td>
      <td>${r.date || "—"}</td>
      <td class="desc" title="${esc(r.desc)}">${esc(r.desc) || "—"}</td>
      <td class="${r.type ? "type-" + r.type : ""}">${r.type ? (r.type === "debit" ? "Debit" : "Credit") : "—"}</td>
      <td class="amt ${r.type === "credit" ? "credit" : ""}">${r.amount != null ? (r.type === "credit" ? "+" : "-") + inr(r.amount) : "—"}</td>
      <td>${r.errors.length ? "—" : categorySelect(r, i)}</td>
      <td><span class="status ${r.status}" title="${esc(r.errors.length ? r.errors.join("; ") : r.statusLabel)}">${esc(r.statusLabel)}</span></td>
    </tr>`).join("") || `<tr><td colspan="8" class="muted">No transactions to show yet.</td></tr>`;
  renderPreviewSummary();
}

function renderPreviewSummary() {
  const s = summarizeRows(imp.rows);
  const chip = (label, n, cls = "") => n || label === "Selected" ? `<span class="chip ${cls}">${label}<b>${n}</b></span>` : "";
  $("imp-summary").innerHTML =
    chip("Rows read", s.total) + chip("New", s.newCount, "good") + chip("Already imported", s.duplicate, "warn") +
    chip("Repeated in file", s.dupFile, "warn") + chip("Look like manual entries", s.manualMatch, "warn") +
    chip("Invalid", s.invalid, "bad") + chip("Ignored lines", imp.ignored) +
    `<span class="chip good">Selected<b>${s.selected}</b></span>` +
    (s.selected ? `<span class="chip">Debits<b>-${inr(s.selDebitTotal)}</b></span><span class="chip">Credits<b>+${inr(s.selCreditTotal)}</b></span><span class="chip">Net<b>${inr(s.net, { sign: true })}</b></span>` : "");

  const acc = accounts.find(a => a.id === $("imp-account").value);
  const upd = $("imp-update-balance").checked;
  $("imp-balance-note").textContent = !acc ? "" : upd
    ? `${acc.name}: ${inr(acc.balance)} → ${inr(round2((Number(acc.balance) || 0) + s.net))} after import. If this balance already includes these transactions, untick "Update account balance".`
    : `${acc.name}'s balance will not change.`;

  const btn = $("imp-confirm-btn");
  btn.disabled = imp.importing || s.selected === 0;
  btn.textContent = imp.importing ? "Importing…" : s.selected ? `Import ${s.selected} transaction${s.selected === 1 ? "" : "s"}` : "Nothing selected";
}

$("imp-update-balance").onchange = renderPreviewSummary;
$("imp-table").querySelector("tbody").addEventListener("change", (e) => {
  const tr = e.target.closest("tr[data-i]");
  if (!tr) return;
  const r = imp.rows[+tr.dataset.i];
  if (e.target.dataset.act === "sel") r.selected = e.target.checked;
  if (e.target.dataset.act === "cat") { r.category = e.target.value; r.categoryMatched = true; e.target.classList.remove("needs-review"); }
  renderPreviewSummary();
});
$("imp-select-new").onclick = () => { imp.rows.forEach(r => { if (r.status === "new") r.selected = true; }); renderPreview(); };
$("imp-select-none").onclick = () => { imp.rows.forEach(r => { if (!r.locked) r.selected = false; }); renderPreview(); };
$("imp-cancel-btn").onclick = () => { resetImport(); hideImportMessage(); };

$("imp-confirm-btn").onclick = async () => {
  if (imp.importing || !currentUid) return;
  const accountId = $("imp-account").value;
  const account = accounts.find(a => a.id === accountId);
  if (!account) { showImportMessage("error", "Choose an account first."); return; }

  const known = new Set([...knownHashes, ...localImported]);
  const picked = imp.rows.filter(r => r.selected && !r.locked && !r.errors.length);
  const fresh = picked.filter(r => !known.has(r.hash)); // last-moment guard: never write a row that is already saved
  if (!fresh.length) { showImportMessage("warn", "Nothing new to import — everything selected is already saved."); buildPreview(); return; }

  imp.importing = true;
  renderPreviewSummary();
  const updateBalance = $("imp-update-balance").checked;
  const batchId = "b" + Date.now().toString(36);
  let saved = 0, debitTotal = 0, creditTotal = 0, failure = null;
  const savedRows = [];

  try {
    // Up to 400 rows per batch. Each batch saves its rows and its balance change together (all or nothing).
    for (let i = 0; i < fresh.length; i += 400) {
      const chunk = fresh.slice(i, i + 400);
      const batch = writeBatch(db);
      let delta = 0;
      for (const r of chunk) {
        batch.set(doc(db, "expenses", r.hash), {
          uid: currentUid, description: r.desc, amount: r.amount, type: r.type,
          category: r.category || (r.type === "credit" ? "Other Income" : "Others"),
          location: "Unspecified", accountId, source: "import", importHash: r.hash, importBatchId: batchId,
          statementBalance: r.balance, txDate: r.date,
          createdAt: Timestamp.fromDate(isoToLocalNoon(r.date)), addedAt: serverTimestamp()
        });
        delta += r.type === "credit" ? r.amount : -r.amount;
      }
      if (updateBalance && delta !== 0) batch.update(doc(db, "accounts", accountId), { balance: increment(round2(delta)) });
      await batch.commit();
      chunk.forEach(r => {
        localImported.add(r.hash); saved++; savedRows.push(r);
        if (r.type === "debit") debitTotal += r.amount; else creditTotal += r.amount;
      });
    }
  } catch (err) { failure = err; console.error("[SpendWise] import failed:", err); }

  imp.importing = false;
  const skippedKnown = picked.length - fresh.length;
  const net = round2(creditTotal - debitTotal);
  const summary = `${saved} transaction${saved === 1 ? "" : "s"} imported into ${account.name}: ${inr(debitTotal)} out, ${inr(creditTotal)} in` +
    (updateBalance && saved ? `. Balance changed by ${inr(net, { sign: true })}.` : ". Balance not changed.") +
    (skippedKnown ? ` ${skippedKnown} already-saved row${skippedKnown === 1 ? " was" : "s were"} skipped.` : "");

  if (savedRows.length) {
    const latest = savedRows.map(r => r.date).sort().pop();
    const [ly, lm] = latest.split("-").map(Number);
    viewMonth = { y: ly, m: lm - 1 };
    renderAll();
  }
  if (failure) {
    buildPreview(); // refresh statuses first: rows that did get saved now show as "Already imported"
    showImportMessage("error", `${summary}\nThe import stopped early: ${failure.message}\nNothing is counted twice — fix the problem and import the same file again; rows already saved will be skipped.`);
  } else {
    resetImport();
    showImportMessage("ok", summary, [
      { label: "View Dashboard", run: () => showPage("dashboard") },
      { label: "View Monthly Report", run: () => showPage("reports") },
      { label: "View Budgets", run: () => showPage("budgets") }
    ]);
  }
};