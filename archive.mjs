import { createReadStream } from 'node:fs';
import { crc32 } from 'node:zlib';

const flags = 0x0808; // UTF-8 names and a trailing data descriptor.
const limit32 = 0xffffffffn;
const zip64 = 45;
const zip20 = 20;

function uniqueName(name, used) {
  const clean = name.replace(/[/\\<>:"|?*\u0000-\u001f]/g, '_').replace(/^[. ]+|[. ]+$/g, '') || 'file';
  const ext = clean.lastIndexOf('.');
  const stem = ext > 0 ? clean.slice(0, ext) : clean;
  const extension = ext > 0 ? clean.slice(ext) : '';
  const safeStem = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(stem) ? '_' + stem : stem;
  let result = safeStem + extension;
  for (let index = 2; used.has(result.toLowerCase()); index++) result = safeStem + ' (' + index + ')' + extension;
  used.add(result.toLowerCase());
  return Buffer.from(result);
}

function extra64(values) {
  if (!values.length) return Buffer.alloc(0);
  const out = Buffer.alloc(4 + 8 * values.length);
  out.writeUInt16LE(1, 0);
  out.writeUInt16LE(out.length - 4, 2);
  values.forEach((value, index) => out.writeBigUInt64LE(value, 4 + 8 * index));
  return out;
}
function dosDate(time) {
  const date = new Date(time);
  return [
    (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1),
    (Math.min(127, Math.max(0, date.getUTCFullYear() - 1980)) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate(),
  ];
}

export async function* archive(files, pathFor, created) {
  const used = new Set();
  const entries = [];
  const [time, date] = dosDate(created);
  let offset = 0n;
  for (const file of files) {
    const name = uniqueName(file.name, used);
    const size = BigInt(file.size);
    const large = size >= limit32;
    const localExtra = extra64(large ? [size, size] : []);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(large ? zip64 : zip20, 4);
    header.writeUInt16LE(flags, 6);
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(date, 12);
    header.writeUInt32LE(large ? Number(limit32) : 0, 18);
    header.writeUInt32LE(large ? Number(limit32) : 0, 22);
    header.writeUInt16LE(name.length, 26);
    header.writeUInt16LE(localExtra.length, 28);
    yield Buffer.concat([header, name, localExtra]);
    let checksum = 0;
    let received = 0n;
    for await (const chunk of createReadStream(pathFor(file))) {
      checksum = crc32(chunk, checksum);
      received += BigInt(chunk.length);
      yield chunk;
    }
    if (received !== size) throw new Error('A transfer file changed while building the archive.');
    const descriptor = Buffer.alloc(large ? 24 : 16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(checksum, 4);
    if (large) {
      descriptor.writeBigUInt64LE(size, 8);
      descriptor.writeBigUInt64LE(size, 16);
    } else {
      descriptor.writeUInt32LE(Number(size), 8);
      descriptor.writeUInt32LE(Number(size), 12);
    }
    yield descriptor;
    entries.push({ name, size, offset, checksum });
    offset += BigInt(header.length + name.length + localExtra.length + descriptor.length) + size;
  }
  const directoryOffset = offset;
  for (const entry of entries) {
    const { name, size, checksum } = entry;
    const large = size >= limit32;
    const distant = entry.offset >= limit32;
    const extra = extra64([...(large ? [size, size] : []), ...(distant ? [entry.offset] : [])]);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(large || distant ? zip64 : zip20, 4);
    header.writeUInt16LE(large || distant ? zip64 : zip20, 6);
    header.writeUInt16LE(flags, 8);
    header.writeUInt16LE(time, 12);
    header.writeUInt16LE(date, 14);
    header.writeUInt32LE(checksum, 16);
    header.writeUInt32LE(Number(large ? limit32 : size), 20);
    header.writeUInt32LE(Number(large ? limit32 : size), 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt16LE(extra.length, 30);
    header.writeUInt32LE(Number(distant ? limit32 : entry.offset), 42);
    const record = Buffer.concat([header, name, extra]);
    offset += BigInt(record.length);
    yield record;
  }
  const directorySize = offset - directoryOffset;
  if (directoryOffset >= limit32 || directorySize >= limit32) {
    const end64 = Buffer.alloc(56);
    end64.writeUInt32LE(0x06064b50, 0);
    end64.writeBigUInt64LE(44n, 4);
    end64.writeUInt16LE(zip64, 12);
    end64.writeUInt16LE(zip64, 14);
    end64.writeBigUInt64LE(BigInt(entries.length), 24);
    end64.writeBigUInt64LE(BigInt(entries.length), 32);
    end64.writeBigUInt64LE(directorySize, 40);
    end64.writeBigUInt64LE(directoryOffset, 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(offset, 8);
    locator.writeUInt32LE(1, 16);
    yield Buffer.concat([end64, locator]);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(Number(directorySize >= limit32 ? limit32 : directorySize), 12);
  end.writeUInt32LE(Number(directoryOffset >= limit32 ? limit32 : directoryOffset), 16);
  yield end;
}
