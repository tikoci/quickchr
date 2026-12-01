import { readFileSync, statSync } from "node:fs";
import { QuickCHRError } from "./types.ts";

/** Read one explicit credential source. Never include file contents or raw I/O errors
 * in a diagnostic, and preserve password whitespace except one final line ending. A
 * leading UTF-8 byte-order mark is dropped too (TextDecoder default): editors add it. */
export function credentialInput(value: string | undefined, file: string | undefined, label: string, allowEmpty = false): string | undefined {
	if (value !== undefined && file !== undefined) {
		throw new QuickCHRError("INVALID_ARGUMENT", `${label} and its file form conflict: supply only one.`);
	}
	if (file === undefined) return value;
	let result: string;
	try {
		if (!statSync(file).isFile()) throw new Error("not a regular file");
		result = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(file)).replace(/\r?\n$/, "");
	} catch {
		throw new QuickCHRError("INVALID_ARGUMENT", `Cannot read ${label} file "${file}": use a readable UTF-8 file.`);
	}
	if (result.includes("\0") || (!allowEmpty && result.length === 0)) {
		throw new QuickCHRError("INVALID_ARGUMENT", `Invalid ${label} file "${file}": ${allowEmpty ? "NUL bytes are not supported" : "the value must be nonempty and contain no NUL bytes"}.`);
	}
	return result;
}
