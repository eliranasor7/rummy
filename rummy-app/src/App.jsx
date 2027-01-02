import { useState, useEffect, useRef, useCallback } from "react";
import { initializeApp } from "firebase/app";
import { getDatabase, ref, onValue, runTransaction, set } from "firebase/database";

// ═══ מנוע המשחק ═══
// נשמרים רק הנתונים שהוזנו (שחקנים + סיבובים). ניקוד, כסף וקופה מחושבים מהם
// מחדש בכל פעם, ולכן מחיקת סיבוב מוחקת גם את כל התוספות שלו.
export const SUITS = ["♠", "♥", "♣", "♦"];
export const VALUES = ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];
const isRed = (s) => s === "♥" || s === "♦";
const LOW = 51, HIGH = 151;
export const PAY = { circle: 50, joker: 100, first: 50, bingo: 150, color: 100, other: 50, noDrop: 100 };

// חוקי העיגול. s = הניקוד אחרי הסיבוב, כולל המנצח עם הניקוד המצטבר שלו.
//  1. שניים ומעלה מתחת ל-51: כל מי שעל 51+ מעגל לגבוה שמתחת ל-51.
//  2. אחרת: מי שעל 151+ מעגל לגבוה שמתחת ל-151.
//  3. נשאר רק אחד מתחת ל-151: הוא ניצח במשחק.
//  4. בשלב ה-51 (שניים ומעלה היו מתחת ל-51 כשהסיבוב התחיל), מי שלא הוריד יד חייב לעגל
//     לגבוה מבין מי שלא מעגל, גם אם אחרי הסיבוב נשאר רק אחד מתחת ל-51.
//     אם אף מפסיד לא הוריד יד, אין למי לעגל והניקוד נשאר.
export function applyCircles(s, notDown = []) {
  const idx = s.map((_, i) => i);
  const low = idx.filter((i) => s[i] < LOW);
  const limit = low.length >= 2 ? LOW : HIGH;
  if (limit === HIGH && notDown.length) {
    const stay = idx.filter((i) => s[i] < HIGH && !notDown.includes(i));
    const target = Math.max(...stay.map((i) => s[i]));
    const circled = idx.filter((i) => !stay.includes(i) && s[i] > target);
    if (stay.length >= 2 && circled.length) return { scores: s.map((v, i) => (circled.includes(i) ? target : v)), circled, limit, target, over: null, forced: true };
  }
  const safe = idx.filter((i) => s[i] < limit);
  if (limit === HIGH && safe.length === 1) return { scores: [...s], circled: [], limit, target: null, over: safe[0] };
  const target = Math.max(...safe.map((i) => s[i]));
  const circled = idx.filter((i) => s[i] >= limit);
  return { scores: s.map((v) => (v >= limit ? target : v)), circled, limit, target, over: null };
}

export const bingoKey = (i, j) => Math.min(i, j) + "-" + Math.max(i, j);
// נפל קלף: בינגו = אותה צורה, same = צבע דומה, diff = צבע הפוך. כל סכום יכול להיות שונה בין זוגות.
export const cardKind = (mine, suit) => (mine === suit ? "bingo" : isRed(mine) === isRed(suit) ? "same" : "diff");
export function cardAmount(game, recv, other, suit) {
  const mine = game.players[recv].card;
  if (!mine) return 0;
  const k = cardKind(mine.suit, suit);
  return game[k]?.[bingoKey(recv, other)] ?? { bingo: PAY.bingo, same: PAY.color, diff: PAY.other }[k];
}

// עיגול משולם למי שמנצח במשחק, לפי הסכום שסוכם בין שני השחקנים.
// סכום אחיד לכולם = קופה רגילה. סכומים שונים = הסכום ידוע רק כשיש מנצח.
export const circleAmount = (game, i, j) => game.circle?.[bingoKey(i, j)] ?? PAY.circle;
export function uniformCircle(game) {
  const v = new Set();
  game.players.forEach((_, i) => { for (let j = 0; j < i; j++) v.add(circleAmount(game, i, j)); });
  return v.size === 1 ? [...v][0] : null;
}

export function dealOrder(players) {
  const v = (p) => (p.card ? VALUES.indexOf(p.card.val) : 99);
  return players.map((_, i) => i).sort((a, b) => v(players[a]) - v(players[b]) || a - b);
}

const CATS = ["joker", "card", "streak", "first", "circles", "game"];
export function replay(game) {
  const n = game.players.length, all = game.players.map((_, i) => i);
  const order = dealOrder(game.players);
  let scores = Array(n).fill(0), dbl = false, streak = { w: -1, c: 0 }, won = false, over = null;
  const money = all.map(() => Object.fromEntries(CATS.map((c) => [c, 0])));
  const circles = Array(n).fill(0);
  const log = [];
  game.rounds.forEach((r, k) => {
    const dealer = order[k % n], before = [...scores];
    if (r.parish) { dbl = true; log.push({ no: k + 1, parish: true, dealer, before, after: before, items: [] }); return; }
    const mult = dbl ? 2 : 1, W = r.winner, items = [];
    dbl = false;
    const add = (i, cat, val, label) => { money[i][cat] += val; items.push({ i, cat, val, label }); };
    const collect = (to, cat, label, amount) => {
      let sum = 0;
      all.forEach((i) => { if (i === to) return; const a = amount(i); if (a) { add(i, cat, -a, label); sum += a; } });
      if (sum) add(to, cat, sum, label);
    };
    const added = all.map((i) => (i === W ? 0 : (r.noDrop?.[i] ? PAY.noDrop : Number(r.pts?.[i]) || 0) * mult));
    const raw = scores.map((s, i) => (i === W ? s : Math.max(2, s + added[i])));
    if (!won) { won = true; collect(W, "first", "ניצחון ראשון", () => PAY.first); }
    streak = streak.w === W ? { w: W, c: streak.c + 1 } : { w: W, c: 1 };
    if (streak.c >= 3) collect(W, "streak", streak.c + " ניצחונות ברצף", () => (streak.c === 3 ? 50 : 100));
    if (r.joker) collect(W, "joker", "ג׳וקר חופשי", () => PAY.joker);
    if (r.fell && game.players[r.fell.to]?.card)
      collect(r.fell.to, "card", { bingo: "בינגו ", same: "קלף בצבע דומה ", diff: "קלף בצבע הפוך " }[cardKind(game.players[r.fell.to].card.suit, r.fell.suit)] + r.fell.suit, (i) => (game.players[i].card ? cardAmount(game, r.fell.to, i, r.fell.suit) : 0));
    const stage51 = before.filter((v) => v < LOW).length >= 2;
    const c = applyCircles(raw, stage51 ? all.filter((i) => i !== W && (r.noDrop?.[i] || Number(r.pts?.[i]) === PAY.noDrop)) : []);
    c.circled.forEach((i) => { circles[i]++; items.push({ i, cat: "circles", val: 0, label: "עיגול ל־" + c.target }); });
    scores = c.scores;
    if (c.over !== null) over = c.over;
    log.push({ no: k + 1, dealer, winner: W, mult, before, added, raw, after: scores, circled: c.circled, limit: c.limit, target: c.target, forced: !!c.forced, noDrop: r.noDrop || {}, items });
  });
  const uni = uniformCircle(game), done = !!game.finish && over !== null;
  const potFor = (w) => all.reduce((x, i) => (i === w ? x : x + circles[i] * circleAmount(game, i, w)), 0);
  const each = (i) => (done ? (i === over ? 0 : circleAmount(game, i, over)) : uni ?? 0);
  all.forEach((i) => { money[i].circles = circles[i] ? -circles[i] * each(i) : 0; });
  log.forEach((l) => l.items.forEach((x) => { if (x.cat === "circles") x.val = each(x.i) ? -each(x.i) : 0; }));
  const pot = done ? potFor(over) : uni === null ? null : circles.reduce((x, y) => x + y, 0) * uni;
  // סיום: המנצח לוקח עלויות משחק + העיגולים של האחרים. העיגולים שלו מתבטלים.
  if (done) {
    let sum = 0;
    all.forEach((i) => { if (i !== over) { const b = Number(game.finish.bets?.[i]) || 0; money[i].game -= b; sum += b; } });
    money[over].game += sum + potFor(over);
  }
  const totals = money.map((m) => CATS.reduce((s, c) => s + m[c], 0));
  const limit = scores.filter((s) => s < LOW).length >= 2 ? LOW : HIGH;
  return { scores, money, totals, circles, pot, potFor, dbl, over, log, order, dealer: order[game.rounds.length % n], no: game.rounds.length + 1, limit };
}

// אחרי עריכת סיבוב ישן: אם המשחק נגמר מוקדם יותר, הסיבובים שאחרי הסיום יורדים
export function trimRounds(game) {
  for (let k = 1; k < game.rounds.length; k++) {
    const g = { ...game, rounds: game.rounds.slice(0, k), finish: null };
    if (replay(g).over !== null) return g.rounds;
  }
  return game.rounds;
}

export function settle(totals) {
  const owe = totals.map((v, i) => ({ i, v })).filter((x) => x.v < 0).map((x) => ({ i: x.i, v: -x.v })).sort((a, b) => b.v - a.v);
  const get = totals.map((v, i) => ({ i, v })).filter((x) => x.v > 0).sort((a, b) => b.v - a.v);
  const out = [];
  while (owe.length && get.length) {
    const a = Math.min(owe[0].v, get[0].v);
    out.push({ from: owe[0].i, to: get[0].i, v: a });
    if (!(owe[0].v -= a)) owe.shift();
    if (!(get[0].v -= a)) get.shift();
  }
  return out;
}

// ═══ סנכרון ═══
const firebaseApp = initializeApp({
  apiKey: "AIzaSyDUnkaYOCDZWICH2HYDqqfI3L7WcyQg-v8",
  authDomain: "rummy-2cc58.firebaseapp.com",
  databaseURL: "https://rummy-2cc58-default-rtdb.firebaseio.com",
  projectId: "rummy-2cc58",
  storageBucket: "rummy-2cc58.firebasestorage.app",
  messagingSenderId: "502623408622",
  appId: "1:502623408622:web:0d540c326188c0ec7cfeff",
});
const db = getDatabase(firebaseApp);
const LIVE = "v2/doc", TERMS = "v2/terms", HIST = "history"; // history = אותה היסטוריה של הגרסה הישנה
const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
const asList = (v) => (v ? Object.values(v).filter((g) => g && g.players) : []);

const histKey = (g) => String(g.gameId || g.dateTs || g.date + g.winner + g.rounds + JSON.stringify(g.players));
const applyOp = (l, op) => { if (op.clear) return l.filter((g) => !op.clear.includes(histKey(g))); const k = op.add ? histKey(op.add) : op.del; const rest = l.filter((g) => histKey(g) !== k); return op.add ? [...rest, op.add] : rest; };

// סכומים בין שחקנים נשמרים לפי שמות, ולכן חוזרים לבד במשחק הבא ובכל המכשירים.
// c = עיגול, d = צבע הפוך, m = צבע דומה, b = בינגו, s = סכום המשחק. base = הסכום הרגיל, pairs = זוגות שסיכמו אחרת.
const NO_TERMS = { ts: 0, names: ["עומרי", "ליאל", "אלירן", "אביעד", "עידן"], base: { c: "", d: "", m: "", b: "", s: "" }, pairs: {} };
const pairName = (a, b) => [a.trim(), b.trim()].sort().join("|");
const num = (v) => (v === "" || v === undefined || v === null ? undefined : Number(v));
const pairVal = (t, a, b, f) => num(t.pairs[pairName(a, b)]?.[f]) ?? num(t.base[f]);
function resolveTerms(t, names) {
  const out = { stake: {}, bingo: {}, circle: {}, same: {}, diff: {} };
  const field = { stake: "s", bingo: "b", circle: "c", same: "m", diff: "d" };
  names.forEach((a, i) => names.slice(i + 1).forEach((b, k) => Object.keys(out).forEach((o) => {
    const v = pairVal(t, a, b, field[o]);
    if (v !== undefined) out[o][bingoKey(i, i + 1 + k)] = v;
  })));
  return out;
}

function useStore(say) {
  // rev עולה בכל שינוי. שינוי שמבוסס על גרסה ישנה נדחה במקום לדרוס מכשיר אחר.
  const [doc, setDocState] = useState(() => lsGet("rummy2", { rev: 0, game: null }));
  const [history, setHistory] = useState(() => asList(lsGet("rummy-hist", [])));
  const [terms, setTerms] = useState(() => lsGet("rummy2-terms", NO_TERMS));
  const termsRef = useRef(terms);
  const seen = useRef(null);
  const [online, setOnline] = useState(false);
  const [ready, setReady] = useState(false);
  const cur = useRef(doc), dirty = useRef(lsGet("rummy2-dirty", null));
  const put = useCallback((d) => { cur.current = d; lsSet("rummy2", d); setDocState(d); }, []);
  const mark = (v) => { dirty.current = v; lsSet("rummy2-dirty", v); };

  const flying = useRef(false);
  const push = useCallback(async () => {
    if (flying.current) return;
    flying.current = true;
    try {
      while (dirty.current !== null) {
        const base = dirty.current, mine = cur.current, json = JSON.stringify(mine.game);
        const res = await runTransaction(ref(db, LIVE), (s) => {
          if (s && s.rev > base) {
            if (s.rev === mine.rev && s.json === json) return s; // כבר נשמר
            if (base === 0 && s.json === "null") return { rev: Math.max(s.rev + 1, mine.rev), json }; // משחק שנפתח בלי חיבור
            return undefined;
          }
          return { rev: mine.rev, json };
        }, { applyLocally: false });
        const s = res.snapshot.val();
        if (!res.committed) {
          mark(null);
          if (s) put({ rev: s.rev, game: JSON.parse(s.json) });
          say("המשחק עודכן ממכשיר אחר, אז השינוי שלך לא נשמר. בדוק והזן שוב.");
        } else if (cur.current === mine) {
          mark(null);
          if (s.rev !== mine.rev) put({ ...mine, rev: s.rev });
        } else {
          mark(s.rev);
          if (cur.current.rev <= s.rev) put({ ...cur.current, rev: s.rev + 1 });
        }
      }
      // עדכון שהגיע ממכשיר אחר בדיוק בזמן השמירה
      if (seen.current && seen.current.rev > cur.current.rev) put({ rev: seen.current.rev, game: JSON.parse(seen.current.json) });
    } catch { say("השמירה לשרת נכשלה. הנתונים שמורים במכשיר וננסה שוב."); }
    finally { flying.current = false; }
  }, [put, say]);

  // שינויים בהיסטוריה נשמרים בתור עד שהשרת מאשר, גם אם האתר נסגר באמצע
  const queue = useRef(lsGet("rummy2-queue", []));
  const server = useRef(history);
  const showHist = useCallback(() => { const l = queue.current.reduce(applyOp, server.current); setHistory(l); lsSet("rummy-hist", l); }, []);
  const flushing = useRef(false);
  const flush = useCallback(async () => {
    if (flushing.current) return;
    flushing.current = true;
    try {
      while (queue.current.length) {
        const op = queue.current[0];
        const res = await runTransaction(ref(db, HIST), (v) => applyOp(asList(v), op));
        server.current = asList(res.snapshot.val());
        queue.current = queue.current.slice(1); lsSet("rummy2-queue", queue.current); showHist();
      }
    } catch { say("עדכון ההיסטוריה ממתין לשרת וננסה שוב."); }
    finally { flushing.current = false; }
  }, [say, showHist]);

  useEffect(() => {
    const t = setTimeout(() => setReady(true), 2500);
    const offs = [
      onValue(ref(db, LIVE), (snap) => {
        setReady(true);
        const s = snap.val();
        seen.current = s;
        if (dirty.current !== null) return;
        if (s) put({ rev: s.rev, game: JSON.parse(s.json) });
      }),
      onValue(ref(db, HIST), (snap) => { server.current = asList(snap.val()); showHist(); }),
      onValue(ref(db, TERMS), (snap) => {
        const v = snap.val() ? JSON.parse(snap.val()) : null, mine = termsRef.current;
        if (v && v.ts >= mine.ts) { termsRef.current = v; lsSet("rummy2-terms", v); setTerms(v); }
        else if (mine.ts) set(ref(db, TERMS), JSON.stringify(mine)).catch(() => {});
      }),
      onValue(ref(db, ".info/connected"), (snap) => { const on = !!snap.val(); setOnline(on); if (on) { push(); flush(); } }),
    ];
    return () => { clearTimeout(t); offs.forEach((f) => f()); };
  }, [push, flush, put, showHist]);

  const save = (game) => {
    if (dirty.current === null) mark(cur.current.rev);
    put({ rev: cur.current.rev + 1, game });
    push();
  };
  const editHistory = (op) => { queue.current = [...queue.current, op]; lsSet("rummy2-queue", queue.current); showHist(); flush(); };
  const saveTerms = (t) => {
    const v = { ...t, ts: Date.now() };
    termsRef.current = v; lsSet("rummy2-terms", v); setTerms(v);
    set(ref(db, TERMS), JSON.stringify(v)).catch(() => {});
  };
  return { terms, saveTerms, game: doc.game, history, online, ready, save, editHistory };
}

// ═══ רכיבים קטנים ═══
const Money = ({ v, big }) => <span dir="ltr" className={"money " + (v > 0 ? "up" : v < 0 ? "down" : "zero") + (big ? " big" : "")}>{v > 0 ? "+" : v < 0 ? "−" : ""}{Math.abs(v)}₪</span>;
const Card = ({ c }) => <span dir="ltr" className={"pc" + (c && isRed(c.suit) ? " red" : "")}>{c ? c.val + c.suit : "–"}</span>;
const Icon = ({ d }) => <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>;
const I = {
  back: "M9 5l7 7-7 7", close: "M6 6l12 12M18 6L6 18", stats: "M5 20v-7M12 20V5M19 20v-10", undo: "M9 14l-5-5 5-5M4 9h10a6 6 0 010 12h-3",
  share: "M12 15V4M8 8l4-4 4 4M5 13v6h14v-6", more: "M12 5v.01M12 12v.01M12 19v.01", coins: "M12 3v18M16 7H10a2.5 2.5 0 000 5h4a2.5 2.5 0 010 5H7", plus: "M12 5v14M5 12h14", trash: "M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13",
};
const IconBtn = ({ d, label, ...p }) => <button className="icon" aria-label={label} title={label} {...p}><Icon d={d} /></button>;

function Sheet({ title, onClose, children }) {
  useEffect(() => {
    const k = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <div className="veil" onClick={onClose}>
      <section className="sheet" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <header><h2>{title}</h2><IconBtn d={I.close} label="סגירה" onClick={onClose} /></header>
        {children}
      </section>
    </div>
  );
}
function Confirm({ title, text, yes, onYes, onClose }) {
  return <Sheet title={title} onClose={onClose}><p className="note">{text}</p>
    <div className="row2"><button className="btn ghost" onClick={onClose}>ביטול</button><button className="btn danger" onClick={onYes}>{yes}</button></div></Sheet>;
}
function Pad({ value, onChange, onNext, extra, next = "הבא" }) {
  const key = (k) => onChange(k === "del" ? value.slice(0, -1) : (value + k).replace(/^0+(?=\d)/, "").slice(0, 4));
  return (
    <div className="pad" dir="ltr">
      {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((k) => <button key={k} onClick={() => key(k)}>{k}</button>)}
      <button onClick={() => key("del")} aria-label="מחיקת ספרה">⌫</button><button onClick={() => key("0")}>0</button>
      <button className="go" onClick={onNext}>{next}</button>
      {extra}
    </div>
  );
}

// ═══ סכומים ═══
const AmountInput = ({ value, onChange, placeholder, label }) => <input inputMode="numeric" aria-label={label} placeholder={placeholder} value={value ?? ""} onChange={(e) => onChange(e.target.value.replace(/\D/g, "").slice(0, 5))} />;
const TERMS_COLS = [
  { f: "c", t: "עיגול", d: String(PAY.circle) }, { f: "d", t: "צבע הפוך", d: String(PAY.other) }, { f: "m", t: "צבע דומה", d: String(PAY.color) },
  { f: "b", t: "בינגו", d: String(PAY.bingo) }, { f: "s", t: "משחק", d: "–" }];
function TermsEditor({ terms, names, onChange }) {
  const [who, setWho] = useState(0);
  const me = names[who] === undefined ? 0 : who;
  const setPair = (a, b, f, v) => { const k = pairName(a, b), n = { ...terms.pairs[k], [f]: v }; const pairs = { ...terms.pairs, [k]: n }; if (!TERMS_COLS.some((c) => n[c.f])) delete pairs[k]; onChange({ ...terms, pairs }); };
  const special = (i) => names.some((b, j) => j !== i && terms.pairs[pairName(names[i], b)]);
  return (
    <div className="terms">
      <h3>הסכום הרגיל, לכולם</h3>
      <div className="trow head">{TERMS_COLS.map((c) => <span key={c.f}>{c.t}</span>)}</div>
      <div className="trow">{TERMS_COLS.map((c) => <AmountInput key={c.f} label={c.t + " רגיל"} placeholder={c.d} value={terms.base[c.f]} onChange={(v) => onChange({ ...terms, base: { ...terms.base, [c.f]: v } })} />)}</div>
      <p className="lbl">סכומים שונים לפי שחקן</p>
      <div className="chips">{names.map((n, i) => <button type="button" key={i} className="chip" aria-pressed={me === i} onClick={() => setWho(i)}>{n}{special(i) && <i className="dot" title="יש סכום מיוחד" />}</button>)}</div>
      {names.map((n, j) => j !== me && <div className="tpair" key={j}><h3>{names[me]} מול {n}</h3>
        <div className="trow head">{TERMS_COLS.map((c) => <span key={c.f}>{c.t}</span>)}</div>
        <div className="trow">{TERMS_COLS.map((c) => <AmountInput key={c.f} label={c.t + " " + names[me] + " מול " + n} placeholder={String(num(terms.base[c.f]) ?? c.d)} value={terms.pairs[pairName(names[me], n)]?.[c.f]} onChange={(v) => setPair(names[me], n, c.f, v)} />)}</div></div>)}
      <p className="note">מספר אפור = הסכום הרגיל. צבע הפוך, צבע דומה ובינגו הם הסכומים כשנופל קלף. מה שקובעים לשחקן אחד מתעדכן גם אצל השני. עיגול וסכום המשחק משולמים למי שמנצח במשחק.</p>
    </div>
  );
}

// ═══ פתיחת משחק ═══
function Setup({ history, terms: saved, online, onStart, onHistory }) {
  const from = (t) => t.names.map((name) => ({ name, card: null }));
  const [players, setPlayers] = useState(() => from(saved));
  const [terms, setTermsLocal] = useState(saved);
  const touched = useRef(false);
  const [pick, setPick] = useState(null);
  const [err, setErr] = useState("");
  useEffect(() => { if (!touched.current) { setPlayers(from(saved)); setTermsLocal(saved); } }, [saved]);
  const edit = (f) => { touched.current = true; setErr(""); setPlayers(f); };
  const change = (i, p) => edit((a) => a.map((x, j) => (j === i ? { ...x, ...p } : x)));
  const used = players.map((p) => p.name.trim());
  const valid = used.every(Boolean) && new Set(used).size === used.length;
  const known = [...new Set(history.slice().reverse().flatMap((g) => g.players.map((p) => p.name)))].filter((x) => x && !used.includes(x)).slice(0, 10);
  const [step, setStep] = useState(0);
  const next = (now) => {
    if (used.some((x) => !x)) return setErr("חסר שם של שחקן.");
    if (!valid) return setErr("יש שני שחקנים עם אותו שם.");
    setErr(""); if (now) return start(); setStep(1); window.scrollTo(0, 0);
  };
  const start = () => {
    onStart({ id: Date.now(), players: players.map((p) => ({ name: p.name.trim(), card: p.card })), ...resolveTerms(terms, used), rounds: [], finish: null }, { ...terms, names: used });
  };
  if (step === 1) return (
    <main className="page">
      <header className="top"><IconBtn d={I.back} label="חזרה לשחקנים" onClick={() => setStep(0)} /><h1>על כמה משחקים?</h1><span className="sp" /></header>
      <section className="panel">
        {saved.ts > 0 && <p className="note">הסכומים מהמשחק הקודם כבר כאן. אם לא השתנה כלום, פשוט מתחילים.</p>}
        <TermsEditor terms={terms} names={used} onChange={(t) => { touched.current = true; setTermsLocal(t); }} />
      </section>
      <div className="dock"><button className="btn gold wide" onClick={start}>התחל משחק</button></div>
    </main>
  );
  return (
    <main className="page">
      <header className="top"><h1>רמי</h1><button className="btn small felt" onClick={onHistory}>היסטוריה</button></header>
      <section className="panel">
        {!online && <p className="err">אין חיבור. ייתכן שכבר יש משחק פעיל במכשיר אחר.</p>}
        <h2>מי משחק הערב?</h2>
        <p className="note">בחר את הקלף שכל שחקן הרים. המקום בשולחן והחלוקה הם לפי הקלף, מהנמוך לגבוה, ואס הוא הנמוך ביותר. מי שלא סימנת לו קלף לא משחק קלף, ויושב אחרון.</p>
        {players.map((p, i) => (
          <div className="pl" key={i}>
            <input value={p.name} aria-label={"שם שחקן " + (i + 1)} placeholder={"שחקן " + (i + 1)} maxLength={14} onChange={(e) => change(i, { name: e.target.value })} />
            <button className={"cardbtn" + (p.card ? " has" : "")} onClick={() => setPick(i)} aria-label={"קלף של " + (p.name || "שחקן " + (i + 1))}>{p.card ? <Card c={p.card} /> : "קלף"}</button>
            {players.length > 3 && <IconBtn d={I.close} label={"הסרת " + (p.name || "שחקן")} onClick={() => edit((a) => a.filter((_, j) => j !== i))} />}
          </div>
        ))}
        {players.length < 6 && <div className="chips">
          <button className="chip" onClick={() => edit((a) => [...a, { name: "", card: null }])}>+ שחקן</button>
          {known.map((k) => <button key={k} className="chip" onClick={() => edit((a) => { const e = a.findIndex((x) => !x.name.trim()); return e >= 0 ? a.map((x, j) => (j === e ? { ...x, name: k } : x)) : [...a, { name: k, card: null }]; })}>{k}</button>)}
        </div>}
        {err && <p className="err" role="alert">{err}</p>}
      </section>
      {saved.ts > 0 && valid && <section className="panel"><h2>אותם סכומים כמו במשחק הקודם</h2>
        <p className="note">{(() => { const sp = used.flatMap((a, i) => used.slice(i + 1).filter((b) => terms.pairs[pairName(a, b)])).length; return (num(terms.base.s) !== undefined ? "משחק רגיל על " + terms.base.s + "₪" : "לא נקבע סכום משחק רגיל") + (sp === 1 ? ", ועוד זוג אחד עם סכומים אחרים." : sp ? ", ועוד " + sp + " זוגות עם סכומים אחרים." : "."); })()} בחר קלפים והתחל.</p></section>}
      <div className="dock">{saved.ts > 0 ? <><button className="btn felt" onClick={() => next(false)}>סכומים</button><button className="btn gold wide" onClick={() => next(true)}>התחל עם אותם סכומים</button></>
        : <button className="btn gold wide" onClick={() => next(false)}>המשך לסכומים</button>}</div>
      {pick !== null && <CardPick p={players[pick]} taken={players.filter((x, j) => j !== pick && x.card).map((x) => x.card.val)} onClose={() => setPick(null)} onPick={(card) => { change(pick, { card }); setPick(null); }} />}
    </main>
  );
}
function TermsSheet({ game, terms, onSave, onClose }) {
  const [t, setT] = useState(terms);
  return <Sheet title="סכומים בין השחקנים" onClose={onClose}><TermsEditor terms={t} names={game.players.map((p) => p.name)} onChange={setT} />
    <p className="note">שינוי סכום מחשב מחדש גם עיגולים ובינגו שכבר היו במשחק הזה.</p><button className="btn wide" onClick={() => onSave(t)}>שמור סכומים</button></Sheet>;
}
function CardPick({ p, taken, onPick, onClose }) {
  const [val, setVal] = useState(p.card?.val || null);
  return (
    <Sheet title={"הקלף של " + (p.name || "השחקן")} onClose={onClose}>
      <div className="vals" dir="ltr">{VALUES.map((v) => <button key={v} disabled={taken.includes(v)} aria-pressed={val === v} onClick={() => setVal(v)}>{v}</button>)}</div>
      <p className="note">{val ? "עכשיו בחר צורה" : "בחר מספר"}</p>
      <div className="suits">{SUITS.map((s) => <button key={s} disabled={!val} className={isRed(s) ? "red" : ""} onClick={() => onPick({ val, suit: s })}>{s}</button>)}</div>
      {p.card && <button className="link" onClick={() => onPick(null)}>הסרת הקלף</button>}
    </Sheet>
  );
}

// ═══ לוח המשחק ═══
const why = (names, l) => l.circled?.length
  ? names(l.circled) + (l.circled.length > 1 ? " עיגלו ל־" : " עיגל ל־") + l.target + (l.forced ? ", הניקוד הגבוה מבין מי שלא עיגל (עיגול חובה בשלב ה־51)" : ", הניקוד הגבוה מתחת ל־" + l.limit)
  : "";
// ═══ השולחן ═══
// מקומות הישיבה לפי מספר השחקנים: [מלמעלה %, מימין %], בכיוון השעון לפי סדר החלוקה
const SEATS = {
  3: [[15, 50], [78, 22], [78, 78]],
  4: [[15, 50], [50, 16.5], [85, 50], [50, 83.5]],
  5: [[15, 50], [37, 16.5], [82, 27], [82, 73], [37, 83.5]],
  6: [[15, 50], [34, 16.5], [67, 16.5], [85, 50], [67, 83.5], [34, 83.5]],
};
const at = ([t, r]) => ({ top: t + "%", right: r + "%" });
const Chips = () => <svg className="chips-pic" viewBox="0 0 96 46" aria-hidden="true">{[[20, "#c9232d", 2], [48, "#2455b8", 3], [76, "#e8a61e", 2]].map(([x, c, n]) => Array.from({ length: n }, (_, k) => (
  <g key={x + "-" + k} transform={"translate(" + x + " " + (36 - k * 8) + ")"}><ellipse rx="17" ry="8" cy="4" fill="#16271f" /><ellipse rx="17" ry="8" fill={c} /><ellipse rx="10" ry="4.4" fill="none" stroke="#fff8ec" strokeWidth="2" /></g>)))}</svg>;
const shown = { id: null, rounds: -1, dealer: null }; // מה כבר הוצג במכשיר הזה, כדי להנפיש רק סיבוב חדש
function Table({ game, st, onPlayer }) {
  const key = game.id + "/" + game.rounds.length;
  const last = st.log[st.log.length - 1];
  const [fx, setFx] = useState(null);
  const [dealer, setDealer] = useState(() => (shown.id === game.id && shown.dealer !== null ? shown.dealer : st.dealer));
  useEffect(() => {
    if (shown.id === game.id && game.rounds.length > shown.rounds) setFx(key);
    Object.assign(shown, { id: game.id, rounds: game.rounds.length, dealer: st.dealer });
    const t = setTimeout(() => setDealer(st.dealer), 350);
    return () => clearTimeout(t);
  }, [key, st.dealer]);
  const pos = SEATS[st.order.length], seatOf = (i) => pos[st.order.indexOf(i)];
  const circled = last?.circled || [], live = fx === key;
  return (
    <section className={"tbl" + (st.order.length > 4 ? " full" : "")} aria-label="השולחן">
      <div className="felt-top" />
      <div className="pot"><Chips />{st.pot === null ? <><small>עיגולים</small><b>{st.circles.reduce((a, b) => a + b, 0)}</b></> : <><small>קופה</small><b dir="ltr">{st.pot}₪</b></>}<small>עיגול מ־{st.limit}</small></div>
      {live && circled.map((i) => <i className="fly" key={key + i} style={{ "--y": seatOf(i)[0] + "%", "--x": seatOf(i)[1] + "%" }} />)}
      {st.order.map((i, k) => { const s = st.scores[i], f = s / st.limit; return (
        <button className={"pr" + (live && circled.includes(i) ? " hit" : "")} key={i} onClick={() => onPlayer(i)}
          style={{ ...at(pos[k]), "--p": Math.min(100, f * 100) + "%", "--r": f >= 0.8 ? "#f0303c" : f >= 0.5 ? "#ffb52e" : "#5fd08f" }}>
          <span className="in"><b>{game.players[i].name}</b><strong>{s}</strong><Money v={st.totals[i]} /></span>
          {circled.includes(i) && <u>עיגל</u>}
        </button>); })}
      <span className="deal" style={at(seatOf(dealer) || pos[0])}><i>מחלק</i></span>
    </section>
  );
}
function Board({ game, st, readOnly, online, onRound, onParish, onMenu, onHistory, onPlayer, onEdit }) {
  const nm = (i) => game.players[i].name;
  const names = (a) => a.map(nm).join(", ");
  const last = st.log[st.log.length - 1];
  return (
    <main className="page">
      <header className="top">
        <div><h1>סיבוב {st.no}</h1><p className="sync"><i className={online ? "on" : ""} />{online ? (readOnly ? "צפייה חיה" : "מסונכרן") : "אין חיבור, נשמר במכשיר"}</p></div>
        <div className="acts"><IconBtn d={I.stats} label="היסטוריה" onClick={onHistory} />{!readOnly && <IconBtn d={I.more} label="אפשרויות" onClick={onMenu} />}</div>
      </header>
      {st.dbl && <p className="dbl">אחרי פריש: הנקודות בסיבוב הזה כפולות</p>}
      <Table game={game} st={st} onPlayer={onPlayer} />
      {st.log.length > 0 && <p className="near">{(() => { const m = Math.max(...st.scores.filter((v) => v < st.limit)), w = st.order.filter((i) => st.scores[i] === m); return (w.length > 1 ? "הכי קרובים" : "הכי קרוב") + " לעיגול: " + names(w) + ". " + (st.limit - m === 1 ? "נשארה נקודה אחת" : "נשארו " + (st.limit - m)) + "."; })()}</p>}
      {st.pot === null && st.circles.some(Boolean) && <p className="why">סכומי העיגולים שונים בין השחקנים, ולכן הם ייכנסו למאזן בסוף, לפי מי שמנצח.</p>}
      {last?.circled?.length > 0 && <p className="why">{why(names, last)}</p>}
      {st.log.length > 0 && <Rounds game={game} st={st} onEdit={readOnly ? null : onEdit} />}
      {!readOnly && <div className="dock"><button className="btn felt" onClick={onParish}>פריש</button><button className="btn gold wide" onClick={onRound}>הזן סיבוב</button></div>}
    </main>
  );
}
function Rounds({ game, st, onEdit }) {
  const [open, setOpen] = useState(null);
  const names = (a) => a.map((i) => game.players[i].name).join(", ");
  return (
    <section className="panel">
      <h2>הסיבובים</h2>
      <div className="scroll"><table className="rounds">
        <thead><tr><th>#</th>{st.order.map((i) => <th key={i}>{game.players[i].name}</th>)}</tr></thead>
        <tbody>{st.log.slice().reverse().map((l) => [
          <tr key={l.no} onClick={() => setOpen(open === l.no ? null : l.no)}>
            <th scope="row"><button aria-expanded={open === l.no} aria-label={"פירוט סיבוב " + l.no}>{l.no}</button></th>
            {l.parish ? <td colSpan={st.order.length} className="par">פריש</td> : st.order.map((i) => <td key={i} className={i === l.winner ? "win" : ""}>
              <small dir="ltr">{i === l.winner ? "ניצח" : "+" + l.added[i]}</small><b className={l.circled.includes(i) ? "circ" : ""}>{l.after[i]}</b></td>)}
          </tr>,
          open === l.no && !l.parish && <tr key={l.no + "d"} className="det"><td colSpan={st.order.length + 1}>
            {l.mult === 2 && <p>סיבוב כפול אחרי פריש.</p>}
            {Object.keys(l.noDrop).some((i) => l.noDrop[i]) && <p>לא הורידו: {names(Object.keys(l.noDrop).filter((i) => l.noDrop[i]))}.</p>}
            {l.circled.length > 0 ? <p>{why(names, l)}.</p> : <p>לא היה עיגול בסיבוב הזה.</p>}
            {l.items.filter((x) => x.cat !== "circles" && x.val > 0).map((x, k) => <p key={k}>{x.label}: {game.players[x.i].name} <Money v={x.val} /></p>)}
            {onEdit && <button className="btn edit" onClick={() => onEdit(l.no - 1)}>ערוך את סיבוב {l.no}</button>}
          </td></tr>])}</tbody>
      </table></div>
      <p className="note">מספר בתוך עיגול אדום: השחקן עיגל לניקוד הזה. לחיצה על שורה פותחת פירוט{onEdit ? " ועריכה" : ""}.</p>
    </section>
  );
}
const CAT_LABEL = { joker: "ג׳וקר", card: "קלף", streak: "רצף ניצחונות", first: "ניצחון ראשון", circles: "עיגולים", game: "עלות / קופה" };
function PlayerSheet({ game, st, i, onClose }) {
  return (
    <Sheet title={game.players[i].name} onClose={onClose}>
      <dl className="cats">{Object.keys(CAT_LABEL).map((c) => <div key={c}><dt>{CAT_LABEL[c]}</dt><dd><Money v={st.money[i][c]} /></dd></div>)}
        <div className="sum"><dt>סה״כ</dt><dd><Money v={st.totals[i]} big /></dd></div></dl>
      {st.log.filter((l) => l.items.some((x) => x.i === i)).map((l) => <div className="lg" key={l.no}><h3>סיבוב {l.no}</h3>
        {l.items.filter((x) => x.i === i).map((x, k) => <p key={k}><span>{x.label}</span><Money v={x.val} /></p>)}</div>)}
      {game.finish && st.over === i && st.circles[i] > 0 && <p className="note">העיגולים של מנצח המשחק מתבטלים, ולכן הם לא נכללים בסה״כ.</p>}
    </Sheet>
  );
}

// ═══ הזנת סיבוב ═══
function RoundEntry({ game, st, initial, later = 0, onClose, onSave }) {
  const [step, setStep] = useState(initial ? 1 : 0);
  const [W, setW] = useState(initial ? initial.winner : null);
  const [pts, setPts] = useState(() => (initial ? Object.fromEntries(st.order.filter((i) => i !== initial.winner && !initial.noDrop?.[i]).map((i) => [i, String(initial.pts?.[i] ?? 0)])) : {}));
  const [noDrop, setNoDrop] = useState(() => ({ ...initial?.noDrop }));
  const [joker, setJoker] = useState(!!initial?.joker);
  const [fell, setFell] = useState(initial?.fell || null);
  const [act, setAct] = useState(() => (initial ? st.order.find((i) => i !== initial.winner) : null));
  // ירידת שורה אוטומטית: אחרי שתי ספרות כמעט מיד, אחרי ספרה אחת מחכים רגע לספרה נוספת
  const timer = useRef(null), fresh = useRef(true);
  const stop = () => clearTimeout(timer.current);
  useEffect(() => stop, []);
  const focus = (i) => { stop(); fresh.current = true; setAct(i); };
  const nm = (i) => game.players[i].name;
  const losers = st.order.filter((i) => i !== W);
  const filled = (i, p = pts, d = noDrop) => d[i] || (p[i] !== undefined && p[i] !== "");
  const advance = (p, d) => { stop(); const nx = [...losers.slice(losers.indexOf(act) + 1), ...losers].find((i) => !filled(i, p, d)); if (nx === undefined) setStep(2); else focus(nx); };
  const type = (v) => {
    stop();
    const old = noDrop[act] ? "" : pts[act] || "", grew = v.length > old.length || (v.length === 1 && old !== v && old.length <= 1);
    if (fresh.current && grew) v = v.slice(-1); // חוזרים לשחקן שכבר הוזן: הספרה הראשונה מחליפה את הישן
    fresh.current = false;
    const p = { ...pts, [act]: v }, d = { ...noDrop, [act]: false };
    setPts(p); setNoDrop(d);
    if (grew && v) timer.current = setTimeout(() => advance(p, d), v.length >= 3 ? 250 : v.length === 2 ? 600 : 1800);
  };
  const round = { winner: W, pts: Object.fromEntries(losers.map((i) => [i, Number(pts[i]) || 0])), noDrop: Object.fromEntries(losers.filter((i) => noDrop[i]).map((i) => [i, true])), joker, fell: fell?.suit ? fell : null };
  const withCard = st.order.filter((i) => game.players[i].card);
  const pre = step === 2 ? replay({ ...game, rounds: [...game.rounds, round] }) : null;
  const pl = pre && pre.log[pre.log.length - 1];
  return (
    <main className="page entry">
      <header className="top"><IconBtn d={I.back} label="חזרה" onClick={() => { stop(); fresh.current = true; if (step) setStep(step - 1); else onClose(); }} /><h1>{initial ? "עריכת סיבוב " : "סיבוב "}{st.no}</h1><IconBtn d={I.close} label={initial ? "ביטול העריכה" : "ביטול הסיבוב"} onClick={onClose} /></header>
      {st.dbl && <p className="dbl">הקלד נקודות רגילות. ההכפלה אוטומטית.</p>}
      {initial && step < 2 && <p className="why">{step === 1 ? "לחץ על שחקן והקלד מספר חדש. המנצח היה " + nm(W) + ", ולשינוי לחץ על החץ למעלה. כשסיימת לחץ הבא." : "בחר מי ניצח. שאר הנקודות נשמרות."}</p>}
      {step === 0 && <section className="panel"><h2>מי ניצח בסיבוב?</h2>
        <div className="winners">{st.order.map((i) => <button key={i} aria-pressed={W === i} onClick={() => { const p = { ...pts }, d = { ...noDrop }; delete p[i]; delete d[i]; setPts(p); setNoDrop(d); setW(i); const rest = st.order.filter((x) => x !== i); focus(rest.find((x) => !filled(x, p, d)) ?? rest[0]); setStep(1); }}>{nm(i)}<small>{st.scores[i]}</small></button>)}</div></section>}
      {step === 1 && <section className="panel"><h2>כמה נקודות נשארו ביד?</h2>
        <div className="pts">{losers.map((i) => <button key={i} aria-pressed={act === i} onClick={() => focus(i)}><span>{nm(i)}</span><b className={filled(i) ? "" : "empty"}>{noDrop[i] ? "לא הוריד · 100" : pts[i] || "0"}</b></button>)}</div>
        <Pad value={noDrop[act] ? "" : pts[act] || ""} onChange={type}
          onNext={() => filled(act) && advance(pts, noDrop)}
          extra={<button className="nd" dir="rtl" onClick={() => { const d = { ...noDrop, [act]: true }, p = { ...pts, [act]: "" }; setNoDrop(d); setPts(p); advance(p, d); }}>לא הוריד יד (100)</button>} />
      </section>}
      {step === 2 && <>
        <section className="panel"><h2>תוספות</h2>
          <button className="tog" role="switch" aria-checked={joker} onClick={() => setJoker(!joker)}><span><b>ג׳וקר חופשי</b><small>100₪ מכל שחקן אל {nm(W)}</small></span><i /></button>
          {withCard.length > 1 ? <button className="tog" role="switch" aria-checked={!!fell} onClick={() => setFell(fell ? null : { to: null, suit: null })}><span><b>נפל קלף</b><small>בינגו, צבע דומה או צבע הפוך, לפי הסכומים שנקבעו</small></span><i /></button>
            : <p className="note">אפשר לסמן ״נפל קלף״ רק כשהוגדרו קלפים בתחילת המשחק.</p>}
          {fell && <><p className="lbl">של מי הקלף?</p><div className="chips">{withCard.map((i) => <button key={i} className="chip" aria-pressed={fell.to === i} onClick={() => setFell({ to: i, suit: null })}>{nm(i)} <Card c={game.players[i].card} /></button>)}</div>
            {fell.to !== null && <><p className="lbl">איזו צורה נפלה?</p><div className="suits">{SUITS.map((s) => { const k = cardKind(game.players[fell.to].card.suit, s), v = [...new Set(withCard.filter((i) => i !== fell.to).map((i) => cardAmount(game, fell.to, i, s)))]; return <button key={s} aria-pressed={fell.suit === s} className={isRed(s) ? "red" : ""} onClick={() => setFell({ ...fell, suit: s })}>{s}<small>{{ bingo: "בינגו", same: "צבע דומה", diff: "צבע הפוך" }[k]}<br /><span dir="ltr">{v.length === 1 ? v[0] + "₪" : Math.min(...v) + "–" + Math.max(...v) + "₪"}</span></small></button>; })}</div></>}</>}
        </section>
        <section className="panel"><h2>ככה זה ייצא</h2>
          <table className="pre"><tbody>{st.order.map((i) => { const d = pre.totals[i] - st.totals[i]; return <tr key={i}><th scope="row">{nm(i)}</th><td dir="ltr" className="eq">{i === W ? "ניצח" : pl.before[i] + " + " + pl.added[i]}</td>
            <td dir="ltr" className="res">{pl.raw[i] !== pl.after[i] && <s>{pl.raw[i]}</s>} <b className={pl.circled.includes(i) ? "circ" : ""}>{pl.after[i]}</b></td><td><Money v={d} /></td></tr>; })}</tbody></table>
          <p className="why in">{pre.over !== null ? nm(pre.over) + " נשאר לבד מתחת ל־151 ומנצח במשחק." : pl.circled.length ? why((a) => a.map(nm).join(", "), pl) + "." : "אין עיגול בסיבוב הזה."}</p>
          {later > 0 && <p className="note">{pre.over !== null ? "הסיבובים שאחריו יימחקו, כי המשחק נגמר כאן." : "הסיבובים שאחריו יחושבו מחדש לפי התיקון."}</p>}
        </section>
        <div className="dock"><button className="btn gold wide" disabled={!!fell && !fell.suit} onClick={() => onSave(round)}>{fell && !fell.suit ? "השלם את פרטי הקלף" : initial ? "שמור תיקון" : "שמור סיבוב"}</button></div>
      </>}
    </main>
  );
}

// ═══ סיום ═══
const Champ = ({ name }) => <div className="champ"><div className="rain" aria-hidden="true">{Array.from({ length: 14 }, (_, k) => <i key={k} style={{ right: 4 + ((k * 37) % 92) + "%", animationDelay: (k % 7) * 0.11 + "s", background: ["#c9232d", "#2455b8", "#e8a61e"][k % 3] }} />)}</div><p>ניצח במשחק</p><h1>{name}</h1><Chips /></div>;
function Finish({ game, st, readOnly, onDone, onUndo, onEdit }) {
  const losers = st.order.filter((i) => i !== st.over);
  const [bets, setBets] = useState(() => Object.fromEntries(losers.map((i) => [i, game.stake?.[bingoKey(i, st.over)]]).filter((x) => x[1] !== undefined).map(([i, v]) => [i, String(v)])));
  const [act, setAct] = useState(losers.find((i) => !bets[i]) ?? losers[0]);
  const all = losers.every((i) => bets[i]);
  const preset = losers.every((i) => game.stake?.[bingoKey(i, st.over)] !== undefined);
  const sum = losers.reduce((s, i) => s + (Number(bets[i]) || 0), 0);
  const nm = (i) => game.players[i].name;
  const go = () => { const nx = losers.find((i) => i !== act && !bets[i]); if (bets[act] && nx !== undefined) setAct(nx); };
  return (
    <main className="page">
      <Champ name={nm(st.over)} />
      {readOnly ? <p className="why">ממתינים להזנת עלויות המשחק.</p> : <>
        <section className="panel"><h2>כמה כל אחד משלם על המשחק?</h2>
          {preset && <p className="note">הסכומים מולאו לפי מה שנקבע בתחילת המשחק. אפשר לתקן.</p>}
          <div className="pts">{losers.map((i) => <button key={i} aria-pressed={act === i} onClick={() => setAct(i)}><span>{nm(i)}</span><b dir="ltr" className={bets[i] ? "" : "empty"}>{bets[i] || 0}₪</b></button>)}</div>
          <Pad value={bets[act] || ""} onChange={(v) => setBets({ ...bets, [act]: v })} onNext={go} extra={<button className="nd" dir="rtl" disabled={!bets[act]} onClick={() => setBets(Object.fromEntries(losers.map((i) => [i, bets[act]])))}>אותו סכום לכולם</button>} />
          <p className="why in">{nm(st.over)} מקבל {sum + st.potFor(st.over)}₪: משחק {sum}₪ ועיגולים {st.potFor(st.over)}₪{st.circles[st.over] > 0 ? " (העיגולים שלו מתבטלים)" : ""}.</p>
          <button className="link" onClick={onUndo}>טעות בסיבוב האחרון? מחק והזן שוב</button></section>
        <Rounds game={game} st={st} onEdit={onEdit} />
        <div className="dock"><button className="btn gold wide" disabled={!all} onClick={() => onDone(bets)}>{all ? "לסיכום" : "הזן סכום לכולם"}</button></div></>}
    </main>
  );
}
function Summary({ game, st, readOnly, onNew, onReopen, onPlayer, onHistory, say }) {
  const nm = (i) => game.players[i].name;
  const rank = st.order.slice().sort((a, b) => st.totals[b] - st.totals[a]);
  const pay = settle(st.totals);
  // מונע לחיצה כפולה על "לסיכום" שנופלת על הכפתור הזה
  const [armed, setArmed] = useState(false);
  useEffect(() => { const t = setTimeout(() => setArmed(true), 1500); return () => clearTimeout(t); }, []);
  const share = async () => {
    const sg = (v) => (v > 0 ? "+" : "") + v + "₪";
    const text = ["רמי: " + nm(st.over) + " ניצח!", "", ...rank.map((i) => nm(i) + ": \u200e" + sg(st.totals[i])), "", "מי מעביר למי:", ...pay.map((p) => nm(p.from) + " מעביר ל" + nm(p.to) + " " + p.v + "₪")].join("\n");
    try { if (navigator.share) await navigator.share({ text }); else { await navigator.clipboard.writeText(text); say("הסיכום הועתק."); } } catch (e) { if (e.name !== "AbortError") say("השיתוף לא עבד במכשיר הזה."); }
  };
  return (
    <main className="page">
      <header className="top"><h1>סיכום</h1><IconBtn d={I.stats} label="היסטוריה" onClick={onHistory} /></header>
      <Champ name={nm(st.over)} />
      <section className="board">{rank.map((i) => <button className="fin" key={i} onClick={() => onPlayer(i)}><span className="who"><b>{nm(i)}</b></span><Money v={st.totals[i]} big />
        <span className="sub">ניקוד {st.scores[i]}{Object.keys(CAT_LABEL).filter((c) => st.money[i][c]).map((c) => <span key={c}>{CAT_LABEL[c]} <Money v={st.money[i][c]} /></span>)}</span></button>)}</section>
      <section className="panel"><h2>מי מעביר למי</h2>{pay.length ? pay.map((p, k) => <p className="pay" key={k}><span><b>{nm(p.from)}</b> מעביר ל<b>{nm(p.to)}</b></span><b dir="ltr">{p.v}₪</b></p>) : <p className="note">כולם על אפס.</p>}
        <button className="btn wide" onClick={share}>שתף סיכום</button>
        {!readOnly && <button className="link" onClick={onReopen}>תיקון עלויות המשחק</button>}</section>
      <Rounds game={game} st={st} />
      {!readOnly && <div className="dock"><button className="btn gold wide" disabled={!armed} onClick={onNew}>משחק חוזר, אותם סכומים</button></div>}
    </main>
  );
}

// ═══ היסטוריה ═══
function History({ list, readOnly, onBack, onDelete, onClear }) {
  const [open, setOpen] = useState(null);
  const [del, setDel] = useState(null);
  const [wipe, setWipe] = useState(false);
  const agg = {};
  list.forEach((g) => g.players.forEach((p) => {
    const a = (agg[p.name] ||= { name: p.name, games: 0, wins: 0, total: 0, circles: 0, joker: 0, card: 0, bonuses: 0 });
    a.games++; a.wins += p.won ? 1 : 0; ["total", "circles", "joker", "card", "bonuses"].forEach((k) => (a[k] += Number(p[k]) || 0));
  }));
  const rows = Object.values(agg).sort((a, b) => b.total - a.total);
  return (
    <main className="page">
      <header className="top"><IconBtn d={I.back} label="חזרה" onClick={onBack} /><h1>היסטוריה</h1><span className="sp" /></header>
      {!rows.length ? <section className="panel"><h2>עוד אין משחקים</h2><p className="note">משחק שמסתיים נשמר כאן אוטומטית, עם המאזן של כל שחקן.</p></section> : <>
        <section className="panel"><h2>כל הזמנים</h2><div className="scroll"><table className="all"><thead><tr><th>שחקן</th><th>כסף</th><th>נצחונות</th><th>עיגולים</th><th>ג׳וקר</th><th>קלף</th><th>בונוס</th></tr></thead>
          <tbody>{rows.map((r) => <tr key={r.name}><th scope="row">{r.name}</th><td><Money v={r.total} /></td><td>{r.wins} מתוך {r.games}</td><td>{r.circles}</td><td><Money v={r.joker} /></td><td><Money v={r.card} /></td><td><Money v={r.bonuses} /></td></tr>)}</tbody></table></div></section>
        <section className="panel"><h2>משחקים</h2>{list.slice().reverse().map((g, k) => <div className="gm" key={histKey(g)}>
          <button aria-expanded={open === k} onClick={() => setOpen(open === k ? null : k)}><b>{g.winner}</b><span>{g.date} · {g.rounds} סיבובים</span></button>
          {open === k && <div>{g.players.map((p) => <p key={p.name}><span>{p.name}{p.circles > 0 ? " · " + p.circles + " עיגולים" : ""}</span><Money v={Number(p.total) || 0} /></p>)}
            {!readOnly && <button className="link red" onClick={() => setDel(g)}>מחיקת המשחק</button>}</div>}</div>)}
          {!readOnly && <button className="link red" onClick={() => setWipe(true)}>מחיקת כל ההיסטוריה</button>}</section></>}
      {wipe && <Confirm title="למחוק את כל ההיסטוריה?" text={(list.length === 1 ? "משחק אחד יימחק" : list.length + " משחקים יימחקו") + " אצל כולם, עם המאזן של כל הזמנים. אי אפשר לשחזר. הסכומים בין השחקנים נשארים."} yes="מחק הכול" onClose={() => setWipe(false)} onYes={() => { onClear(); setWipe(false); setOpen(null); }} />}
      {del && <Confirm title="למחוק את המשחק?" text={"המשחק מ־" + del.date + " יימחק מההיסטוריה ומהמאזן של כולם. אי אפשר לשחזר."} yes="מחק" onClose={() => setDel(null)} onYes={() => { onDelete(del); setDel(null); setOpen(null); }} />}
    </main>
  );
}

const CSS = `
@import url("https://fonts.googleapis.com/css2?family=Rubik:wght@400;500;700;800&family=Suez+One&display=swap");
:root{--felt:#4a1024;--felt2:#6e2a40;--line:#7d3a4f;--on:#fff3e2;--on2:#f0c3ba;--card:#fff8ec;--ink:#32101b;--ink2:#75505c;--rule:#ecdccb;--red:#bd1f2b;--green:#0c6b45;--gold:#ffb52e}
*{box-sizing:border-box}html,body{margin:0;background:var(--felt)}
.app{min-height:100vh;min-height:100dvh;background:var(--felt);color:var(--on);font:500 16px/1.45 Rubik,system-ui,sans-serif;direction:rtl;-webkit-tap-highlight-color:transparent;font-variant-numeric:tabular-nums}
.app button,.app input{font:inherit;color:inherit}.app button{cursor:pointer;border:0;background:none;touch-action:manipulation}
.app :focus-visible{outline:3px solid var(--gold);outline-offset:2px}
.app h1,.app h2,.app h3,.app p,.app dl,.app dd{margin:0}
.page{max-width:560px;min-height:100vh;min-height:100dvh;margin:0 auto;padding:calc(12px + env(safe-area-inset-top)) max(16px,env(safe-area-inset-right)) 0 max(16px,env(safe-area-inset-left));display:flex;flex-direction:column;gap:14px}
h1{font:400 30px/1.15 "Suez One",Rubik,serif}h2{font-size:18px;font-weight:700}h3{font-size:14px}
.top{display:flex;justify-content:space-between;align-items:center;min-height:52px;gap:8px}.acts{display:flex}.sp{width:44px}
.icon{width:44px;height:44px;display:grid;place-items:center;border-radius:12px;flex:none}
.sync{font-size:13px;color:var(--on2);display:flex;align-items:center;gap:6px}.sync i{width:8px;height:8px;border-radius:50%;background:var(--gold)}.sync i.on{background:#6fd8a4}
.dbl{background:var(--gold);color:#32101b;border-radius:10px;padding:10px 14px;font-weight:700}
.board,.panel{background:var(--card);color:var(--ink);border-radius:14px}.panel{padding:16px;display:flex;flex-direction:column;gap:12px}
.board{overflow:hidden}.fin{width:100%;display:grid;grid-template-columns:1fr auto;gap:2px 12px;padding:12px 16px;text-align:start;align-items:center}.fin+.fin{border-top:1px solid var(--rule)}
.who{display:flex;align-items:center;gap:8px;min-width:0}.who b{font-size:18px;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.who em{font-style:normal;font-size:12px;font-weight:700;background:var(--felt);color:var(--on);border-radius:6px;padding:2px 7px}
.sub{font-size:13px;color:var(--ink2);display:flex;flex-wrap:wrap;gap:2px 12px}.sub u{text-decoration:none;color:var(--red);font-weight:700}
.money{font-weight:700;white-space:nowrap;unicode-bidi:isolate}.money.up{color:var(--green)}.money.down{color:var(--red)}.money.zero{color:var(--ink2);font-weight:500}.money.big{font-size:22px;font-weight:800}
.pc{font-weight:700;font-size:14px;border:1px solid #dcc7b5;border-radius:5px;padding:1px 5px;background:#fff;color:var(--ink);unicode-bidi:isolate}.pc.red,.app .red{color:var(--red)}
.why{color:var(--on);font-size:15px;border-inline-start:3px solid var(--gold);padding-inline-start:12px}.why.in{color:var(--ink)}
.note{color:var(--ink2);font-size:14px}.lbl{font-size:14px;font-weight:700}.err{color:var(--red);font-weight:700}
.page>:last-child:not(.dock){margin-bottom:calc(28px + env(safe-area-inset-bottom))}.dock{position:sticky;bottom:0;margin:auto -16px 0;padding:12px 16px calc(12px + env(safe-area-inset-bottom));display:flex;gap:10px;background:var(--felt);border-top:1px solid var(--line);z-index:5}
.app .btn{min-height:52px;border-radius:12px;padding:0 20px;font-weight:700;font-size:17px;background:var(--felt);color:var(--on)}.app .btn.wide{flex:1}.app .btn.gold{background:var(--gold);color:#32101b}.app .btn.felt{background:var(--felt2)}.app .btn.small{min-height:44px;font-size:15px;padding:0 16px}.app .btn.ghost{background:var(--rule);color:var(--ink)}.app .btn.danger{background:var(--red)}.app .btn.edit{width:100%;margin-top:10px;min-height:46px;font-size:16px}.app .btn:disabled{background:var(--felt2);color:var(--on2);cursor:default}
.row2{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.app .link{min-height:44px;text-align:start;text-decoration:underline;text-underline-offset:3px;color:var(--felt2);font-weight:500;font-size:15px}.app .link.red{color:var(--red)}
.pl{display:flex;gap:8px;align-items:center}.app input{min-width:0;border:1px solid #cfb7a4;border-radius:10px;background:#fff;height:48px;padding:0 12px;color:var(--ink);font-size:17px}.pl input{flex:1}.pl .icon{margin-inline-start:-6px;width:40px;color:var(--ink2)}
.cardbtn{height:48px;min-width:64px;border-radius:10px;border:1px dashed #b08f82!important;color:var(--ink2)!important}.cardbtn.has{border:0!important}.cardbtn .pc{font-size:19px;padding:9px 9px}
.chips{display:flex;flex-wrap:wrap;gap:8px}.app .chip{min-height:44px;border-radius:10px;padding:0 14px;background:#f3e3d0}.app [aria-pressed=true]{background:var(--felt)!important;color:var(--on)!important}
.terms{display:flex;flex-direction:column;gap:10px}.trow{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:6px;align-items:center}.trow input{width:100%;text-align:center;padding:0 4px;font-weight:700}.trow input::placeholder{color:#8a6b70;font-weight:400}.tpair{border-top:1px solid var(--rule);padding-top:12px;display:flex;flex-direction:column;gap:8px}.terms h3{font-size:16px}.trow.head{font-size:13px;line-height:1.15;align-items:end;color:var(--ink2);text-align:center;margin-bottom:-6px}.dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#c4622a;margin-inline-start:7px;vertical-align:middle}
.vals{display:grid;grid-template-columns:repeat(5,1fr);gap:8px}.vals button,.suits button{min-height:52px;border-radius:10px;background:#f3e3d0!important;font-weight:700;font-size:19px}.vals button:disabled,.suits button:disabled{opacity:.3;cursor:default}
.suits{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}.suits button{font-size:28px;line-height:1.1;padding:8px 0}.suits small{display:block;font-size:13px;font-weight:700}
.winners{display:flex;flex-direction:column;gap:8px}.winners button{min-height:60px;border-radius:12px;background:#f3e3d0;padding:0 18px;font-size:20px;font-weight:700;display:flex;justify-content:space-between;align-items:center}.winners small{font-weight:500;color:var(--ink2)}.winners [aria-pressed=true] small{color:var(--on2)}
.pts{display:flex;flex-direction:column;gap:6px}.pts button{min-height:46px;border-radius:10px;padding:0 14px;display:flex;justify-content:space-between;align-items:center;background:#f8ebda}.pts b{font-size:19px}.pts b.empty{opacity:.35}
.pad{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}.pad button{min-height:54px;border-radius:12px;background:#f0dcc6;font-size:24px;font-weight:700}.pad button:active{background:#e2c6aa}.app .pad .go{background:var(--felt);color:var(--on);font-size:18px}.app .pad .nd{grid-column:1/-1;font-size:17px;min-height:48px}.pad button:disabled{opacity:.45}
.tog{display:flex;justify-content:space-between;align-items:center;min-height:56px;text-align:start;gap:12px;padding:0}.tog small{display:block;color:var(--ink2);font-size:14px;font-weight:400}.tog i{width:52px;height:30px;border-radius:15px;background:#cfb7a4;position:relative;flex:none;transition:background .15s}.tog i:after{content:"";position:absolute;top:3px;inset-inline-start:3px;width:24px;height:24px;border-radius:50%;background:#fff;transition:inset-inline-start .15s}.tog[aria-checked=true] i{background:var(--green)}.tog[aria-checked=true] i:after{inset-inline-start:25px}
table{border-collapse:collapse;width:100%}.scroll{overflow-x:auto;margin:0 -16px;padding:0 16px}
.rounds th,.rounds td{padding:7px 4px;text-align:center;border-bottom:1px solid var(--rule)}.rounds thead th{font-size:13px;font-weight:700}.rounds td small{display:block;font-size:12px;color:var(--ink2);line-height:1.2}.rounds td b{font-size:16px}.rounds .win small{color:var(--green);font-weight:700}.rounds tbody tr{cursor:pointer}.rounds th button{min-width:32px;min-height:40px;color:var(--ink2)}.rounds .par{color:var(--ink2)}
.circ{display:inline-block;min-width:32px;border:2px solid var(--red);border-radius:16px;padding:0 5px;line-height:1.5;text-align:center}.det td{text-align:start!important;background:#f8ebda;font-size:14px;padding:10px 12px!important}
.pre th{text-align:start;font-weight:700;padding:9px 0}.pre td{padding:9px 0 9px 6px}.pre tr+tr{border-top:1px solid var(--rule)}.pre .eq{color:var(--ink2);font-size:14px;text-align:center}.pre .res{text-align:center;white-space:nowrap}.pre .res b{font-size:19px}.pre s{color:var(--ink2);font-size:14px}.pre td:last-child{text-align:end}
.all th,.all td{padding:9px 10px;text-align:center;white-space:nowrap;border-bottom:1px solid var(--rule)}.all thead th{font-size:13px;color:var(--ink2)}.all th:first-child{text-align:start;padding-inline-start:0}
.tbl{position:relative;height:clamp(390px,54vh,500px);margin:6px -16px 8px;flex:none}.felt-top{position:absolute;inset:15% 17% 14%;border-radius:50%/42%;background:#1f6b4c;border:13px solid #7c4322;box-shadow:0 0 0 3px #a8683a,0 12px 0 #2b0814}.felt-top:before{content:"";position:absolute;inset:9px;border:2px solid #4f9473;border-radius:50%/42%}
.pot{position:absolute;inset:0 30%;display:grid;place-content:center;justify-items:center;pointer-events:none}.pot b{font:400 34px/1.05 "Suez One",Rubik,serif}.pot small{font-size:14px;color:#d6ebdf}.chips-pic{width:88px;display:block}
.app .pr{position:absolute;width:112px;height:112px;margin:-56px -56px 0 0;border-radius:50%;padding:8px;background:conic-gradient(var(--r) var(--p),#7d3a4f 0);box-shadow:0 5px 0 #2b0814}.pr .in{width:100%;height:100%;border-radius:50%;background:var(--card);color:var(--ink);display:flex;flex-direction:column;align-items:center;justify-content:center}.pr .in b{font-size:15px;line-height:1.15;max-width:82px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.pr .in strong{font:400 38px/1 "Suez One",Rubik,serif}.pr .in .money{font-size:13px;line-height:1.2}
.pr u{position:absolute;bottom:-11px;left:50%;transform:translateX(-50%);background:var(--red);color:#fff;border-radius:20px;text-decoration:none;font-size:13px;font-weight:700;padding:2px 11px}.pr.hit{animation:pop .5s .2s}
.deal{position:absolute;width:0;height:0;transition:top .9s ease-in-out,right .9s ease-in-out;pointer-events:none}.deal i{position:absolute;bottom:45px;left:0;transform:translateX(-50%);font-style:normal;font-size:13px;font-weight:700;line-height:1.3;background:var(--gold);color:#32101b;border-radius:20px;padding:2px 11px;white-space:nowrap}
.fly{position:absolute;width:30px;height:30px;margin:-15px -15px 0 0;border-radius:50%;background:#c9232d;border:4px dashed #fff8ec;top:50%;right:50%;opacity:0;z-index:3;animation:fly 1s .45s ease-in backwards}@keyframes fly{0%{top:var(--y);right:var(--x);opacity:1}90%{opacity:1}}@keyframes pop{50%{scale:1.12}}
.near{text-align:center;color:var(--on2);font-size:15px}
.champ{text-align:center;padding:14px 0 6px;position:relative}.champ .chips-pic{margin:8px auto 0;width:120px}.rain i{position:absolute;top:0;width:24px;height:24px;border-radius:50%;border:4px dashed #fff8ec;opacity:0;animation:rain 1.3s ease-in backwards}@keyframes rain{0%{transform:translateY(-70px);opacity:0}15%{opacity:1}85%{opacity:1}to{transform:translateY(150px);opacity:0}}.champ p{color:var(--on2)}.champ h1{font-size:52px;color:var(--gold)}
.pay{display:flex;justify-content:space-between;gap:12px;padding:8px 0;border-bottom:1px solid var(--rule)}.fin .sub{grid-column:1/-1}
.gm{border-bottom:1px solid var(--rule)}.gm>button{width:100%;min-height:52px;display:flex;justify-content:space-between;align-items:center;padding:0}.gm span{color:var(--ink2);font-size:14px}.gm div p{display:flex;justify-content:space-between;padding:5px 0}
.veil{position:fixed;inset:0;background:rgba(30,5,14,.72);z-index:20;display:flex;align-items:flex-end;justify-content:center}.sheet{background:var(--card);color:var(--ink);width:100%;max-width:560px;max-height:88vh;overflow:auto;border-radius:18px 18px 0 0;padding:12px 16px calc(20px + env(safe-area-inset-bottom));display:flex;flex-direction:column;gap:14px;animation:up .2s ease-out}.sheet header{display:flex;justify-content:space-between;align-items:center}
@keyframes up{from{transform:translateY(30px);opacity:0}}
.menu button{width:100%;min-height:54px;display:flex;align-items:center;gap:14px;font-size:17px;text-align:start;border-bottom:1px solid var(--rule);padding:0}
.cats div{display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid var(--rule)}.cats .sum{border:0;font-weight:700;align-items:center}.lg p{display:flex;justify-content:space-between;font-size:15px;padding:3px 0}
.toast{position:fixed;inset-inline:16px;top:calc(12px + env(safe-area-inset-top));z-index:40;max-width:528px;margin:0 auto;background:#fff;color:var(--ink);border-radius:12px;padding:14px 16px;box-shadow:0 8px 30px rgba(0,0,0,.35)}
.load{min-height:80vh;display:grid;place-items:center;color:var(--on2)}
@media(prefers-reduced-motion:reduce){.app *{animation:none!important;transition:none!important}}
`;

// אייקון ומצב מסך מלא כשמוסיפים למסך הבית
function setupHomeScreen() {
  if (document.querySelector("link[rel=apple-touch-icon]")) return;
  const c = document.createElement("canvas"); c.width = c.height = 180;
  const x = c.getContext("2d"); if (!x) return;
  x.fillStyle = "#4a1024"; x.fillRect(0, 0, 180, 180);
  x.translate(90, 90); x.rotate(-0.14); x.fillStyle = "#fff8ec"; x.fillRect(-42, -58, 84, 116);
  x.fillStyle = "#bd1f2b"; x.textAlign = "center"; x.textBaseline = "middle"; x.font = "800 50px Arial"; x.fillText("51", 0, 4);
  const add = (t, a) => { const e = document.createElement(t); Object.entries(a).forEach(([k, v]) => e.setAttribute(k, v)); document.head.appendChild(e); };
  add("link", { rel: "apple-touch-icon", href: c.toDataURL() });
  add("meta", { name: "apple-mobile-web-app-capable", content: "yes" });
  add("meta", { name: "apple-mobile-web-app-title", content: "רמי" });
  add("meta", { name: "theme-color", content: "#4a1024" });
  document.querySelector("meta[name=viewport]")?.setAttribute("content", "width=device-width, initial-scale=1, viewport-fit=cover");
}

export default function App() {
  const [toast, setToast] = useState("");
  const say = useCallback((t) => setToast(t), []);
  const { terms, saveTerms, game, history, online, ready, save, editHistory } = useStore(say);
  const [view, setView] = useState("main"); // main | round | history
  const [sheet, setSheet] = useState(null);
  const [player, setPlayer] = useState(null);
  const startedAt = useRef(null);
  const [editing, setEditing] = useState(null);
  const readOnly = new URLSearchParams(location.search).has("view");
  const st = game ? replay(game) : null;
  const close = useCallback(() => { setSheet(null); setPlayer(null); }, []);
  const go = (v) => { setSheet(null); setPlayer(null); setView(v); window.scrollTo(0, 0); };

  useEffect(() => { try { setupHomeScreen(); } catch {} }, []);
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(""), 5000); return () => clearTimeout(t); }, [toast]);
  // המסך נשאר דלוק בזמן משחק
  const playing = !!game && !game.finish;
  useEffect(() => {
    if (!playing) return;
    let lock, off = false;
    const ask = () => document.visibilityState === "visible" && navigator.wakeLock?.request("screen").then((l) => { if (off) l.release(); else lock = l; }).catch(() => {});
    ask(); document.addEventListener("visibilitychange", ask);
    return () => { off = true; lock?.release?.(); document.removeEventListener("visibilitychange", ask); };
  }, [playing]);

  const stamp = () => game.id + "/" + game.rounds.length;
  const openRound = () => { startedAt.current = stamp(); go("round"); };
  const saveRound = (r) => {
    if (startedAt.current !== stamp()) { say("מישהו כבר הזין סיבוב ממכשיר אחר. בדוק את הלוח לפני שמזינים שוב."); return go("main"); }
    save({ ...game, rounds: [...game.rounds, r] }); go("main");
  };
  const openEdit = (k) => { startedAt.current = stamp(); setEditing({ k, was: JSON.stringify(game.rounds[k]) }); go("edit"); };
  const saveEdit = (r) => {
    const { k, was } = editing;
    if (startedAt.current.split("/")[0] !== String(game.id) || JSON.stringify(game.rounds[k]) !== was) { say("הסיבוב הזה השתנה ממכשיר אחר בזמן העריכה. בדוק ונסה שוב."); return go("main"); }
    save({ ...game, rounds: trimRounds({ ...game, rounds: game.rounds.map((x, i) => (i === k ? r : x)) }) }); go("main");
  };
  const dropLast = (enter) => {
    const next = { ...game, rounds: game.rounds.slice(0, -1) };
    save(next); startedAt.current = next.id + "/" + next.rounds.length; go(enter ? "round" : "main");
  };
  const finish = (bets) => {
    const ts = Date.now(), g = { ...game, finish: { bets, ts } }, s = replay(g);
    save(g);
    const rec = { gameId: g.id, date: new Date(ts).toLocaleDateString("he-IL"), dateTs: ts, winner: g.players[s.over].name, rounds: g.rounds.length, potTotal: s.pot,
      players: g.players.map((p, i) => ({ name: p.name, total: s.totals[i], circles: i === s.over ? 0 : s.circles[i], joker: s.money[i].joker, card: s.money[i].card, bonuses: s.money[i].streak + s.money[i].first, gameBet: s.money[i].game, finalScore: s.scores[i], won: i === s.over })) };
    editHistory({ add: rec }); go("main");
  };
  const reopen = () => { editHistory({ del: String(game.id) }); save({ ...game, finish: null }); };
  const shareView = async () => {
    const url = location.origin + location.pathname + "?view";
    try { if (navigator.share) await navigator.share({ title: "רמי", url }); else { await navigator.clipboard.writeText(url); say("קישור הצפייה הועתק."); } } catch (e) { if (e.name !== "AbortError") say("הקישור לצפייה: " + url); }
    close();
  };
  const lastParish = game?.rounds[game.rounds.length - 1]?.parish;

  let body;
  if (view === "history") body = <History list={history} readOnly={readOnly} onBack={() => go("main")} onDelete={(g) => editHistory({ del: histKey(g) })} onClear={() => editHistory({ clear: history.map(histKey) })} />;
  else if (!game && !ready) body = <p className="load">טוען את המשחק…</p>;
  else if (!game) body = readOnly ? <main className="page"><header className="top"><h1>רמי</h1></header><p className="why">אין כרגע משחק פעיל. המסך יתעדכן לבד כשיתחיל משחק.</p></main>
    : <Setup terms={terms} history={history} online={online} onHistory={() => go("history")} onStart={(g, t) => { saveTerms(t); save(g); go("main"); }} />;
  else if (game.finish) body = <Summary game={game} st={st} readOnly={readOnly} say={say} onHistory={() => go("history")} onPlayer={setPlayer} onReopen={reopen} onNew={() => { save(null); go("main"); }} />;
  else if (view === "edit" && !readOnly && game.rounds[editing?.k] && !game.rounds[editing.k].parish) {
    const before = { ...game, rounds: game.rounds.slice(0, editing.k) };
    body = <RoundEntry key={"edit" + editing.k} game={before} st={replay(before)} initial={game.rounds[editing.k]} later={game.rounds.length - editing.k - 1} onClose={() => go("main")} onSave={saveEdit} />;
  } else if (st.over !== null) body = <Finish key={game.rounds.length} game={game} st={st} readOnly={readOnly} onDone={finish} onUndo={() => dropLast(true)} onEdit={openEdit} />;
  else if (view === "round" && !readOnly) body = <RoundEntry key={startedAt.current} game={game} st={st} onClose={() => go("main")} onSave={saveRound} />;
  else body = <Board game={game} st={st} readOnly={readOnly} online={online} onRound={openRound} onParish={() => setSheet("parish")} onMenu={() => setSheet("menu")} onHistory={() => go("history")} onPlayer={setPlayer} onEdit={openEdit} />;

  return (
    <div className="app"><style>{CSS}</style>{body}
      {player !== null && game && <PlayerSheet game={game} st={st} i={player} onClose={close} />}
      {sheet === "menu" && <Sheet title="אפשרויות" onClose={close}><div className="menu">
        {game?.rounds.length > 0 && <button onClick={() => setSheet("undo")}><Icon d={I.undo} />{lastParish ? "ביטול הפריש האחרון" : "מחיקת הסיבוב האחרון והזנה מחדש"}</button>}
        <button onClick={() => setSheet("terms")}><Icon d={I.coins} />סכומים בין השחקנים</button>
        <button onClick={shareView}><Icon d={I.share} />שיתוף קישור לצפייה בלבד</button>
        <button className="red" onClick={() => setSheet("new")}><Icon d={I.trash} />ביטול המשחק והתחלת חדש</button></div></Sheet>}
      {sheet === "terms" && game && <TermsSheet game={game} terms={terms} onClose={close} onSave={(t) => { const names = game.players.map((p) => p.name); saveTerms({ ...t, names }); save({ ...game, ...resolveTerms(t, names) }); close(); }} />}
      {sheet === "undo" && <Confirm title={lastParish ? "לבטל את הפריש?" : "לתקן את הסיבוב האחרון?"} text={lastParish ? "החלוקה חוזרת למחלק הקודם וההכפלה מתבטלת." : "הסיבוב יימחק עם כל התוספות שלו: ניקוד, עיגולים, ג׳וקר, קלף ובונוסים. מיד אחר כך מזינים אותו מחדש."} yes={lastParish ? "בטל פריש" : "מחק והזן מחדש"} onClose={close} onYes={() => dropLast(!lastParish)} />}
      {sheet === "new" && <Confirm title="לבטל את המשחק?" text="המשחק הנוכחי יימחק אצל כולם ולא יישמר בהיסטוריה." yes="בטל משחק" onClose={close} onYes={() => { save(null); go("main"); }} />}
      {sheet === "parish" && <Confirm title="פריש?" text="החלוקה עוברת לשחקן הבא, והנקודות בסיבוב הבא כפולות." yes="אשר פריש" onClose={close} onYes={() => { save({ ...game, rounds: [...game.rounds, { parish: true }] }); go("main"); }} />}
      {toast && <div className="toast" role="status" onClick={() => setToast("")}>{toast}</div>}
    </div>
  );
}
