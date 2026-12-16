//#region src/form.ts
/** The vendor a {@link FormInput} names itself by, for a reader in another bundle. */
const VENDOR = "koppeling";
/** The text part holding the JSON of every field that is no file. */
const INPUT = "input";
/** A file part's name: a key without `.`, then a list's index where it is one of a list. */
const PART = /^([^.]+)(?:\.(0|[1-9]\d*))?$/;
/**
* The input parser of a tRPC mutation that takes files: the mutation receives
* the form, and its procedure the input `schema` validated, each file a
* `File` at its place.
*/
function formInput(schema) {
	return {
		schema,
		"~standard": {
			version: 1,
			vendor: VENDOR,
			validate: (value) => {
				const decoded = decode(value);
				return "issues" in decoded ? decoded : schema["~standard"].validate(decoded.value);
			}
		}
	};
}
/**
* Whether `value` is a parser {@link formInput} made, in this bundle or another.
* Internal to koppeling: exported for the door's own bundle, which imports this
* file, and no screen builds on it.
*/
function isFormInput(value) {
	if (typeof value !== "object" || value === null || !("schema" in value)) return false;
	const standard = "~standard" in value ? value["~standard"] : void 0;
	return typeof standard === "object" && standard !== null && "vendor" in standard && standard.vendor === VENDOR;
}
/**
* The form of `input`: each `File` at one of its keys as a file part, each
* non-empty list of nothing but `File`s as one part per file, and everything
* else as the JSON of the `input` part. A file anywhere else, or under a key
* {@link namesPart} refuses, throws, since the form has no place for it.
*/
function toFormData(input) {
	const fields = [];
	const files = [];
	for (const [key, value] of Object.entries(input)) {
		const parts = isFile(value) ? [[key, value]] : Array.isArray(value) && value.length > 0 && value.every(isFile) ? value.map((file, index) => [`${key}.${index}`, file]) : void 0;
		if (parts === void 0) {
			fields.push([key, value]);
			continue;
		}
		if (!namesPart(key)) throw new TypeError(`toFormData: the file at ${JSON.stringify(key)} sits under a key no part's name carries: it is empty, or holds a ".", a quote, a backslash or a control character`);
		files.push(...parts);
	}
	const form = new FormData();
	form.append(INPUT, JSON.stringify(Object.fromEntries(fields), noBlob));
	for (const [name, file] of files) form.append(name, file);
	return form;
}
/**
* Whether a file at `key` has a part to come in: a key that is not empty and
* holds no `.`, which joins a list's index on, and no `"`, `\` or control
* character, which a client's multipart writer escapes or passes on in ways a
* server's parser does not read back (Bun 1.4.4 reads `"` as `%22`, a line
* break as `%0D%0A`, ends a name at NUL, and loses one that ends in `\`). A
* parser drops a part named "". Internal to koppeling: exported for the door's
* own bundle, which imports this file, and no screen builds on it.
*/
const namesPart = (key) => key !== "" && !/[."\\\x00-\x1F\x7F]/.test(key);
const isFile = (value) => value instanceof File;
/** JSON.stringify's replacer that refuses a file the form has no part for, which it would write as `{}`. */
function noBlob(key, value) {
	if (value instanceof Blob) throw new TypeError(`toFormData: a file at "${key}" sits below the input's own keys, where the form has no part for it`);
	return value;
}
const issue = (message) => ({ issues: [{ message }] });
function decode(value) {
	if (!(value instanceof FormData)) return issue("The input is no FormData: build it with toFormData from koppeling/form.");
	const read = readForm(value);
	if ("issues" in read) return read;
	let fields;
	try {
		fields = JSON.parse(read.text);
	} catch {
		return issue(`The form's "${INPUT}" part is no JSON.`);
	}
	if (typeof fields !== "object" || fields === null || Array.isArray(fields)) return issue(`The form's "${INPUT}" part is no JSON object.`);
	const entries = Object.entries(fields);
	const taken = new Set(entries.map(([key]) => key));
	for (const [key, file] of read.single) {
		if (taken.has(key)) return issue(`The form gives "${key}" twice.`);
		taken.add(key);
		entries.push([key, file]);
	}
	for (const [key, list] of read.lists) {
		if (taken.has(key)) return issue(`The form gives "${key}" twice.`);
		const files = Array.from({ length: list.size }, (_, index) => list.get(index));
		if (!files.every(isFile)) return issue(`The form's files of "${key}" skip an index.`);
		entries.push([key, files]);
	}
	return { value: Object.fromEntries(entries) };
}
function readForm(form) {
	const parts = [];
	form.forEach((entry, name) => parts.push([name, entry]));
	let text;
	const single = [];
	const lists = /* @__PURE__ */ new Map();
	for (const [name, entry] of parts) {
		if (typeof entry === "string") {
			if (name !== INPUT || text !== void 0) return issue(`The form has a text part "${name}"; it has one text part, "${INPUT}".`);
			text = entry;
			continue;
		}
		const [, key, index] = PART.exec(name) ?? [];
		if (key === void 0) return issue(`The form has a file part "${name}", which names no key.`);
		if (index === void 0) {
			single.push([key, entry]);
			continue;
		}
		const list = lists.get(key) ?? /* @__PURE__ */ new Map();
		if (list.has(Number(index))) return issue(`The form has the file part "${name}" twice.`);
		lists.set(key, list.set(Number(index), entry));
	}
	if (text === void 0) return issue(`The form has no text part "${INPUT}".`);
	return {
		text,
		single,
		lists
	};
}
//#endregion
export { formInput, isFormInput, namesPart, toFormData };
