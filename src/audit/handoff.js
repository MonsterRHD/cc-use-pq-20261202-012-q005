import {
  record, id, integer, text, hashValue, array, fail, canonical, digest, choose, page, selectPage,
} from '../contract.js';
import { missing } from '../persistence/database.js';
import * as schedule from '../registry/schedule.js';
import { receipt, receiptPublic, verifyReceipt } from '../ingest/wire.js';

// 离线时段交接核查：
// 管理员在中心账本上为一个时段明确核准一组序号（可连续或分散），每次交接有独立身份、
// 独立快照与生命周期（新交接 -> 针对本交接的后补 -> 封存）。导出的签章清单只含获准
// 序号及其必要承诺（帧摘要 + 中心回执），不含原始帧、观测量或其它交接身份。审核机
// 仅凭登记的中心 Ed25519 公开信任材料即可独立核验。

export const FORMAT = 1;
export const KIND_MANIFEST = 'handoff-manifest';
export const KIND_SUPPLEMENT = 'handoff-supplement';
export const KIND_SEAL = 'handoff-seal';
export const MAX_SEQUENCES = 180;

const SNAPSHOT_STATES = ['accepted', 'waiting', 'rejected', 'none'];
const RECEIPT_STATES = ['accepted', 'waiting', 'conflict', 'rejected'];
const RECEIPT_FIELDS = ['format', 'assignment', 'seq', 'checksum', 'state', 'duplicate', 'high', 'head', 'at', 'progressed'];

function codeOf(raw, field = 'handover') {
  return id(raw[field], '交接标识');
}

function byCode(db, code) {
  return missing(db.prepare('SELECT * FROM handovers WHERE code=?').get(code), '没有对应交接');
}

function itemRows(db, number) {
  return db.prepare('SELECT * FROM handoff_items WHERE handover_number=? ORDER BY seq').all(number);
}

function supplementRows(db, number) {
  return db.prepare('SELECT * FROM handoff_supplements WHERE handover_number=? ORDER BY number').all(number);
}

function parseEnvelope(text) {
  return JSON.parse(text);
}

// 校验一个中心回执信封的形状与序号/连续位置规则（签章由调用方验证）。
function readReceipt(raw) {
  record(raw, ['value', 'proof']);
  if (typeof raw.proof !== 'string' || !/^[a-f0-9]{128}$/.test(raw.proof)) {
    fail('receipt', '中心回执签章格式不符');
  }
  const value = record(raw.value, RECEIPT_FIELDS);
  integer(value.format, '格式', 1, 1);
  id(value.assignment, '时段标识');
  integer(value.seq, '序号', 1, MAX_SEQUENCES);
  hashValue(value.checksum);
  integer(value.high, '连续位置', 0, MAX_SEQUENCES);
  integer(value.at, '中心时刻');
  choose(value.state, RECEIPT_STATES, '回执状态');
  if (value.state === 'accepted' && value.high < value.seq) {
    fail('receipt', '已接收回执的连续位置不符');
  }
  return { envelope: raw, value };
}

// 交接开立时，从权威账本固化每个获准序号当时的状态与最强的同摘要中心回执。
function snapshotItem(db, assignmentCode, seq) {
  const packet = db.prepare('SELECT checksum,state FROM packets WHERE assignment=? AND seq=?')
    .get(assignmentCode, seq);
  if (!packet) {
    return { seq, checksum: null, state: 'none', receiptNumber: null, receipt: null };
  }
  const state = SNAPSHOT_STATES.includes(packet.state) ? packet.state : 'waiting';
  let row = null;
  if (packet.state === 'accepted') {
    row = db.prepare(`
      SELECT number,payload,proof FROM receipts
      WHERE assignment=? AND seq=? AND checksum=? AND json_extract(payload,'$.state')='accepted'
      ORDER BY number DESC LIMIT 1
    `).get(assignmentCode, seq, packet.checksum);
  }
  if (!row) {
    row = db.prepare(`
      SELECT number,payload,proof FROM receipts
      WHERE assignment=? AND seq=? AND checksum=? ORDER BY number DESC LIMIT 1
    `).get(assignmentCode, seq, packet.checksum);
  }
  if (!row) {
    return { seq, checksum: packet.checksum, state, receiptNumber: null, receipt: null };
  }
  return {
    seq, checksum: packet.checksum, state, receiptNumber: row.number,
    receipt: { value: JSON.parse(row.payload), proof: row.proof },
  };
}

function descriptor(db, row) {
  return {
    number: row.number,
    handover: row.code,
    code: row.code,
    assignment: row.assignment,
    source: row.source,
    epoch: row.epoch,
    created: row.created,
    status: row.status,
    sealed: row.sealed,
    revision: row.revision,
    scopeChecksum: row.scope_checksum,
    note: row.note,
    sequences: itemRows(db, row.number).map(one => one.seq),
    supplementCount: supplementRows(db, row.number).length,
  };
}

function supplementCertificate(code, assignment, number, at, evidence, journal) {
  const value = {
    format: FORMAT, kind: KIND_SUPPLEMENT, handover: code, assignment, number, at,
    seq: evidence.value.seq, checksum: evidence.value.checksum, receipt: evidence,
  };
  return receipt(journal.secret, value);
}

// 新交接：明确核准一个时段的一组序号（连续或分散均可，去重并按序号固化）。
export function open(db, at, raw, journal) {
  record(raw, ['handover', 'assignment', 'sequences'], ['note']);
  const code = codeOf(raw);
  const assignmentCode = id(raw.assignment, '时段标识');
  if (raw.note !== undefined && raw.note !== null) text(raw.note, '交接说明', 160);
  if (db.prepare('SELECT 1 FROM handovers WHERE code=?').get(code)) {
    fail('exists', '交接编号已存在');
  }
  const assignment = schedule.lookup(db, assignmentCode);
  const requested = array(raw.sequences, one => integer(one, '序号', 1, MAX_SEQUENCES), MAX_SEQUENCES);
  if (new Set(requested).size !== requested.length) fail('value', '核准序号出现重复');
  const sequences = [...requested].sort((a, b) => a - b);
  const scopeChecksum = digest({ assignment: assignmentCode, sequences });
  const inserted = db.prepare(`
    INSERT INTO handovers(code,assignment,source,epoch,created,status,revision,scope_checksum,note)
    VALUES (?,?,?,?,?,'open',1,?,?)
  `).run(code, assignmentCode, assignment.source, assignment.epoch, at, scopeChecksum, raw.note ?? null);
  const number = Number(inserted.lastInsertRowid);
  const items = sequences.map(seq => snapshotItem(db, assignmentCode, seq));
  for (const item of items) {
    db.prepare(`
      INSERT INTO handoff_items(handover_number,seq,checksum,state,receipt_number,receipt)
      VALUES (?,?,?,?,?,?)
    `).run(number, item.seq, item.checksum, item.state, item.receiptNumber,
      item.receipt ? canonical(item.receipt) : null);
  }
  journal.append(db, at, 'handoff-opened', code, {
    number, assignment: assignmentCode, source: assignment.source, epoch: assignment.epoch,
    sequences, scopeChecksum, count: sequences.length,
  });
  return {
    number, handover: code, code, assignment: assignmentCode, source: assignment.source, epoch: assignment.epoch,
    created: at, status: 'open', revision: 1, scopeChecksum, sequences, note: raw.note ?? null,
    items: items.map(item => ({
      seq: item.seq, checksum: item.checksum, state: item.state, receipt: item.receipt,
    })),
  };
}

// 后补：中转人晚取得的真实中心回执只能针对具名本次交接、且序号必须在本次核准范围内；
// 同一回执（含开立时已固化的基线回执）不得反复计作新的中转送达。
export function supplement(db, at, raw, journal) {
  record(raw, ['handover', 'receipt']);
  const code = codeOf(raw);
  const handover = byCode(db, code);
  if (handover.status === 'sealed') fail('handover-sealed', '交接已封存，不能再办理后补');
  const { envelope, value } = readReceipt(raw.receipt);
  if (!verifyReceipt(receiptPublic(journal.secret), envelope)) {
    fail('receipt', '中心回执签章不符');
  }
  if (value.assignment !== handover.assignment) {
    fail('scope', '回执时段与本次交接不符');
  }
  const item = db.prepare('SELECT * FROM handoff_items WHERE handover_number=? AND seq=?')
    .get(handover.number, value.seq);
  if (!item) fail('scope', '回执序号不在本次交接获准范围');
  if (item.checksum !== null && item.checksum !== value.checksum) {
    fail('binding', '回执承诺与本次交接核准的帧摘要不符');
  }
  const recorded = db.prepare(`
    SELECT number,proof FROM receipts WHERE assignment=? AND seq=? AND checksum=? AND payload=?
  `).get(value.assignment, value.seq, value.checksum, canonical(value));
  if (!recorded || recorded.proof !== envelope.proof) {
    fail('receipt', '中心账本中没有该回执记录');
  }
  const common = {
    handover: code, code, seq: value.seq, checksum: value.checksum, state: value.state,
  };
  if (item.receipt_number !== null && recorded.number === item.receipt_number) {
    return { ...common, number: item.receipt_number, credited: false, reason: 'already-in-manifest' };
  }
  const proofHash = digest(envelope);
  const prior = db.prepare(`
    SELECT number FROM handoff_supplements WHERE handover_number=? AND proof_hash=?
  `).get(handover.number, proofHash);
  if (prior) return { ...common, number: prior.number, credited: false, reason: 'duplicate' };
  const inserted = db.prepare(`
    INSERT INTO handoff_supplements(handover_number,seq,checksum,receipt_number,receipt,proof_hash,at)
    VALUES (?,?,?,?,?,?,?)
  `).run(handover.number, value.seq, value.checksum, recorded.number, canonical(envelope), proofHash, at);
  const number = Number(inserted.lastInsertRowid);
  db.prepare('UPDATE handovers SET revision=revision+1 WHERE number=?').run(handover.number);
  journal.append(db, at, 'handoff-supplemented', code, {
    number, seq: value.seq, checksum: value.checksum, state: value.state,
    receiptNumber: recorded.number, proofHash,
  });
  const revision = handover.revision + 1;
  const artifact = supplementCertificate(code, handover.assignment, number, at, envelope, journal);
  return { ...common, number, credited: true, revision, artifact };
}

// 封存：冻结本次交接的审定范围；封存后不接受后补，旧交接结果不随后续交接变化。
export function seal(db, at, raw, journal) {
  record(raw, ['handover']);
  const code = codeOf(raw);
  const handover = byCode(db, code);
  if (handover.status === 'sealed') {
    return {
      number: handover.number, handover: code, code, status: 'sealed', changed: false,
      revision: handover.revision, artifact: handover.seal_payload ? parseEnvelope(handover.seal_payload) : null,
    };
  }
  const revision = handover.revision + 1;
  const sequences = itemRows(db, handover.number).map(one => one.seq);
  const value = {
    format: FORMAT, kind: KIND_SEAL, handover: code, assignment: handover.assignment,
    source: handover.source, epoch: handover.epoch, at, revision,
    scopeChecksum: handover.scope_checksum, sequences,
  };
  const artifact = receipt(journal.secret, value);
  db.prepare(`
    UPDATE handovers SET status='sealed', sealed=?, revision=?, seal_payload=? WHERE number=?
  `).run(at, revision, canonical(artifact), handover.number);
  journal.append(db, at, 'handoff-sealed', code, {
    revision, scopeChecksum: handover.scope_checksum, sequences,
  });
  return {
    number: handover.number, handover: code, code, status: 'sealed', changed: true,
    sealedAt: at, revision, artifact,
  };
}

export function list(db, raw) {
  record(raw, [], ['after', 'limit', 'assignment']);
  const { after, limit } = page(raw);
  const assignment = raw.assignment === undefined ? null : id(raw.assignment, '时段标识');
  const rows = db.prepare(`
    SELECT * FROM handovers WHERE number>? AND (? IS NULL OR assignment=?) ORDER BY number LIMIT ?
  `).all(after, assignment, assignment, limit + 1);
  return selectPage(rows.map(row => descriptor(db, row)), limit, 'number');
}

export function view(db, raw) {
  record(raw, ['handover']);
  const code = codeOf(raw);
  const row = byCode(db, code);
  return {
    ...descriptor(db, row),
    items: itemRows(db, row.number).map(item => ({
      seq: item.seq, checksum: item.checksum, state: item.state, receiptNumber: item.receipt_number,
      receipt: item.receipt ? parseEnvelope(item.receipt) : null,
    })),
    supplements: supplementRows(db, row.number).map(item => ({
      number: item.number, at: item.at, seq: item.seq, checksum: item.checksum,
      receipt: parseEnvelope(item.receipt),
    })),
    seal: row.seal_payload ? parseEnvelope(row.seal_payload) : null,
  };
}

// 出站清单：中心用登记的 Ed25519 信任材料对应私钥签章，内容自包含（基线条目 + 已登记
// 后补 + 封存证明），可直接带到离线审核机。
export function prepareBundle(db, raw, journal) {
  record(raw, ['handover']);
  const code = codeOf(raw);
  const row = byCode(db, code);
  const items = itemRows(db, row.number).map(item => ({
    seq: item.seq,
    checksum: item.checksum,
    state: item.state,
    receipt: item.receipt ? parseEnvelope(item.receipt) : null,
  }));
  const supplements = supplementRows(db, row.number).map(item => ({
    number: item.number,
    at: item.at,
    seq: item.seq,
    checksum: item.checksum,
    receipt: parseEnvelope(item.receipt),
  }));
  const value = {
    format: FORMAT,
    kind: KIND_MANIFEST,
    handover: row.code,
    assignment: row.assignment,
    source: row.source,
    epoch: row.epoch,
    created: row.created,
    revision: row.revision,
    sealed: row.status === 'sealed',
    sealedAt: row.sealed,
    scopeChecksum: row.scope_checksum,
    sequences: items.map(item => item.seq),
    items,
    supplements,
    seal: row.seal_payload ? parseEnvelope(row.seal_payload) : null,
  };
  return receipt(journal.secret, value);
}

// 单独导出某条后补的签章证书（可与早先交接清单分别携带、分别核验）。
export function supplementProof(db, raw, journal) {
  record(raw, ['handover', 'number']);
  const code = codeOf(raw);
  const row = byCode(db, code);
  const number = integer(raw.number, '补报号', 1);
  const item = missing(db.prepare(`
    SELECT * FROM handoff_supplements WHERE handover_number=? AND number=?
  `).get(row.number, number), '没有对应后补记录');
  return supplementCertificate(row.code, row.assignment, item.number, item.at, parseEnvelope(item.receipt), journal);
}

export function sealProof(db, raw) {
  record(raw, ['handover']);
  const code = codeOf(raw);
  const row = byCode(db, code);
  if (!row.seal_payload) fail('state', '交接尚未封存');
  return parseEnvelope(row.seal_payload);
}

// ---------------------------------------------------------------------------
// 离线独立核验：只依赖登记的中心 Ed25519 公钥，不访问账本、不依赖原始帧。
// ---------------------------------------------------------------------------

function checkBoundReceipt(publicKey, envelope, assignment, seq, expectedChecksum) {
  if (!verifyReceipt(publicKey, envelope)) fail('evidence', '中心回执签章不符');
  const { value } = readReceipt(envelope);
  if (value.assignment !== assignment || value.seq !== seq) {
    fail('evidence', '回执不属于本次交接的核准序号');
  }
  if (expectedChecksum !== null && expectedChecksum !== undefined && value.checksum !== expectedChecksum) {
    fail('evidence', '回执摘要与交接承诺不符');
  }
  return { envelope, value };
}

function normalizeSet(input) {
  const set = { manifests: [], supplements: [], seals: [] };
  const add = envelope => {
    if (!envelope || typeof envelope !== 'object' || !Object.hasOwn(envelope, 'value') ||
        !Object.hasOwn(envelope, 'proof')) {
      fail('shape', '需要签章信封');
    }
    const kind = envelope.value?.kind;
    if (kind === KIND_MANIFEST) set.manifests.push(envelope);
    else if (kind === KIND_SUPPLEMENT) set.supplements.push(envelope);
    else if (kind === KIND_SEAL) set.seals.push(envelope);
    else fail('kind', '未知交接证据类型');
  };
  if (Array.isArray(input)) {
    input.forEach(add);
  } else if (input && typeof input === 'object' && Object.hasOwn(input, 'value') && Object.hasOwn(input, 'proof')) {
    add(input);
  } else if (input && typeof input === 'object' && (input.manifest || input.supplements || input.seal)) {
    if (input.manifest) add(input.manifest);
    if (Array.isArray(input.supplements)) input.supplements.forEach(add);
    else if (input.supplements) add(input.supplements);
    if (input.seal) add(input.seal);
  } else {
    fail('shape', '交接包格式不符');
  }
  return set;
}

function latestReceipt(values) {
  const ordered = [...values].sort((a, b) => a.at - b.at || a.seq - b.seq);
  const last = ordered.at(-1);
  return last ? { state: last.state, high: last.high, at: last.at, duplicate: Boolean(last.duplicate) } : null;
}

// 依据可独立验证的回执证据与中心签章清单的快照声明，给出审核结论三态。
function adjudicate(seq, declared, committedChecksum, evidence) {
  const values = evidence.map(one => one.value);
  const resolvedChecksum = committedChecksum ?? (values.at(-1)?.checksum ?? null);
  let state;
  let basis;
  if (values.some(one => one.state === 'accepted' && one.high >= seq)) {
    state = 'accepted';
    basis = 'accepted-receipt';
  } else if (values.some(one => one.state === 'conflict')) {
    state = 'conflict';
    basis = 'conflict-receipt';
  } else if (values.some(one => one.state === 'rejected')) {
    state = 'rejected';
    basis = 'rejected-receipt';
  } else if (values.some(one => one.state === 'waiting')) {
    state = 'waiting';
    basis = 'waiting-receipt';
  } else if (declared === 'accepted') {
    state = 'accepted';
    basis = 'manifest-attested';
  } else if (declared === 'rejected') {
    state = 'rejected';
    basis = 'manifest-attested';
  } else {
    state = 'none';
    basis = 'no-receipt-basis';
  }
  return {
    seq,
    state,
    status: state,
    declared,
    checksum: resolvedChecksum,
    basis,
    receiptCount: evidence.length,
    latest: latestReceipt(values),
  };
}

function verifySealEnvelope(publicKey, seal, code, assignment, scopeChecksum) {
  if (!verifyReceipt(publicKey, seal)) fail('seal', '封存证明签章不符');
  const value = record(seal.value, ['format', 'kind', 'handover', 'assignment', 'source', 'epoch',
    'at', 'revision', 'scopeChecksum', 'sequences']);
  integer(value.format, '格式', 1, 1);
  if (value.kind !== KIND_SEAL || value.handover !== code || value.assignment !== assignment ||
      value.scopeChecksum !== scopeChecksum) {
    fail('seal', '封存证明与交接范围不符');
  }
  return { present: true, valid: true, at: value.at, revision: value.revision };
}

function verifyManifest(publicKey, envelope, extras) {
  if (!verifyReceipt(publicKey, envelope)) return { valid: false, reason: 'signature' };
  const v = record(envelope.value, [
    'format', 'kind', 'handover', 'assignment', 'source', 'epoch', 'created', 'revision',
    'sealed', 'sealedAt', 'scopeChecksum', 'sequences', 'items', 'supplements', 'seal',
  ]);
  integer(v.format, '格式', 1, 1);
  if (v.kind !== KIND_MANIFEST) return { valid: false, reason: 'kind' };
  const code = id(v.handover, '交接标识');
  const assignment = id(v.assignment, '时段标识');
  id(v.source, '采集端标识');
  integer(v.epoch, '代次', 1);
  integer(v.created, '交接时间');
  integer(v.revision, '清单修订', 1);
  if (typeof v.sealed !== 'boolean') fail('shape', '封存标记不符');
  if (v.sealed ? !Number.isSafeInteger(v.sealedAt) : v.sealedAt !== null) {
    fail('shape', '封存时间不符');
  }
  hashValue(v.scopeChecksum);
  if (!Array.isArray(v.sequences) || !v.sequences.length || v.sequences.length > MAX_SEQUENCES) {
    fail('shape', '核准序号范围不符');
  }
  const parsedSequences = array(v.sequences, one => integer(one, '序号', 1, MAX_SEQUENCES), MAX_SEQUENCES);
  if (new Set(parsedSequences).size !== parsedSequences.length) fail('shape', '核准序号重复');
  const sequences = [...parsedSequences].sort((a, b) => a - b);
  if (v.sequences.some((one, index) => one !== sequences[index])) {
    fail('shape', '核准序号须为不重复的升序数组');
  }
  if (digest({ assignment, sequences }) !== v.scopeChecksum) fail('binding', '核准范围摘要不符');
  if (!Array.isArray(v.items) || v.items.length !== sequences.length) fail('shape', '交接条目与核准范围不符');

  const evidenceBySeq = new Map(sequences.map(seq => [seq, []]));
  const committedChecksum = new Map();
  const declaredBySeq = new Map();
  for (const [index, item] of v.items.entries()) {
    record(item, ['seq', 'checksum', 'state', 'receipt']);
    const seq = integer(item.seq, '序号', 1, MAX_SEQUENCES);
    if (seq !== sequences[index]) fail('shape', '条目序号与核准范围不一致');
    if (item.checksum !== null) hashValue(item.checksum);
    choose(item.state, SNAPSHOT_STATES, '条目状态');
    committedChecksum.set(seq, item.checksum);
    declaredBySeq.set(seq, item.state);
    if (item.receipt !== null) {
      evidenceBySeq.get(seq).push(checkBoundReceipt(publicKey, item.receipt, assignment, seq, item.checksum));
    }
  }

  if (!Array.isArray(v.supplements)) fail('shape', '后补列表不符');
  const seenProofs = new Set();
  for (const entry of v.supplements) {
    record(entry, ['number', 'at', 'seq', 'checksum', 'receipt']);
    integer(entry.number, '后补号', 1);
    integer(entry.at, '后补时间');
    const seq = integer(entry.seq, '序号', 1, MAX_SEQUENCES);
    hashValue(entry.checksum);
    if (!evidenceBySeq.has(seq)) fail('binding', '后补序号不在本次交接范围');
    const checked = checkBoundReceipt(publicKey, entry.receipt, assignment, seq, entry.checksum);
    if (checked.value.checksum !== entry.checksum) fail('evidence', '后补摘要与回执不符');
    const proofHash = digest(entry.receipt);
    if (seenProofs.has(proofHash)) fail('shape', '同一回执被重复计入后补');
    seenProofs.add(proofHash);
    evidenceBySeq.get(seq).push(checked);
  }

  // 命令行随附的独立后补证书（可能已包含在清单内，按回执摘要去重合并）。
  const embeddedHashes = new Set();
  for (const list of evidenceBySeq.values()) {
    for (const checked of list) embeddedHashes.add(digest(checked.envelope));
  }
  let extraCertificates = 0;
  for (const cert of extras.supplements) {
    if (!verifyReceipt(publicKey, cert)) return { valid: false, reason: 'signature' };
    const cv = record(cert.value, ['format', 'kind', 'handover', 'assignment', 'number', 'at',
      'seq', 'checksum', 'receipt']);
    if (cv.kind !== KIND_SUPPLEMENT || cv.handover !== code || cv.assignment !== assignment) {
      return { valid: false, reason: 'binding' };
    }
    integer(cv.number, '后补号', 1);
    integer(cv.at, '后补时间');
    const seq = integer(cv.seq, '序号', 1, MAX_SEQUENCES);
    hashValue(cv.checksum);
    if (!evidenceBySeq.has(seq)) return { valid: false, reason: 'binding' };
    const checked = checkBoundReceipt(publicKey, cv.receipt, assignment, seq, cv.checksum);
    const proofHash = digest(checked.envelope);
    if (!embeddedHashes.has(proofHash)) {
      evidenceBySeq.get(seq).push(checked);
      embeddedHashes.add(proofHash);
      extraCertificates++;
    }
  }

  let seal = null;
  if (v.seal !== null) {
    seal = verifySealEnvelope(publicKey, v.seal, code, assignment, v.scopeChecksum);
  }
  for (const extraSeal of extras.seals) {
    const checked = verifySealEnvelope(publicKey, extraSeal, code, assignment, v.scopeChecksum);
    seal = checked;
  }
  if (v.sealed && !seal) return { valid: false, reason: 'seal', message: '已封存交接缺少有效封存证明' };
  if (!v.sealed && v.seal !== null) return { valid: false, reason: 'seal', message: '未封存交接不应包含封存证明' };

  const items = sequences.map(seq => adjudicate(
    seq,
    declaredBySeq.get(seq),
    committedChecksum.get(seq),
    evidenceBySeq.get(seq),
  ));
  const counts = { total: items.length, accepted: 0, waiting: 0, none: 0, rejected: 0, conflict: 0 };
  for (const item of items) counts[item.state] = (counts[item.state] ?? 0) + 1;
  const verifiedReceipts = items.reduce((n, item) => n + item.receiptCount, 0);

  return {
    valid: true,
    ok: true,
    kind: KIND_MANIFEST,
    handover: code,
    assignment,
    source: v.source,
    epoch: v.epoch,
    created: v.created,
    revision: v.revision,
    // 清单自身的封存标记，或随附的有效封存证书，都能证明该交接已封存。
    sealed: v.sealed || seal !== null,
    sealedAt: v.sealedAt ?? seal?.at ?? null,
    scopeChecksum: v.scopeChecksum,
    sequences,
    items,
    counts,
    supplements: { entries: v.supplements.length, extraCertificates, verifiedReceipts },
    seal,
    trust: 'registered-center-ed25519',
    currentStatus: 'verified-offline',
  };
}

function verifyStandalone(publicKey, envelope) {
  if (!verifyReceipt(publicKey, envelope)) return { valid: false, reason: 'signature' };
  const kind = envelope.value?.kind;
  if (kind === KIND_SUPPLEMENT) {
    const v = record(envelope.value, ['format', 'kind', 'handover', 'assignment', 'number', 'at',
      'seq', 'checksum', 'receipt']);
    const checked = checkBoundReceipt(publicKey, v.receipt, v.assignment, v.seq, v.checksum);
    return {
      valid: true, ok: true, kind, handover: v.handover, assignment: v.assignment,
      number: v.number, at: v.at, seq: v.seq, checksum: v.checksum,
      receiptState: checked.value.state, high: checked.value.high,
    };
  }
  if (kind === KIND_SEAL) {
    const v = record(envelope.value, ['format', 'kind', 'handover', 'assignment', 'source', 'epoch',
      'at', 'revision', 'scopeChecksum', 'sequences']);
    return {
      valid: true, ok: true, kind, handover: v.handover, assignment: v.assignment,
      at: v.at, revision: v.revision, sequences: v.sequences,
    };
  }
  return { valid: false, reason: 'kind' };
}

// 离线核验入口：接受交接清单信封、单个后补/封存证书，或由它们组成的数组/包对象。
export function verifyHandoff(publicKey, input) {
  let set;
  try {
    set = normalizeSet(input);
  } catch (error) {
    return { valid: false, reason: error instanceof Error ? error.code : 'shape', message: error.message };
  }
  try {
    if (set.manifests.length === 1) {
      return verifyManifest(publicKey, set.manifests[0], { supplements: set.supplements, seals: set.seals });
    }
    if (set.manifests.length > 1) return { valid: false, reason: 'scope', message: '一次核验只能对应一份交接清单' };
    if (set.supplements.length === 1 && !set.seals.length) return verifyStandalone(publicKey, set.supplements[0]);
    if (set.seals.length === 1 && !set.supplements.length) return verifyStandalone(publicKey, set.seals[0]);
    return { valid: false, reason: 'kind', message: '没有可核验的交接清单' };
  } catch (error) {
    return { valid: false, reason: error instanceof Error ? error.code : 'shape', message: error.message };
  }
}

// 命名别名，便于按“办理动作”语义引用同一实现。
export const createHandoff = open;
export const supplementHandoff = supplement;
export const sealHandoff = seal;
export const prepareHandoffBundle = prepareBundle;
export const verifyHandoffBundle = verifyHandoff;
