import { canonical, matches, sign, record, integer, hashValue, page, selectPage } from '../contract.js';

export const ZERO = '0'.repeat(64);

function data(row) {
  return { number: row.number, at: row.at, kind: row.kind, subject: row.subject,
    details: JSON.parse(row.details), previous: row.previous };
}

export class Journal {
  constructor(secret) {
    this.secret = secret;
  }

  append(db, at, kind, subject, details) {
    const last = db.prepare('SELECT number,signature FROM journal ORDER BY number DESC LIMIT 1').get();
    const value = { number: (last?.number ?? 0) + 1, at, kind, subject, details, previous: last?.signature ?? ZERO };
    const signature = sign(this.secret, 'journal', value);
    db.prepare('INSERT INTO journal VALUES (?,?,?,?,?,?,?)')
      .run(value.number, at, kind, subject, canonical(details), value.previous, signature);
    return value.number;
  }

  verify(db, through = null) {
    const rows = through === null ? db.prepare('SELECT * FROM journal ORDER BY number').all() :
      db.prepare('SELECT * FROM journal WHERE number<=? ORDER BY number').all(through);
    let previous = ZERO;
    let number = 0;
    let at = 0;
    for (const row of rows) {
      if (row.number !== number + 1 || row.previous !== previous || row.at < at ||
          !matches(sign(this.secret, 'journal', data(row)), row.signature)) {
        return { ok: false, number: row.number };
      }
      previous = row.signature;
      at = row.at;
      number = row.number;
    }
    return { ok: through === null || number === through, number, at, head: previous };
  }

  list(db, raw) {
    record(raw, [], ['after', 'limit']);
    const { after, limit } = page(raw);
    const rows = db.prepare('SELECT * FROM journal WHERE number>? ORDER BY number LIMIT ?').all(after, limit + 1);
    return selectPage(rows.map(one => ({ ...data(one), signature: one.signature })), limit, 'number');
  }

  issue(db) {
    const verified = this.verify(db);
    if (!verified.ok) return verified;
    const value = { format: 1, number: verified.number, at: verified.at, head: verified.head };
    return { value, proof: sign(this.secret, 'cut', value) };
  }

  check(db, raw) {
    record(raw, ['value', 'proof']);
    const value = record(raw.value, ['format', 'number', 'at', 'head']);
    integer(value.format, '格式', 1, 1);
    integer(value.number);
    integer(value.at);
    hashValue(value.head);
    if (!matches(sign(this.secret, 'cut', value), raw.proof)) return { valid: false, reason: 'signature' };
    const actual = this.verify(db, value.number);
    return { valid: actual.ok && actual.head === value.head && actual.at === value.at };
  }
}
