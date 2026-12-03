export const SCHEMA_VERSION = 1202;

export const schema = `
CREATE TABLE settings (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
INSERT INTO settings VALUES ('clock',0);
CREATE TABLE plots (
  code TEXT PRIMARY KEY, label TEXT NOT NULL, opened INTEGER NOT NULL, closed INTEGER
);
CREATE TABLE sources (
  code TEXT PRIMARY KEY, label TEXT NOT NULL, plot TEXT NOT NULL REFERENCES plots(code),
  opened INTEGER NOT NULL, closed INTEGER, epoch INTEGER NOT NULL
);
CREATE TABLE credentials (
  source TEXT NOT NULL REFERENCES sources(code), epoch INTEGER NOT NULL,
  secret TEXT NOT NULL UNIQUE, opened INTEGER NOT NULL, closed INTEGER,
  PRIMARY KEY(source,epoch)
);
CREATE TABLE assignments (
  code TEXT PRIMARY KEY, source TEXT NOT NULL REFERENCES sources(code),
  plot TEXT NOT NULL REFERENCES plots(code), epoch INTEGER NOT NULL,
  starts INTEGER NOT NULL, ends INTEGER NOT NULL, channels TEXT NOT NULL,
  created INTEGER NOT NULL, canceled INTEGER, expected INTEGER NOT NULL,
  FOREIGN KEY(source,epoch) REFERENCES credentials(source,epoch)
);
CREATE TABLE lanes (
  assignment TEXT PRIMARY KEY REFERENCES assignments(code),
  high INTEGER NOT NULL DEFAULT 0, head TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open'
);
CREATE TABLE packets (
  assignment TEXT NOT NULL REFERENCES assignments(code), seq INTEGER NOT NULL,
  checksum TEXT NOT NULL, previous TEXT NOT NULL, envelope TEXT NOT NULL, received INTEGER NOT NULL,
  state TEXT NOT NULL, reason TEXT,
  PRIMARY KEY(assignment,seq), UNIQUE(assignment,checksum)
);
CREATE TABLE receipts (
  number INTEGER PRIMARY KEY, assignment TEXT NOT NULL REFERENCES assignments(code),
  seq INTEGER NOT NULL, checksum TEXT NOT NULL, payload TEXT NOT NULL,
  proof TEXT NOT NULL, at INTEGER NOT NULL,
  UNIQUE(assignment,seq,checksum,payload)
);
CREATE TABLE observations (
  assignment TEXT NOT NULL, seq INTEGER NOT NULL, channel TEXT NOT NULL, stamp INTEGER NOT NULL,
  amount INTEGER NOT NULL, quality TEXT NOT NULL, received INTEGER NOT NULL,
  PRIMARY KEY(assignment,seq,channel), FOREIGN KEY(assignment,seq) REFERENCES packets(assignment,seq)
);
CREATE TABLE anomalies (
  number INTEGER PRIMARY KEY, assignment TEXT NOT NULL REFERENCES assignments(code),
  seq INTEGER NOT NULL, reason TEXT NOT NULL, observed INTEGER NOT NULL,
  digest TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'open',
  note TEXT, resolved INTEGER,
  UNIQUE(assignment,seq,reason,digest)
);
CREATE TABLE reports (
  number INTEGER PRIMARY KEY, plot TEXT NOT NULL REFERENCES plots(code), starts INTEGER NOT NULL,
  ends INTEGER NOT NULL, revision INTEGER NOT NULL, summary TEXT NOT NULL, checksum TEXT NOT NULL,
  created INTEGER NOT NULL, status TEXT NOT NULL, prior INTEGER REFERENCES reports(number)
);
CREATE TABLE handovers (
  number INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  assignment TEXT NOT NULL REFERENCES assignments(code),
  source TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  created INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  sealed INTEGER,
  revision INTEGER NOT NULL DEFAULT 1,
  scope_checksum TEXT NOT NULL,
  note TEXT,
  seal_payload TEXT
);
CREATE TABLE handoff_items (
  handover_number INTEGER NOT NULL REFERENCES handovers(number),
  seq INTEGER NOT NULL,
  checksum TEXT,
  state TEXT NOT NULL,
  receipt_number INTEGER,
  receipt TEXT,
  PRIMARY KEY(handover_number, seq)
);
CREATE TABLE handoff_supplements (
  number INTEGER PRIMARY KEY,
  handover_number INTEGER NOT NULL REFERENCES handovers(number),
  seq INTEGER NOT NULL,
  checksum TEXT NOT NULL,
  receipt_number INTEGER,
  receipt TEXT NOT NULL,
  proof_hash TEXT NOT NULL,
  at INTEGER NOT NULL,
  UNIQUE(handover_number, proof_hash)
);
CREATE TABLE journal (
  number INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, subject TEXT NOT NULL,
  details TEXT NOT NULL, previous TEXT NOT NULL, signature TEXT NOT NULL
);
CREATE TRIGGER journal_update BEFORE UPDATE ON journal BEGIN SELECT RAISE(ABORT,'journal locked'); END;
CREATE TRIGGER journal_delete BEFORE DELETE ON journal BEGIN SELECT RAISE(ABORT,'journal locked'); END;
CREATE INDEX packet_state ON packets(assignment,state,seq);
CREATE INDEX source_epoch ON assignments(source,epoch,starts);
CREATE INDEX observation_time ON observations(assignment,stamp);
CREATE INDEX report_plot ON reports(plot,starts,ends,revision);
CREATE INDEX anomaly_state ON anomalies(state,number);
CREATE INDEX handover_assignment ON handovers(assignment,number);
CREATE INDEX handoff_item_seq ON handoff_items(handover_number,seq);
`;
