import { isUtf8 } from 'buffer';
import type { FileChange, StatusEntry } from './gitTypes';

// All parsers read `-z` output: without it git quotes unusual file names.

/** Parses `git status --porcelain=v1 -z`. */
export function parseStatus(output: string): StatusEntry[] {
  const entries: StatusEntry[] = [];
  const fields = output.split('\0');
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (!field) continue;
    const entry: StatusEntry = { x: field[0], y: field[1], path: field.slice(3) };
    if (/[RC]/.test(entry.x + entry.y)) entry.origPath = fields[++i];
    entries.push(entry);
  }
  return entries;
}

/** Parses `--name-status -z`. */
export function parseNameStatus(output: string): FileChange[] {
  const changes: FileChange[] = [];
  const fields = output.split('\0');
  for (let i = 0; i + 1 < fields.length; ) {
    const status = fields[i++].trim()[0];
    if (!status) continue;
    if (status === 'R' || status === 'C') {
      const oldPath = fields[i++];
      changes.push({ status, path: fields[i++], oldPath });
    } else {
      changes.push({ status, path: fields[i++] });
    }
  }
  return changes;
}

/**
 * Text that is not UTF-8 is handled as latin1, which maps every byte to one character
 * and back, so rewriting a file never changes the bytes of the lines around an edit.
 */
export type TextEncoding = 'utf8' | 'latin1';

export function encodingOf(...contents: (Buffer | null | undefined)[]): TextEncoding {
  return contents.every(c => !c || isUtf8(c)) ? 'utf8' : 'latin1';
}

export function encodeText(text: string, encoding: TextEncoding): Buffer {
  if (encoding === 'latin1' && /[^\x00-\xff]/.test(text)) {
    throw new Error('This file is not UTF-8 and the new text has characters it cannot store.');
  }
  return Buffer.from(text, encoding);
}
