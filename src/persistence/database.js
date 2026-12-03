import { DatabaseSync } from 'node:sqlite';
import { closeSync, openSync, lstatSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { schema, SCHEMA_VERSION } from './schema.js';
import { fail, integer } from '../contract.js';

const VERSION = SCHEMA_VERSION;

function privateFile(path) {
  const stats = lstatSync(path);
  if (!stats.isFile() || stats.isSymbolicLink() || stats.uid !== process.getuid() || (stats.mode & 0o077)) {
    fail('storage', '账本须为本机账号独占的普通文件');
  }
}

export class Store {
  constructor(path, create = false) {
    this.path = resolve(path);
    if (create && !existsSync(this.path)) {
      const fd = openSync(this.path, 'wx', 0o600);
      closeSync(fd);
    }
    privateFile(this.path);
    this.sql = new DatabaseSync(this.path);
    try {
      this.sql.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000; PRAGMA trusted_schema=OFF');
      const version = this.sql.prepare('PRAGMA user_version').get().user_version;
      if (version === 0 && create) {
        this.transaction(() => {
          this.sql.exec(schema);
          this.sql.exec('PRAGMA user_version=' + VERSION);
        });
      } else if (version !== VERSION) {
        fail('storage', '账本格式不符');
      }
    } catch (error) {
      this.sql.close();
      throw error;
    }
  }

  transaction(fn) {
    this.sql.exec('BEGIN IMMEDIATE');
    try {
      const result = fn(this.sql);
      this.sql.exec('COMMIT');
      return result;
    } catch (error) {
      this.sql.exec('ROLLBACK');
      throw error;
    }
  }

  read(fn) {
    this.sql.exec('BEGIN');
    try {
      const value = fn(this.sql);
      this.sql.exec('COMMIT');
      return value;
    } catch (error) {
      this.sql.exec('ROLLBACK');
      throw error;
    }
  }

  close() {
    this.sql.close();
  }
}

export function now(db, clock, write = false) {
  const prior = db.prepare("SELECT value FROM settings WHERE name='clock'").get().value;
  const at = Math.max(prior, integer(clock(), '时间'));
  if (write && at !== prior) db.prepare("UPDATE settings SET value=? WHERE name='clock'").run(at);
  return at;
}

export function missing(row, message = '没有对应记录') {
  if (!row) fail('unknown', message);
  return row;
}
