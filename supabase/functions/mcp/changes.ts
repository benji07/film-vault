/**
 * Changes an agent can make to a collection. Pure functions, no I/O.
 *
 * They follow what the app does for the same action (fields set, history
 * entries), see src/screens/film-detail/ and src/utils/film-factory.ts.
 * Each returns the complete items to save and what to tell the agent.
 */

import {
	type Collection,
	type Equipment,
	type EquipmentKind,
	equipmentName,
	type Film,
	type FilmState,
	filmName,
	isAtLab,
	type ShotNote,
} from "./collection.ts";

/** Version of the app's data these changes are written for: CURRENT_VERSION in src/utils/migrations.ts. */
export const DATA_VERSION = 20;

export interface Change {
	changes: Partial<Collection>;
	result: Record<string, unknown>;
}

/** A refusal the agent can act on. */
export class ChangeError extends Error {}

const DEFAULT_POSES: Record<string, number> = {
	"35mm": 36,
	"120": 12,
	"Instax Mini": 10,
	"Instax Square": 10,
	"Instax Wide": 10,
	"Polaroid SX-70": 8,
	"Polaroid 600": 8,
	"Polaroid I-Type": 8,
	"Polaroid Go": 8,
};

const today = () => new Date().toISOString().slice(0, 10);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

type Params = NonNullable<Film["history"][number]["params"]>;
const historyEntry = (actionCode: string, params?: Params) => ({
	date: today(),
	action: "",
	actionCode,
	...(params ? { params } : {}),
});

/** Trim strings and turn empty ones into null, as the app's forms do. */
function clean<T extends object>(fields: T): T {
	return Object.fromEntries(
		Object.entries(fields)
			.filter(([, value]) => value !== undefined)
			.map(([key, value]) => [key, typeof value === "string" ? value.trim() || null : value]),
	) as T;
}

function findFilms(data: Collection, ids: string[], allowed?: FilmState[]): Film[] {
	return [...new Set(ids)].map((id) => {
		const film = data.films.find((f) => f.id === id);
		if (!film) throw new ChangeError(`No film with id ${id}. Nothing was changed.`);
		if (allowed && !allowed.includes(film.state)) {
			throw new ChangeError(
				`${filmName(film)} (${id}) is "${film.state}", this action needs "${allowed.join('" or "')}". Nothing was changed.`,
			);
		}
		return film;
	});
}

function findEquipment(data: Collection, kind: EquipmentKind, id: string): Equipment {
	const item = data[kind].find((e) => e.id === id);
	if (!item) throw new ChangeError(`No item with id ${id} in ${kind}. Nothing was changed.`);
	return item;
}

function updateFilms(films: Film[], update: (film: Film) => Partial<Film>): Change {
	const updated = films.map((film) => ({ ...film, ...update(film) }));
	return {
		changes: { films: updated },
		result: { updated: updated.map((f) => ({ id: f.id, name: filmName(f), state: f.state })) },
	};
}

export interface NewFilm {
	brand: string;
	model: string;
	iso: number;
	type: string;
	format: string;
	quantity: number;
	expDate?: string | null;
	price?: number | null;
	posesTotal?: number;
	comment?: string | null;
	storageLocation?: string | null;
	tags?: string[];
}

export function addFilms(_data: Collection, { quantity, ...input }: NewFilm): Change {
	const { tags, ...fields } = clean(input);
	const films = Array.from({ length: quantity }, () => ({
		expDate: null,
		comment: null,
		price: null,
		storageLocation: null,
		posesTotal: DEFAULT_POSES[input.format] ?? 36,
		...fields,
		id: uid(),
		state: "stock" as const,
		addedDate: today(),
		history: [historyEntry("added")],
		...(tags?.length ? { tags } : {}),
	}));
	return { changes: { films }, result: { added: films.map((f) => ({ id: f.id, name: filmName(f) })) } };
}

/** Camera, back and lens fields, checked against each other as the app's pickers do. */
function resolveGear(
	data: Collection,
	film: Film,
	{
		cameraId,
		backId,
		lensId,
		lens,
	}: { cameraId: string; backId?: string | null; lensId?: string | null; lens?: string | null },
) {
	const camera = findEquipment(data, "cameras", cameraId);
	const name = equipmentName(camera);
	if (camera.soldAt) throw new ChangeError(`${name} is sold. Nothing was changed.`);

	const backs = camera.hasInterchangeableBack
		? data.backs.filter(
				(b) => !b.soldAt && b.format === film.format && (b.compatibleCameraIds as string[]).includes(cameraId),
			)
		: [];
	const backList = backs.map((b) => `${equipmentName(b)} (${b.id})`).join(", ");
	if (backId && !backs.some((b) => b.id === backId)) {
		throw new ChangeError(`This back does not fit. Compatible backs: ${backList || "none"}. Nothing was changed.`);
	}
	if (!backId && camera.format !== film.format) {
		throw new ChangeError(
			backs.length
				? `${name} needs a back for ${film.format}. Compatible backs: ${backList}. Nothing was changed.`
				: `${name} takes ${camera.format}, not ${film.format}. Nothing was changed.`,
		);
	}

	const hasLens = camera.hasInterchangeableLens ?? true;
	if (!hasLens) return { camera, gear: { cameraId, backId: backId ?? null, lensId: null, lens: null } };
	const mount = (camera.mount as string | null | undefined)?.trim();
	const compatible = data.lenses.filter((l) => !l.soldAt && (!mount || (l.mount as string | null)?.trim() === mount));
	let selected = lensId ? findEquipment(data, "lenses", lensId) : undefined;
	if (selected && !compatible.includes(selected)) {
		throw new ChangeError(
			`${equipmentName(selected)} is sold or does not fit ${name} (${mount} mount). Nothing was changed.`,
		);
	}
	// Same shortcut as the app: a single lens fits, so it is that one.
	if (!selected && !lens && lensId === undefined && mount && compatible.length === 1) selected = compatible[0];
	return {
		camera,
		gear: {
			cameraId,
			backId: backId ?? null,
			lensId: selected?.id ?? null,
			lens: selected ? (equipmentName(selected) ?? null) : lens?.trim() || null,
		},
	};
}

export interface LoadFilm {
	filmId: string;
	cameraId: string;
	backId?: string;
	lensId?: string;
	lens?: string;
	shootIso?: number;
	date?: string;
	comment?: string;
}

export function loadFilm(data: Collection, input: LoadFilm): Change {
	const film = findFilms(data, [input.filmId], ["stock", "partial"])[0] as Film;
	const isReload = film.state === "partial";
	// A reloaded film keeps its lens unless another one is given.
	const keepLens = isReload && input.lensId === undefined && input.lens === undefined;
	const { camera, gear } = resolveGear(
		data,
		film,
		keepLens ? { ...input, lensId: undefined, lens: film.lens ?? undefined } : input,
	);
	if (keepLens && gear.lens) gear.lensId = film.lensId ?? null;

	const others = data.films.filter(
		(f) => f.id !== film.id && f.state === "loaded" && f.cameraId === camera.id && (f.backId ?? null) === gear.backId,
	);
	const { changes, result } = updateFilms([film], () => ({
		state: "loaded",
		...gear,
		...(isReload ? {} : { shootIso: input.shootIso ?? film.iso ?? 0 }),
		startDate: input.date ?? today(),
		comment: input.comment?.trim() || film.comment,
		history: [
			...film.history,
			historyEntry(isReload ? "reloaded" : "loaded", { camera: equipmentName(camera) ?? "?" }),
		],
	}));
	return {
		changes,
		result: {
			...result,
			...gear,
			...(isReload ? { advanceToFrame: (film.posesShot ?? 0) + 1 } : {}),
			...(others.length
				? {
						warning: `Also marked as loaded in the same place: ${others.map((f) => `${filmName(f)} (${f.id})`).join(", ")}`,
					}
				: {}),
		},
	};
}

export function removeFilm(data: Collection, input: { filmId: string; posesShot: number; comment?: string }): Change {
	return updateFilms(findFilms(data, [input.filmId], ["loaded"]), (film) => ({
		state: "partial",
		posesShot: input.posesShot,
		comment: input.comment?.trim() || film.comment,
		history: [
			...film.history,
			historyEntry("removed_partial", { posesShot: input.posesShot, posesTotal: film.posesTotal ?? null }),
		],
	}));
}

export function finishFilms(data: Collection, input: { filmIds: string[]; date?: string }): Change {
	return updateFilms(findFilms(data, input.filmIds, ["loaded"]), (film) => ({
		state: "exposed",
		endDate: input.date ?? today(),
		history: [...film.history, historyEntry("exposed")],
	}));
}

export function sendToLab(data: Collection, input: { filmIds: string[] }): Change {
	const films = findFilms(data, input.filmIds, ["exposed"]);
	const sent = films.find(isAtLab);
	if (sent) throw new ChangeError(`${filmName(sent)} (${sent.id}) is already at the lab. Nothing was changed.`);
	return updateFilms(films, (film) => ({
		endDate: film.endDate || today(),
		history: [...film.history, historyEntry("sent_dev")],
	}));
}

export interface DevelopFilms {
	filmIds: string[];
	date?: string;
	lab?: string;
	labRef?: string;
	devCost?: number;
	devScanPackage?: boolean;
}

export function developFilms(data: Collection, input: DevelopFilms): Change {
	const lab = input.lab?.trim() || null;
	return updateFilms(findFilms(data, input.filmIds, ["exposed"]), (film) => ({
		state: "developed",
		lab,
		labRef: input.labRef?.trim() || null,
		devDate: input.date ?? today(),
		devCost: input.devCost ?? null,
		devScanPackage: input.devScanPackage ?? false,
		history: [...film.history, historyEntry("developed", { lab })],
	}));
}

export function scanFilms(data: Collection, input: { filmIds: string[]; scanRef?: string; scanCost?: number }): Change {
	const scanRef = input.scanRef?.trim() || null;
	return updateFilms(findFilms(data, input.filmIds, ["developed"]), (film) => ({
		state: "scanned",
		scanRef,
		scanCost: film.devScanPackage ? null : (input.scanCost ?? null),
		history: [...film.history, historyEntry("scanned", { ref: scanRef })],
	}));
}

export interface FilmEdits {
	brand?: string;
	model?: string;
	iso?: number;
	type?: string;
	format?: string;
	expDate?: string | null;
	storageLocation?: string | null;
	price?: number | null;
	comment?: string | null;
	tags?: string[];
	cameraId?: string;
	backId?: string | null;
	lensId?: string | null;
	lens?: string | null;
	shootIso?: number | null;
	startDate?: string | null;
	posesTotal?: number | null;
	posesShot?: number | null;
	endDate?: string | null;
	lab?: string | null;
	labRef?: string | null;
	devDate?: string | null;
	devCost?: number | null;
	devScanPackage?: boolean;
	scanRef?: string | null;
	scanCost?: number | null;
}

const AFTER_STOCK: FilmState[] = ["loaded", "partial", "exposed", "developed", "scanned"];
const DEVELOPED: FilmState[] = ["developed", "scanned"];

/** States in which the app lets a field be edited. Fields not listed can always be. */
const EDITABLE_IN: Partial<Record<keyof FilmEdits, FilmState[]>> = {
	format: ["stock"],
	cameraId: AFTER_STOCK,
	backId: AFTER_STOCK,
	lensId: AFTER_STOCK,
	lens: AFTER_STOCK,
	shootIso: AFTER_STOCK,
	startDate: AFTER_STOCK,
	posesTotal: AFTER_STOCK,
	posesShot: AFTER_STOCK,
	endDate: ["exposed", "developed", "scanned"],
	lab: DEVELOPED,
	labRef: DEVELOPED,
	devDate: DEVELOPED,
	devCost: DEVELOPED,
	devScanPackage: DEVELOPED,
	scanRef: ["scanned"],
	scanCost: ["scanned"],
};

export function editFilms(data: Collection, input: { filmIds: string[]; fields: FilmEdits }): Change {
	const fields = clean(input.fields);
	const keys = Object.keys(fields) as (keyof FilmEdits)[];
	if (!keys.length) throw new ChangeError("No field to change.");
	if (fields.brand === null || fields.model === null) throw new ChangeError("Brand and model cannot be empty.");

	return updateFilms(findFilms(data, input.filmIds), (film) => {
		const refused = keys.filter((key) => EDITABLE_IN[key] && !EDITABLE_IN[key]?.includes(film.state));
		if (refused.length) {
			throw new ChangeError(
				`${filmName(film)} (${film.id}) is "${film.state}": ${refused.join(", ")} cannot be edited in this state. Nothing was changed.`,
			);
		}
		const updated: Film = { ...film, ...fields };
		if (keys.some((key) => ["cameraId", "backId", "lensId", "lens"].includes(key))) {
			if (!updated.cameraId) throw new ChangeError(`${filmName(film)} (${film.id}) has no camera: give cameraId too.`);
			const changesLens = "lensId" in fields || "lens" in fields;
			const gear = resolveGear(data, film, {
				cameraId: updated.cameraId,
				backId: fields.cameraId && !("backId" in fields) ? null : updated.backId,
				// Only check the lens when it changes: the stored one may have been sold since.
				lensId: changesLens ? (fields.lensId ?? null) : null,
				lens: changesLens ? fields.lens : film.lens,
			}).gear;
			if (!changesLens && gear.lens) gear.lensId = film.lensId ?? null;
			Object.assign(updated, gear);
		}
		if (updated.devScanPackage) updated.scanCost = null;
		return { ...updated, history: [...film.history, historyEntry("modified")] };
	});
}

export interface ShotNoteInput {
	filmId: string;
	noteId?: string;
	frameNumber?: number | null;
	aperture?: string | null;
	shutterSpeed?: string | null;
	lensId?: string | null;
	location?: string | null;
	latitude?: number | null;
	longitude?: number | null;
	notes?: string | null;
	date?: string | null;
}

export function saveShotNote(data: Collection, { filmId, noteId, ...input }: ShotNoteInput): Change {
	const film = findFilms(data, [filmId], AFTER_STOCK)[0] as Film;
	const notes = film.shotNotes ?? [];
	const existing = noteId ? notes.find((n) => n.id === noteId) : undefined;
	if (noteId && !existing) throw new ChangeError(`No shot note with id ${noteId} on this film. Nothing was changed.`);
	const fields = clean(input);
	if (!Object.values(fields).some((v) => v !== null) && !existing) throw new ChangeError("The note is empty.");

	// The app stores a local date and time.
	if (fields.date?.length === 10) fields.date += "T00:00";

	const camera = data.cameras.find((c) => c.id === film.cameraId);
	if (camera?.hasManualControls === false && (fields.aperture || fields.shutterSpeed)) {
		throw new ChangeError(`${equipmentName(camera)} has no manual controls: aperture and shutter speed do not apply.`);
	}
	if (camera?.hasInterchangeableLens === false && fields.lensId) {
		throw new ChangeError(`${equipmentName(camera)} has a fixed lens: lensId does not apply.`);
	}
	const lens =
		"lensId" in fields
			? { lens: fields.lensId ? equipmentName(findEquipment(data, "lenses", fields.lensId)) : null }
			: {};

	const note: ShotNote = existing
		? { ...existing, ...fields, ...lens }
		: {
				id: uid(),
				lens: film.lens ?? null,
				lensId: film.lensId ?? null,
				date: `${today()}T00:00`,
				photo: null,
				...fields,
				...lens,
			};
	const frame = typeof note.frameNumber === "number" ? note.frameNumber : 0;
	const inCamera = film.state === "loaded" || film.state === "partial";
	return {
		changes: {
			films: [
				{
					...film,
					shotNotes: existing ? notes.map((n) => (n === existing ? note : n)) : [...notes, note],
					// The frame counter follows the notes, as with the app's quick note.
					...(inCamera ? { posesShot: Math.max(film.posesShot ?? 0, frame) } : {}),
				},
			],
		},
		result: { filmId, noteId: note.id, film: filmName(film) },
	};
}

const NEW_EQUIPMENT: Record<EquipmentKind, Record<string, unknown>> = {
	cameras: {
		brand: "",
		model: "",
		nickname: "",
		serial: "",
		format: "35mm",
		hasInterchangeableBack: false,
		hasInterchangeableLens: true,
		hasManualControls: true,
	},
	lenses: { brand: "", model: "", isZoom: false },
	backs: { name: "", format: "120", compatibleCameraIds: [] },
};

export function saveEquipment(
	data: Collection,
	kind: EquipmentKind,
	{ id, ...input }: { id?: string; [key: string]: unknown },
): Change {
	const fields = clean(input);
	// These columns are plain text in the app, never null.
	for (const key of ["brand", "model", "name", "nickname", "serial"]) if (fields[key] === null) fields[key] = "";
	const item: Equipment = id
		? { ...findEquipment(data, kind, id), ...fields }
		: { ...NEW_EQUIPMENT[kind], ...fields, id: uid() };

	if (kind === "backs" ? !item.name : !item.brand && !item.model) {
		throw new ChangeError(kind === "backs" ? "A back needs a name." : "A brand or a model is required.");
	}
	if (kind === "backs") {
		for (const cameraId of (fields.compatibleCameraIds as string[] | undefined) ?? []) {
			findEquipment(data, "cameras", cameraId);
		}
	}
	if (kind === "cameras" && item.hasInterchangeableLens === false) item.mount = null;
	if (kind === "lenses") {
		const min = item.focalLengthMin as number | null | undefined;
		const max = item.focalLengthMax as number | null | undefined;
		item.isZoom = Boolean(min && max && max > min);
		if (!item.isZoom) {
			item.focalLengthMax = min ?? null;
			item.maxApertureAtMax = null;
		}
	}
	return {
		changes: { [kind]: [item] },
		result: { [id ? "updated" : "added"]: { id: item.id, name: equipmentName(item) } },
	};
}
