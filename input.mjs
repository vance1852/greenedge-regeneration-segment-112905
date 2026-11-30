import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * 读取一个资料目录。
 *
 * manifest.json 是权威清单：每个键对应目录中的同名文件，值是原始字节的
 * SHA-256。清单之外的变更（包括只多一行换行）都会被拒绝。凡是以 .json
 * 结尾的资料会被解析并放在返回值里：program.txt 映射到 source，
 * records.json 映射到 records，其余（如 receipts.json）按去掉扩展名的
 * 名字挂到 files 与顶层字段上。
 */
export async function readInput(folder = 'fixtures') {
  const manifest = JSON.parse(await readFile(join(folder, 'manifest.json'), 'utf8'));
  const contents = {};
  for (const [name, digest] of Object.entries(manifest)) {
    const bytes = await readFile(join(folder, name));
    if (createHash('sha256').update(bytes).digest('hex') !== digest) {
      throw new Error('资料原始字节与清单不符 ' + name);
    }
    contents[name] = bytes;
  }
  if (!contents['program.txt'] || !contents['records.json']) {
    throw new Error('清单必须包含 program.txt 与 records.json');
  }
  const files = {};
  for (const [name, bytes] of Object.entries(contents)) {
    if (name.endsWith('.json')) files[name] = JSON.parse(bytes);
  }
  return {
    source: contents['program.txt'],
    records: files['records.json'],
    files,
    manifest,
  };
}

/** 读一个资料目录里的可选 JSON（例如 receipts.json）；缺失返回 null。 */
export async function readOptional(folder, name) {
  try {
    const bytes = await readFile(join(folder, name));
    return JSON.parse(bytes);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const input = await readInput(process.argv[2]);
  console.log(JSON.stringify({
    bytes: input.source.length,
    fields: Object.keys(input.records).sort(),
    files: Object.keys(input.manifest).sort(),
  }));
}
