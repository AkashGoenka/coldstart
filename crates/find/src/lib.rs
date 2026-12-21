//! coldstart `find` ranking in Rust, loaded by Node through napi-rs (src/server/native-rank.ts).
//!
//! It replaces ONLY the ranking half of `rankFiles` (src/server/find.ts): load the keeper's cache (paths + symbol names),
//! scan file bodies for the query terms, score, sort. Rendering, the embedding re-rank, notes and recall stay in
//! TypeScript. The output must be IDENTICAL to the TypeScript ranker it replaced (tests/native-rank.test.ts):
//!   - terms: `parseTerms` (JS whitespace + the same separator set, >= 3 chars, ASCII identifier shape, case-insensitive dedupe)
//!   - body lane: the walk + matching ripgrep did for the old scan (gitignore/.ignore/.rgignore honoured, hidden skipped,
//!     binary files skipped, UTF-16 BOM transcoded, JS-lowercase case folding incl. U+0130 / U+212A / U+017F)
//!   - coverage = body hits ∪ name/path hits; score = coverage * 3 + rarity-weighted name/path boost / maxIdf
//!   - ties broken by ICU root collation, which equals `localeCompare` under the default (en-US / unset) locale
mod db;

use std::cmp::Ordering;
use std::collections::HashMap;
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Instant;

use grep_matcher::Matcher;
use grep_regex::RegexMatcherBuilder;
use grep_searcher::{BinaryDetection, Searcher, SearcherBuilder, Sink, SinkMatch};
use ignore::{WalkBuilder, WalkState};
use memchr::memmem;
use napi::bindgen_prelude::*;
use napi::{Env, Task};
use napi_derive::napi;
use rayon::prelude::*;
use serde::de::{self, Deserializer, IgnoredAny, SeqAccess, Visitor};
use serde::Deserialize;

/// find.ts RARE_FRAC / NAME_W / PATH_W
const NAME_W: f64 = 3.0;
const PATH_W: f64 = 2.0;

type R<T> = std::result::Result<T, String>;

fn ms(t: Instant) -> f64 { t.elapsed().as_secs_f64() * 1000.0 }

// ---------------------------------------------------------------- cache load
struct SymName(String);
struct Syms(Vec<String>);
impl<'de> Deserialize<'de> for SymName {
    fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = SymName;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result { f.write_str("symbol tuple") }
            fn visit_seq<A: SeqAccess<'de>>(self, mut s: A) -> std::result::Result<SymName, A::Error> {
                let n: String = s.next_element()?.ok_or_else(|| de::Error::custom("sym name"))?;
                while s.next_element::<IgnoredAny>()?.is_some() {}
                Ok(SymName(n))
            }
        }
        d.deserialize_seq(V)
    }
}
impl<'de> Deserialize<'de> for Syms {
    fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Syms;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result { f.write_str("symbols") }
            fn visit_seq<A: SeqAccess<'de>>(self, mut s: A) -> std::result::Result<Syms, A::Error> {
                let mut v = Vec::new();
                while let Some(SymName(n)) = s.next_element()? { v.push(n); }
                Ok(Syms(v))
            }
        }
        d.deserialize_seq(V)
    }
}
/// find.ts foldSep
fn fold_sep(s: &str) -> String { s.chars().filter(|&c| c != '-' && c != '_').collect() }

struct Index {
    root: PathBuf,
    r#gen: Option<u32>,
    paths: Vec<String>,
    by_path: HashMap<String, u32>,
    fpath: Vec<String>,  // foldSep(rel.toLowerCase())
    names: Vec<Vec<u8>>, // foldSep(name.toLowerCase()) joined by \0 per file
}

/// `cache_dir` is the REPO's cache dir (getCacheDir(root, base)); `cache_version` is CACHE_VERSION from TypeScript, so a
/// format bump that forgets this crate fails loudly instead of misreading the db. Reads `index.db` (src/cache/index-db.ts)
/// in ONE read transaction, so the paths, names and `gen` are one save's snapshot.
fn load_index(root: &Path, cache_dir: &Path, cache_version: &str) -> R<Index> {
    let db = cache_dir.join("index.db");
    let conn = rusqlite::Connection::open_with_flags(&db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX)
        .map_err(|e| format!("open {}: {e}", db.display()))?;
    conn.busy_timeout(std::time::Duration::from_secs(10)).map_err(|e| format!("busy_timeout: {e}"))?;
    let tx = conn.unchecked_transaction().map_err(|e| format!("begin: {e}"))?;
    let meta = |k: &str| -> R<Option<serde_json::Value>> {
        let v: Option<String> = tx.query_row("SELECT v FROM meta WHERE k = ?1", [k], |r| r.get(0))
            .map(Some).or_else(|e| if matches!(e, rusqlite::Error::QueryReturnedNoRows) { Ok(None) } else { Err(e) })
            .map_err(|e| format!("meta {k}: {e}"))?;
        v.map(|s| serde_json::from_str(&s).map_err(|e| format!("meta {k}: {e}"))).transpose()
    };
    let version = meta("version")?;
    if version.as_ref().and_then(|v| v.as_str()) != Some(cache_version) {
        return Err(format!("cache version {version:?} != expected {cache_version}"));
    }
    let slots = meta("slots")?.and_then(|v| v.as_u64()).ok_or("index.db has no slots")? as usize;
    let r#gen = meta("gen")?.and_then(|v| v.as_u64()).map(|g| g as u32);
    let mut paths = vec![String::new(); slots];
    let mut syms: Vec<String> = vec![String::new(); slots];
    {
        let mut st = tx.prepare("SELECT slot, path, sym FROM files").map_err(|e| format!("files: {e}"))?;
        let mut rows = st.query([]).map_err(|e| format!("files: {e}"))?;
        while let Some(r) = rows.next().map_err(|e| format!("files: {e}"))? {
            let slot: usize = r.get::<_, i64>(0).map_err(|e| format!("slot: {e}"))? as usize;
            if slot >= slots { return Err(format!("slot {slot} >= {slots}")); }
            paths[slot] = r.get(1).map_err(|e| format!("path: {e}"))?;
            syms[slot] = r.get(2).map_err(|e| format!("sym: {e}"))?;
        }
    }
    drop(tx);
    let fpath: Vec<String> = paths.par_iter().map(|p| fold_sep(&p.to_lowercase())).collect();
    // '' = a deleted file's slot (no row): no names, never ranked
    let names: Vec<Vec<u8>> = syms.par_iter().map(|j| -> R<Vec<u8>> {
        let mut v = Vec::new();
        if j.is_empty() { return Ok(v); }
        let Syms(ns) = serde_json::from_str(j).map_err(|e| format!("sym json: {e}"))?;
        for (i, n) in ns.iter().enumerate() {
            if i > 0 { v.push(0); }
            v.extend_from_slice(fold_sep(&n.to_lowercase()).as_bytes());
        }
        Ok(v)
    }).collect::<R<_>>()?;
    // A '' path is a deleted file's slot (paged keeper save, cache v20): never looked up, never ranked, not counted.
    let by_path: HashMap<String, u32> = paths.iter().enumerate().filter(|(_, p)| !p.is_empty()).map(|(i, p)| (p.clone(), i as u32)).collect();
    Ok(Index { root: root.to_path_buf(), r#gen, paths, by_path, fpath, names })
}

// ---------------------------------------------------------------- terms (find.ts parseTerms)
fn js_ws(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
        | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}
/// find.ts REGEX_ESCAPE_RE: `\` + one of bBwWsSdDnrtAzZ[] (an escaped bracket is literal, never a bracket expression), or a lone `\`, becomes one space.
fn strip_regex_escapes(raw: &str) -> String {
    let mut s = String::with_capacity(raw.len());
    let mut it = raw.chars().peekable();
    while let Some(c) = it.next() {
        if c == '\\' {
            if let Some(&n) = it.peek() {
                if matches!(n, 'b' | 'B' | 'w' | 'W' | 's' | 'S' | 'd' | 'D' | 'n' | 'r' | 't' | 'A' | 'z' | 'Z' | '[' | ']') { it.next(); }
            }
            s.push(' ');
        } else { s.push(c); }
    }
    // find.ts BRACKET_EXPR_RE: `[` up to the next `]` (no `]` between) becomes one space, left to right.
    let mut out = String::with_capacity(s.len());
    let mut rest = s.as_str();
    while let Some(i) = rest.find('[') {
        match rest[i + 1..].find(']') {
            Some(j) => { out.push_str(&rest[..i]); out.push(' '); rest = &rest[i + 1 + j + 1..]; }
            None => break,
        }
    }
    out.push_str(rest);
    out
}
fn parse_terms(raw: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let cleaned = strip_regex_escapes(raw);
    for w in cleaned.split(|c: char| js_ws(c) || matches!(c, '[' | ']' | '|' | ',' | '(' | ')' | '\'' | '"' | '.'
        | '^' | '$' | '?' | '*' | '+' | '{' | '}')) {
        let b = w.as_bytes();
        if b.len() < 3 || !(b[0].is_ascii_alphabetic() || b[0] == b'_') { continue; }
        if !b.iter().all(|&c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-') { continue; }
        let key = w.to_ascii_lowercase();
        if out.iter().any(|t| t.to_ascii_lowercase() == key) { continue; }
        out.push(w.to_string());
    }
    out
}

// ---------------------------------------------------------------- body scan
struct HitSink { hit: bool }
impl Sink for HitSink {
    type Error = std::io::Error;
    fn matched(&mut self, _: &Searcher, _: &SinkMatch<'_>) -> std::result::Result<bool, Self::Error> { self.hit = true; Ok(false) }
}

/// find.ts decodeLikeRg + foldForMatch for ASCII terms, byte-level. Exact: the only non-ASCII code points whose JS
/// toLowerCase yields ASCII are U+0130 (-> "i" U+0307) and U+212A (-> "k"); U+017F is folded to "s" afterwards.
fn fold_for_match(buf: &[u8]) -> Vec<u8> {
    let decoded: Vec<u8>;
    let src: &[u8] = if buf.len() >= 2 && buf[0] == 0xff && buf[1] == 0xfe {
        let u: Vec<u16> = buf[2..].chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        decoded = String::from_utf16_lossy(&u).into_bytes();
        &decoded
    } else if buf.len() >= 2 && buf[0] == 0xfe && buf[1] == 0xff {
        let u: Vec<u16> = buf[2..].chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect();
        decoded = String::from_utf16_lossy(&u).into_bytes();
        &decoded
    } else { buf };
    let mut out = Vec::with_capacity(src.len() + 16);
    let mut i = 0;
    let n = src.len();
    while i < n {
        let b = src[i];
        if b < 0x80 { out.push(b.to_ascii_lowercase()); i += 1; continue; }
        if b == 0xC4 && i + 1 < n && src[i + 1] == 0xB0 { out.extend_from_slice(&[b'i', 0xCC, 0x87]); i += 2; }
        else if b == 0xC5 && i + 1 < n && src[i + 1] == 0xBF { out.push(b's'); i += 2; }
        else if b == 0xE2 && i + 2 < n && src[i + 1] == 0x84 && src[i + 2] == 0xAA { out.push(b'k'); i += 3; }
        else { out.push(b); i += 1; }
    }
    out
}

// Term-set masks: W u64 words (W=2 covers the usual <=128 terms; larger W is chosen per query at dispatch).
type M<const W: usize> = [u64; W];
#[inline(always)] fn m_bit<const W: usize>(m: &M<W>, k: usize) -> bool { m[k >> 6] >> (k & 63) & 1 == 1 }
#[inline(always)] fn m_set<const W: usize>(m: &mut M<W>, k: usize) { m[k >> 6] |= 1u64 << (k & 63); }
#[inline(always)] fn m_or<const W: usize>(a: &mut M<W>, b: &M<W>) { for i in 0..W { a[i] |= b[i]; } }
#[inline(always)] fn m_or2<const W: usize>(a: &M<W>, b: &M<W>) -> M<W> { let mut r = *a; m_or(&mut r, b); r }
#[inline(always)] fn m_zero<const W: usize>(m: &M<W>) -> bool { m.iter().all(|&w| w == 0) }
#[inline(always)] fn m_count<const W: usize>(m: &M<W>) -> u32 { m.iter().map(|w| w.count_ones()).sum() }

/// Indexed path for a walked entry: repo-relative with `/` separators (the cache's file ids), None when not indexed.
fn rel_id(idx: &Index, p: &Path) -> Option<u32> {
    let rel = p.strip_prefix(&idx.root).ok()?.to_str()?;
    if cfg!(windows) { idx.by_path.get(&rel.replace('\\', "/")).copied() } else { idx.by_path.get(rel).copied() }
}

/// The body lane: (file id, term mask) for every indexed file ripgrep would list for the query, with the per-term test
/// done on the folded text (one-term queries: the matcher's own hit is the answer).
fn scan_bodies<const W: usize>(idx: &Index, terms: &[String], known: &(dyn Fn(u32) -> M<W> + Sync), threads: usize) -> R<Vec<(u32, M<W>)>> {
    let lowers: Vec<String> = terms.iter().map(|t| t.to_lowercase()).collect();
    let combined = terms.len() > 1;
    let matcher = RegexMatcherBuilder::new().case_insensitive(true).fixed_strings(true)
        .build_many(&lowers).map_err(|e| format!("matcher: {e}"))?;
    let threads = if combined { threads } else { threads.min(2) };
    let finders: Vec<memmem::Finder> = lowers.iter().map(|t| memmem::Finder::new(t.as_bytes()).into_owned()).collect();
    let out: Mutex<Vec<(u32, M<W>)>> = Mutex::new(Vec::new());
    let walker = WalkBuilder::new(&idx.root)
        .hidden(true).parents(true).ignore(true).git_ignore(true).git_global(true).git_exclude(true)
        .add_custom_ignore_filename(".rgignore")
        .follow_links(false).threads(threads).build_parallel();
    walker.run(|| {
        let mut searcher = SearcherBuilder::new().binary_detection(BinaryDetection::quit(0)).build();
        let matcher = matcher.clone();
        let finders = &finders;
        struct Flush<'a, const W: usize> { out: &'a Mutex<Vec<(u32, M<W>)>>, local: Vec<(u32, M<W>)> }
        impl<const W: usize> Drop for Flush<'_, W> {
            fn drop(&mut self) { if let Ok(mut o) = self.out.lock() { o.append(&mut self.local); } }
        }
        let mut fl = Flush { out: &out, local: Vec::new() };
        Box::new(move |res| {
            let Ok(ent) = res else { return WalkState::Continue };
            if !ent.file_type().is_some_and(|t| t.is_file()) { return WalkState::Continue; }
            let Some(id) = rel_id(idx, ent.path()) else { return WalkState::Continue };
            let mut sink = HitSink { hit: false };
            if searcher.search_path(&matcher, ent.path(), &mut sink).is_err() || !sink.hit { return WalkState::Continue; }
            if !combined { let mut m = [0u64; W]; m_set(&mut m, 0); fl.local.push((id, m)); return WalkState::Continue; }
            let Ok(buf) = std::fs::read(ent.path()) else { return WalkState::Continue };
            let kn = known(id);
            let text = fold_for_match(&buf);
            let mut mask = [0u64; W];
            for (k, f) in finders.iter().enumerate() {
                if m_bit(&kn, k) { continue; } // name-known: added anyway afterwards (set union unchanged)
                if f.find(&text).is_some() { m_set(&mut mask, k); }
            }
            if !m_zero(&mask) { fl.local.push((id, mask)); }
            WalkState::Continue
        })
    });
    let _ = matcher.find_at(b"", 0);
    out.into_inner().map_err(|_| "scan: worker panicked".to_string())
}

// ---------------------------------------------------------------- rank
struct Ranked { terms: Vec<String>, empty: Option<&'static str>, ranked: Vec<u32>, masks: Vec<Vec<u32>> }

fn rank_query(idx: &Index, collator: &icu_collator::CollatorBorrowed, raw: &str, raw_terms: Option<&[String]>, threads: usize) -> R<Ranked> {
    // raw_terms: matched exactly as given (coverage(): absence-note re-checks store phrases like `flags.tests`)
    let terms = match raw_terms { Some(t) => t.to_vec(), None => parse_terms(raw) };
    if terms.is_empty() { return Ok(Ranked { terms, empty: Some("no-terms"), ranked: vec![], masks: vec![] }); }
    match terms.len().div_ceil(64) {
        0..=2 => rank_w::<2>(idx, collator, terms, threads),
        3..=4 => rank_w::<4>(idx, collator, terms, threads),
        5..=8 => rank_w::<8>(idx, collator, terms, threads),
        9..=16 => rank_w::<16>(idx, collator, terms, threads),
        17..=32 => rank_w::<32>(idx, collator, terms, threads),
        33..=64 => rank_w::<64>(idx, collator, terms, threads),
        _ => Err("more than 4096 terms".into()),
    }
}

fn rank_w<const W: usize>(idx: &Index, collator: &icu_collator::CollatorBorrowed, terms: Vec<String>, threads: usize) -> R<Ranked> {
    let n = idx.paths.len();
    let folded: Vec<String> = terms.iter().map(|t| fold_sep(&t.to_lowercase())).collect();
    let finders: Vec<memmem::Finder> = folded.iter().map(|t| memmem::Finder::new(t.as_bytes()).into_owned()).collect();
    // name channel per file: (name mask, path mask)
    let nm: Vec<(M<W>, M<W>)> = (0..n).into_par_iter().map(|i| {
        let (mut name, mut path) = ([0u64; W], [0u64; W]);
        for (k, f) in finders.iter().enumerate() {
            if f.find(idx.fpath[i].as_bytes()).is_some() { m_set(&mut path, k); }
            if f.find(&idx.names[i]).is_some() { m_set(&mut name, k); }
        }
        (name, path)
    }).collect();
    let mut empty_mask = [0u64; W];
    for (k, t) in folded.iter().enumerate() { if t.is_empty() { m_set(&mut empty_mask, k); } }
    // JS: fpath.includes('') is true for every file => a name hit for empty folded terms
    let name_cov = |i: usize| if idx.paths[i].is_empty() { [0u64; W] } else { m_or2(&m_or2(&nm[i].0, &nm[i].1), &empty_mask) };
    let known = |id: u32| name_cov(id as usize);
    let hits = scan_bodies(idx, &terms, &known, threads)?;
    let mut cov = vec![[0u64; W]; n];
    for (id, m) in hits { m_or(&mut cov[id as usize], &m); }
    for (i, c) in cov.iter_mut().enumerate() { let nc = name_cov(i); m_or(c, &nc); }
    if cov.iter().all(m_zero) { return Ok(Ranked { terms, empty: Some("no-match"), ranked: vec![], masks: vec![] }); }
    let mut df = vec![0u64; terms.len()];
    for m in &cov { if !m_zero(m) { for (k, d) in df.iter_mut().enumerate() { if m_bit(m, k) { *d += 1; } } } }
    let nf = idx.paths.iter().filter(|p| !p.is_empty()).count() as f64; // live files only (empty slots skipped)
    let idf: Vec<f64> = df.iter().map(|&d| { let d = d as f64; libm::log(1.0 + (nf - d + 0.5) / (d + 0.5)) }).collect();
    let max_idf = idf.iter().cloned().fold(1.0f64, |a, b| if b > a { b } else { a });
    let mut items: Vec<(u32, f64)> = (0..n).filter(|&i| !m_zero(&cov[i])).map(|i| {
        let mut boost = 0.0f64;
        for k in 0..terms.len() {
            if folded[k].is_empty() { continue; }
            if m_bit(&nm[i].0, k) { boost += NAME_W * idf[k]; }
            if m_bit(&nm[i].1, k) { boost += PATH_W * idf[k]; }
        }
        (i as u32, m_count(&cov[i]) as f64 * 3.0 + boost / max_idf)
    }).collect();
    items.par_sort_by(|a, b| {
        let d = b.1 - a.1;
        if d > 0.0 { return Ordering::Greater; }
        if d < 0.0 { return Ordering::Less; }
        collator.compare(&idx.paths[a.0 as usize], &idx.paths[b.0 as usize])
    });
    let masks = items.iter().map(|(i, _)| (0..terms.len()).filter(|&k| m_bit(&cov[*i as usize], k)).map(|k| k as u32).collect()).collect();
    Ok(Ranked { terms, empty: None, ranked: items.into_iter().map(|(i, _)| i).collect(), masks })
}

// ---------------------------------------------------------------- napi surface
/// Result of `rank`. `paths[i]` covers the terms `termIdx[offsets[i] .. offsets[i+1]]` (indexes into `terms`), in rank order.
#[napi(object)]
pub struct RankOutput {
    pub terms: Vec<String>,
    /// "no-terms" | "no-match" when nothing is ranked
    pub empty: Option<String>,
    pub paths: Vec<String>,
    pub term_idx: Uint32Array,
    pub offsets: Uint32Array,
    /// the cache generation that was read (meta.json gen)
    pub generation: Option<u32>,
    pub load_ms: f64,
    pub rank_ms: f64,
}

pub struct RankData { terms: Vec<String>, empty: Option<String>, paths: Vec<String>, term_idx: Vec<u32>, offsets: Vec<u32>, r#gen: Option<u32>, load_ms: f64, rank_ms: f64 }

pub struct RankTask { root: String, cache_dir: String, query: String, terms: Option<Vec<String>>, cache_version: String, threads: usize }

fn run(t: &RankTask) -> R<RankData> {
    let t0 = Instant::now();
    let idx = load_index(Path::new(&t.root), Path::new(&t.cache_dir), &t.cache_version)?;
    let collator = icu_collator::Collator::try_new(Default::default(), Default::default()).map_err(|e| format!("collator: {e}"))?;
    let load_ms = ms(t0);
    let t1 = Instant::now();
    let r = rank_query(&idx, &collator, &t.query, t.terms.as_deref(), t.threads)?;
    let mut offsets = Vec::with_capacity(r.ranked.len() + 1);
    let mut term_idx = Vec::new();
    offsets.push(0u32);
    for m in &r.masks { term_idx.extend_from_slice(m); offsets.push(term_idx.len() as u32); }
    let paths = r.ranked.iter().map(|&i| idx.paths[i as usize].clone()).collect();
    Ok(RankData { terms: r.terms, empty: r.empty.map(String::from), paths, term_idx, offsets, r#gen: idx.r#gen, load_ms, rank_ms: ms(t1) })
}

impl Task for RankTask {
    type Output = RankData;
    type JsValue = RankOutput;
    fn compute(&mut self) -> Result<RankData> {
        // a panic must surface as a JS error, never take down the host process (MCP server, recall)
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run(self))) {
            Ok(Ok(d)) => Ok(d),
            Ok(Err(e)) => Err(Error::from_reason(e)),
            Err(p) => Err(Error::from_reason(format!("native rank panicked: {}",
                p.downcast_ref::<String>().cloned().or_else(|| p.downcast_ref::<&str>().map(|s| s.to_string())).unwrap_or_default()))),
        }
    }
    fn resolve(&mut self, _env: Env, d: RankData) -> Result<RankOutput> {
        Ok(RankOutput { terms: d.terms, empty: d.empty, paths: d.paths, term_idx: Uint32Array::new(d.term_idx),
            offsets: Uint32Array::new(d.offsets), generation: d.r#gen, load_ms: d.load_ms, rank_ms: d.rank_ms })
    }
}

/// Rank the indexed files of `root` for `query`, reading the keeper's cache in `cache_dir` (the repo's dir). Runs on the
/// libuv thread pool; the body scan uses `threads` walker threads (default 4: measured fastest on JMRI, 8 is slower).
#[napi]
pub fn rank(root: String, cache_dir: String, query: String, cache_version: String, threads: Option<u32>) -> AsyncTask<RankTask> {
    AsyncTask::new(RankTask { root, cache_dir, query, terms: None, cache_version, threads: threads.unwrap_or(4).max(1) as usize })
}

/// `rank` over `terms` taken literally (no term parsing: phrases, dots and short terms are kept), same output. For the
/// keeper's absence-note re-check, which needs the files containing each stored term, not a parsed query.
#[napi]
pub fn coverage(root: String, cache_dir: String, terms: Vec<String>, cache_version: String, threads: Option<u32>) -> AsyncTask<RankTask> {
    AsyncTask::new(RankTask { root, cache_dir, query: String::new(), terms: Some(terms), cache_version, threads: threads.unwrap_or(4).max(1) as usize })
}
