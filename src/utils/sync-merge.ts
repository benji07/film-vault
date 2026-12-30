import type { AppData, Film, HistoryEntry } from "@/types";

/**
 * Three-way merge of AppData, used when both this device and the cloud changed
 * since the last sync. Pure functions: no network, no localStorage.
 *
 * Comparisons run on a "canonical" form, because a round-trip through Postgres
 * turns missing fields into null, reformats timestamps, and local photos are
 * base64 while cloud photos are Storage paths.
 */

type Entity = Record<string, unknown> & { id: string };
const COLLECTIONS = ["films", "cameras", "backs", "lenses"] as const;

// --- Photo paths ---

/** cyrb53: fast non-cryptographic hash, enough to tell two photos of one entity apart. */
function hashString(str: string): string {
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	for (let i = 0; i < str.length; i++) {
		const ch = str.charCodeAt(i);
		h1 = Math.imul(h1 ^ ch, 2654435761);
		h2 = Math.imul(h2 ^ ch, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export type PhotoFolder = "cameras" | "lenses" | "backs" | "history" | "shots";

/**
 * Storage path of a base64 photo. Derived from the content, so that replacing a
 * photo is visible as a change and two devices never overwrite each other's file.
 */
export function photoStoragePath(folder: PhotoFolder, ownerId: string, dataUrl: string): string {
	return `${folder}/${ownerId}/${hashString(dataUrl)}.jpg`;
}

function canonicalPhoto(folder: PhotoFolder, ownerId: string, photo: unknown): unknown {
	return typeof photo === "string" && photo.startsWith("data:") ? photoStoragePath(folder, ownerId, photo) : photo;
}

// --- Canonical form ---

/** Booleans for which the database stores false when the field is missing. */
const DEFAULT_FALSE = new Set(["hasInterchangeableBack", "isZoom", "devScanPackage"]);

function canonicalValue(value: unknown, key = ""): unknown {
	if (value === null || value === undefined || value === "") return undefined;
	if (value === false && DEFAULT_FALSE.has(key)) return undefined;
	if (key === "soldAt") {
		const time = Date.parse(String(value));
		return Number.isNaN(time) ? value : new Date(time).toISOString();
	}
	if (Array.isArray(value)) {
		return value.length > 0 ? value.map((item) => canonicalValue(item) ?? null) : undefined;
	}
	if (typeof value === "object") {
		const source = value as Record<string, unknown>;
		const result: Record<string, unknown> = {};
		for (const k of Object.keys(source).sort()) {
			const v = canonicalValue(source[k], k);
			if (v !== undefined) result[k] = v;
		}
		return Object.keys(result).length > 0 ? result : undefined;
	}
	return value;
}

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function canonicalize(data: AppData): AppData {
	const equipment = (items: { id: string; photo?: string }[], folder: PhotoFolder) =>
		items
			.map((item) => canonicalValue({ ...item, photo: canonicalPhoto(folder, item.id, item.photo) }))
			.sort(sortEntities);
	const films = data.films.map((film) =>
		canonicalValue({
			...film,
			history: (film.history ?? []).map((entry) => ({
				...entry,
				photos: entry.photos?.map((p) => canonicalPhoto("history", film.id, p)),
			})),
			shotNotes: (film.shotNotes ?? [])
				.map((note) => ({ ...note, photo: canonicalPhoto("shots", film.id, note.photo) }))
				.sort(byId),
		}),
	);
	return {
		films: films.sort(sortEntities),
		cameras: equipment(data.cameras, "cameras"),
		backs: equipment(data.backs, "backs"),
		lenses: equipment(data.lenses, "lenses"),
		version: data.version,
	} as unknown as AppData;
}

function sortEntities(a: unknown, b: unknown): number {
	return byId(a as Entity, b as Entity);
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** True when both hold the same collection, whatever the array order or photo encoding. */
export function isSameData(a: AppData, b: AppData): boolean {
	const ca = canonicalize(a);
	const cb = canonicalize(b);
	return COLLECTIONS.every((key) => same(ca[key], cb[key]));
}

// --- Merge ---

/** Fields that only make sense together: when both sides changed the state, one side wins them all. */
const LIFECYCLE_FIELDS: ReadonlySet<string> = new Set<keyof Film>([
	"state",
	"cameraId",
	"backId",
	"lens",
	"lensId",
	"shootIso",
	"startDate",
	"endDate",
	"posesShot",
	"lab",
	"labRef",
	"devDate",
	"scanRef",
]);

/** An entity in its original form, paired with its canonical form. */
interface Side {
	raw: Entity;
	canon: Entity;
}

type FieldMerger = (key: string, base: Entity, local: Side, remote: Side) => unknown;

/** Field-by-field merge. When both sides changed a field differently, `resolve` decides (default: local). */
function mergeEntity(base: Entity, local: Side, remote: Side, resolve?: FieldMerger): Entity {
	const result: Entity = { ...local.raw };
	const bothChangedState =
		!same(local.canon.state, base.state) &&
		!same(remote.canon.state, base.state) &&
		!same(local.canon.state, remote.canon.state);

	for (const key of new Set([...Object.keys(local.canon), ...Object.keys(remote.canon), ...Object.keys(base)])) {
		const l = local.canon[key];
		const r = remote.canon[key];
		if (same(l, r) || same(r, base[key])) continue;
		if (bothChangedState && LIFECYCLE_FIELDS.has(key)) continue;
		if (same(l, base[key])) result[key] = remote.raw[key];
		else if (resolve) result[key] = resolve(key, base, local, remote);
	}
	return result;
}

/**
 * Merge two lists of entities. An item missing on one side was deleted there if
 * the base knew it — unless the other side modified it, in which case we keep it.
 * Local order is preserved; items only known to the cloud are appended.
 */
function mergeList(
	base: Entity[],
	local: { raw: Entity[]; canon: Entity[] },
	remote: { raw: Entity[]; canon: Entity[] },
	resolve?: FieldMerger,
): Entity[] {
	const index = (items: Entity[]) => new Map(items.map((item) => [item.id, item]));
	const baseById = index(base);
	const localCanon = index(local.canon);
	const localIds = new Set(local.raw.map((item) => item.id));
	const remoteRaw = index(remote.raw);
	const remoteCanon = index(remote.canon);
	const result: Entity[] = [];

	for (const raw of local.raw) {
		const b = baseById.get(raw.id);
		const canon = localCanon.get(raw.id) as Entity;
		const rRaw = remoteRaw.get(raw.id);
		if (rRaw) {
			const rSide = { raw: rRaw, canon: remoteCanon.get(raw.id) as Entity };
			result.push(mergeEntity(b ?? { id: raw.id }, { raw, canon }, rSide, resolve));
		} else if (!b || !same(b, canon)) {
			result.push(raw);
		}
	}
	for (const raw of remote.raw) {
		if (localIds.has(raw.id)) continue;
		const b = baseById.get(raw.id);
		if (!b || !same(b, remoteCanon.get(raw.id))) result.push(raw);
	}
	return result;
}

/** History is append-only in practice: keep the known entries, then add what each side appended. */
function mergeHistory(base: Entity, local: Side, remote: Side): HistoryEntry[] {
	const list = (entity: Entity) => (entity.history ?? []) as HistoryEntry[];
	const [b, l, r] = [list(base), list(local.canon), list(remote.canon)];
	const [lRaw, rRaw] = [list(local.raw), list(remote.raw)];
	if (l.length < b.length || r.length < b.length) return lRaw;

	const known = b.map((entry, i) => (same(l[i], entry) ? rRaw[i] : lRaw[i]) as HistoryEntry);
	// Prefer the local version of untouched entries: it may hold the photo offline.
	for (let i = 0; i < b.length; i++) if (same(l[i], r[i])) known[i] = lRaw[i] as HistoryEntry;

	const localTail = new Set(l.slice(b.length).map((entry) => JSON.stringify(entry)));
	const remoteTail = rRaw.slice(b.length).filter((_, i) => !localTail.has(JSON.stringify(r[b.length + i])));
	return [...known, ...remoteTail, ...lRaw.slice(b.length)];
}

function mergeTags(base: Entity, local: Side, remote: Side): string[] {
	const list = (entity: Entity) => (entity.tags ?? []) as string[];
	const kept = list(local.canon).filter((tag) => list(remote.canon).includes(tag) || !list(base).includes(tag));
	const added = list(remote.canon).filter((tag) => !list(base).includes(tag) && !kept.includes(tag));
	return [...kept, ...added];
}

const resolveFilmField: FieldMerger = (key, base, local, remote) => {
	if (key === "history") return mergeHistory(base, local, remote);
	if (key === "tags") return mergeTags(base, local, remote);
	if (key === "shotNotes") {
		const list = (entity: Entity) => (entity.shotNotes ?? []) as Entity[];
		return mergeList(
			list(base),
			{ raw: list(local.raw), canon: list(local.canon) },
			{ raw: list(remote.raw), canon: list(remote.canon) },
		);
	}
	return local.raw[key];
};

/**
 * Merge the changes made on each side since `base` (the state both agreed on).
 * On a field changed on both sides, local wins.
 */
export function mergeAppData(base: AppData, local: AppData, remote: AppData): AppData {
	const [b, l, r] = [canonicalize(base), canonicalize(local), canonicalize(remote)];
	const merged = { ...local };
	for (const key of COLLECTIONS) {
		Object.assign(merged, {
			[key]: mergeList(
				b[key] as unknown as Entity[],
				{ raw: local[key] as unknown as Entity[], canon: l[key] as unknown as Entity[] },
				{ raw: remote[key] as unknown as Entity[], canon: r[key] as unknown as Entity[] },
				key === "films" ? resolveFilmField : undefined,
			),
		});
	}
	return merged;
}

/**
 * Merge without a common base (first sync of this device with this profile).
 * Deletions cannot be told from additions, so nothing is dropped: we take the
 * union, and `preferLocal` picks the version of items present on both sides.
 */
export function unionAppData(local: AppData, remote: AppData, preferLocal: boolean): AppData {
	const merged = { ...local };
	for (const key of COLLECTIONS) {
		const localItems = local[key] as unknown as Entity[];
		const remoteItems = remote[key] as unknown as Entity[];
		const remoteById = new Map(remoteItems.map((item) => [item.id, item]));
		const localIds = new Set(localItems.map((item) => item.id));
		const kept = localItems.map((item) => {
			const other = remoteById.get(item.id);
			if (!other) return item;
			const [winner, loser] = preferLocal ? [item, other] : [other, item];
			const result = { ...winner };
			// The cloud used to drop these fields: never lose them to a version without them.
			for (const field of ["tags", "hasInterchangeableLens", "hasManualControls"]) {
				if (result[field] == null && loser[field] != null) result[field] = loser[field];
			}
			return result;
		});
		Object.assign(merged, { [key]: [...kept, ...remoteItems.filter((item) => !localIds.has(item.id))] });
	}
	return merged;
}
