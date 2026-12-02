import { openSync, closeSync, fstatSync, readFileSync, writeFileSync, fsyncSync, linkSync, unlinkSync, constants } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { canonical, parse, fail } from '../contract.js';

export function readPrivate(path, max = 65536) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077 || stat.size > max) {
      fail('file', '输入必须是私有的普通文件且长度合规');
    }
    const data = readFileSync(fd);
    if (data.length > max) fail('size', '文件过长');
    return data;
  } finally {
    closeSync(fd);
  }
}

export function load(path, max) {
  return parse(readPrivate(path, max), max);
}

export function save(path, data) {
  const target = resolve(path);
  const folder = dirname(target);
  const staging = folder + '/.fieldwatch-' + randomBytes(12).toString('hex');
  const fd = openSync(staging, 'wx', 0o600);
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
    try { linkSync(staging, target); } catch (error) {
      if (error.code === 'EEXIST') fail('exists', '输出已经存在');
      throw error;
    }
    const directory = openSync(folder, constants.O_DIRECTORY | constants.O_RDONLY);
    try { fsyncSync(directory); } finally { closeSync(directory); }
  } finally {
    closeSync(fd);
    unlinkSync(staging);
  }
  return target;
}

export function saveObject(path, value) {
  return save(path, canonical(value));
}
