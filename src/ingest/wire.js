import { createPrivateKey, createPublicKey, sign as signBytes, verify as verifyBytes } from 'node:crypto';
import { canonical, record, integer, id, hashValue, distinct, choose, array, fail, sign, matches, digest, secret } from '../contract.js';
import { CHANNELS } from '../registry/schedule.js';
import { ZERO } from '../persistence/journal.js';

export const FORMAT = 1;
export const MAX_AHEAD = 24;

function reading(raw) {
  record(raw, ['channel', 'value', 'quality']);
  return { channel: choose(raw.channel, CHANNELS, '观测量'),
    value: integer(raw.value, '合成读数', 0, 1000),
    quality: choose(raw.quality, ['ok', 'uncertain'], '质量') };
}

export function packet(raw) {
  record(raw, ['format', 'source', 'epoch', 'assignment', 'seq', 'previous', 'stamp', 'readings']);
  integer(raw.format, '格式', FORMAT, FORMAT);
  const readings = array(raw.readings, reading, CHANNELS.length);
  if (new Set(readings.map(one => one.channel)).size !== readings.length) fail('shape', '同一帧重复观测量');
  const seq = integer(raw.seq, '序号', 1, 180);
  const previous = hashValue(raw.previous);
  if (seq === 1 && previous !== ZERO) fail('chain', '首帧起点不符');
  return { format: FORMAT, source: id(raw.source), epoch: integer(raw.epoch, '代次', 1),
    assignment: id(raw.assignment), seq, previous, stamp: integer(raw.stamp, '观测时刻'), readings };
}

export function envelope(key, value) {
  return { value: packet(value), proof: sign(secret(key), 'telemetry', packet(value)) };
}

export function authenticate(key, raw) {
  record(raw, ['value', 'proof']);
  const value = packet(raw.value);
  if (!matches(sign(secret(key), 'telemetry', value), raw.proof)) fail('authentication', '采集帧无法核对');
  return { value, checksum: digest(raw) };
}

export function validateScope(assignment, value, at) {
  if (assignment.code !== value.assignment || assignment.source !== value.source || assignment.epoch !== value.epoch) {
    fail('scope', '观测帧不属于该时段的采集端');
  }
  if (value.seq > assignment.expected || value.stamp < assignment.starts || value.stamp >= assignment.ends ||
      value.stamp > at) fail('time_scope', '观测帧超出已登记时段或范围');
  const granted = JSON.parse(assignment.channels);
  if (value.readings.some(one => !granted.includes(one.channel))) fail('scope', '观测量不在登记范围');
}

function signer(key) {
  const prefix = Buffer.from('302e020100300506032b657004220420', 'hex');
  return createPrivateKey({ key: Buffer.concat([prefix,key]), format:'der', type:'pkcs8' });
}

export function receiptPublic(key) {
  return createPublicKey(signer(key)).export({format:'der',type:'spki'}).toString('hex');
}

export function receipt(key, value) {
  const proof = signBytes(null, Buffer.from('fieldwatch/receipt\0' + canonical(value)), signer(key)).toString('hex');
  return { value, proof };
}

export function verifyReceipt(publicKey, raw) {
  record(raw, ['value', 'proof']);
  if (typeof raw.proof !== 'string' || !/^[a-f0-9]{128}$/.test(raw.proof)) return false;
  try {
    const key = createPublicKey({key:Buffer.from(publicKey,'hex'),format:'der',type:'spki'});
    if (key.asymmetricKeyType !== 'ed25519') return false;
    return verifyBytes(null,Buffer.from('fieldwatch/receipt\0' + canonical(raw.value)),key,Buffer.from(raw.proof,'hex'));
  } catch { return false; }
}
