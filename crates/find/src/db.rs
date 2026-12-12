//! A thin SQLite binding for the TypeScript side (src/cache/index-db.ts). The engine is SQLite bundled into this binary
//! (rusqlite `bundled`), the ONE copy of SQLite in the process: the find ranker reads the same file through it, and two
//! SQLite copies in one process drop each other's POSIX locks. The schema and every statement live in TypeScript;
//! this file only moves values across.
//!
//! Values: SQL NULL ↔ null, INTEGER/REAL ↔ number (an integral number binds as INTEGER), TEXT ↔ string, BLOB ↔ Buffer.
use std::collections::HashMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, Ordering};

use napi::bindgen_prelude::*;
use napi_derive::napi;
use rusqlite::types::{Value, ValueRef};
use rusqlite::{Connection, OpenFlags};

pub type JsVal = Option<Either3<f64, String, Buffer>>;

fn err<E: std::fmt::Display>(e: E) -> Error { Error::from_reason(e.to_string()) }

fn to_sql(v: JsVal) -> Value {
  match v {
    None => Value::Null,
    Some(Either3::A(n)) => {
      if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 { Value::Integer(n as i64) } else { Value::Real(n) }
    }
    Some(Either3::B(s)) => Value::Text(s),
    Some(Either3::C(b)) => Value::Blob(b.to_vec()),
  }
}

fn to_js(v: ValueRef<'_>) -> Result<JsVal> {
  Ok(match v {
    ValueRef::Null => None,
    ValueRef::Integer(i) => Some(Either3::A(i as f64)),
    ValueRef::Real(f) => Some(Either3::A(f)),
    ValueRef::Text(t) => Some(Either3::B(std::str::from_utf8(t).map_err(err)?.to_owned())),
    ValueRef::Blob(b) => Some(Either3::C(b.to_vec().into())),
  })
}

/// Open connections by handle. Plain functions over a handle, not a napi class: the class glue napi-derive generates
/// trips CodeQL's rust/access-invalid-pointer, and a handle table is all this needs.
static CONNS: Mutex<Option<HashMap<u32, Connection>>> = Mutex::new(None);
static NEXT: AtomicU32 = AtomicU32::new(1);

fn with<T>(h: u32, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
  let g = CONNS.lock().map_err(err)?;
  match g.as_ref().and_then(|m| m.get(&h)) { Some(c) => f(c), None => Err(Error::from_reason("db is closed")) }
}

/// Open (and create, unless `readonly`) the database at `path`; returns its handle.
#[napi]
pub fn db_open(path: String, readonly: Option<bool>) -> Result<u32> {
  let flags = if readonly.unwrap_or(false) {
    OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX
  } else {
    OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE | OpenFlags::SQLITE_OPEN_NO_MUTEX
  };
  let conn = Connection::open_with_flags(&path, flags).map_err(err)?;
  let h = NEXT.fetch_add(1, Ordering::Relaxed);
  CONNS.lock().map_err(err)?.get_or_insert_with(HashMap::new).insert(h, conn);
  Ok(h)
}

/// Run one or more `;`-separated statements without parameters (schema, PRAGMA, BEGIN/COMMIT).
#[napi]
pub fn db_exec(h: u32, sql: String) -> Result<()> { with(h, |c| c.execute_batch(&sql).map_err(err)) }

/// Run ONE prepared statement once per row of `rows`. Returns the total number of changed rows. The caller owns the
/// transaction (BEGIN … COMMIT around it), so a batch costs one prepare and no per-row fsync.
#[napi]
pub fn db_run_many(h: u32, sql: String, rows: Vec<Vec<JsVal>>) -> Result<u32> {
  with(h, |c| {
    let mut st = c.prepare_cached(&sql).map_err(err)?;
    let mut n = 0usize;
    for row in rows {
      n += st.execute(rusqlite::params_from_iter(row.into_iter().map(to_sql))).map_err(err)?;
    }
    Ok(n as u32)
  })
}

/// Run a query; every result row is an array of column values in SELECT order.
#[napi]
pub fn db_query(h: u32, sql: String, params: Option<Vec<JsVal>>) -> Result<Vec<Vec<JsVal>>> {
  with(h, |c| {
    let mut st = c.prepare_cached(&sql).map_err(err)?;
    let cols = st.column_count();
    let mut rows = st.query(rusqlite::params_from_iter(params.unwrap_or_default().into_iter().map(to_sql))).map_err(err)?;
    let mut out = Vec::new();
    while let Some(r) = rows.next().map_err(err)? {
      let mut row = Vec::with_capacity(cols);
      for i in 0..cols { row.push(to_js(r.get_ref(i).map_err(err)?)?); }
      out.push(row);
    }
    Ok(out)
  })
}

/// Close the connection (idempotent). Later calls with this handle throw.
#[napi]
pub fn db_close(h: u32) -> Result<()> {
  let conn = CONNS.lock().map_err(err)?.as_mut().and_then(|m| m.remove(&h));
  if let Some(c) = conn { c.close().map_err(|(_, e)| err(e))?; }
  Ok(())
}
